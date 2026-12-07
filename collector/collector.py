"""TLV flight-board collector.

Polls the Israel Airports Authority open dataset on data.gov.il and keeps a history
that the dataset itself does not keep (it only holds a rolling window of a few days).

Storage (SQLite, one file):
  snapshots     one row per fetch that brought new data
  flight_states change log: a row is written only when something about a flight changed
  flights       latest known state per flight, with first/last time seen

Standard library only. Python 3.9+.

Usage:
  python collector.py collect              # one fetch (for Task Scheduler / cron)
  python collector.py collect --loop 900   # keep running, fetch every 15 minutes
  python collector.py report               # on-time stats from what was collected
  python collector.py history LY324        # every recorded change of one flight
"""
from __future__ import annotations

import argparse
import gzip
import json
import logging
import os
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

API = "https://data.gov.il/api/3/action"
RESOURCE_ID = "e83f763b-b7d7-479e-b172-ae981ddc6de5"
USER_AGENT = "tlv-flight-collector/1.0"
HERE = Path(__file__).resolve().parent
# Data lives outside the code folder: a synced folder (OneDrive, Dropbox) can lock or corrupt
# a SQLite file while it is being written. Override with --db or TLV_FLIGHTS_DATA.
DATA_DIR = Path(os.environ.get("TLV_FLIGHTS_DATA")
                or (Path(os.environ["LOCALAPPDATA"]) / "tlv-flight-board" if os.environ.get("LOCALAPPDATA")
                    else Path.home() / ".tlv-flight-board"))
DEFAULT_DB = DATA_DIR / "flights.sqlite"

# Fields the dataset returns (besides _id). Documented on the resource page.
FIELDS = [
    "CHOPER",    # airline IATA code
    "CHFLTN",    # flight number (text, keeps leading zeros)
    "CHOPERD",   # airline name
    "CHSTOL",    # scheduled time, local Israel time, no offset
    "CHPTOL",    # estimated / actual time, local Israel time
    "CHAORD",    # A = arrival, D = departure
    "CHLOC1",    # origin / destination IATA
    "CHLOC1D",   # city (English, short)
    "CHLOC1TH",  # city (Hebrew)
    "CHLOC1T",   # city (English)
    "CHLOC1CH",  # country (Hebrew)
    "CHLOCCT",   # country (English)
    "CHTERM",    # terminal
    "CHCINT",    # check-in counters
    "CHCKZN",    # check-in zone
    "CHRMINE",   # status (English)
    "CHRMINH",   # status (Hebrew)
]
# A flight is identified by airline + number + direction + scheduled time.
KEY_FIELDS = ("CHOPER", "CHFLTN", "CHAORD", "CHSTOL")
# Changes in these fields create a new row in flight_states.
TRACKED = ("CHPTOL", "CHTERM", "CHCINT", "CHCKZN", "CHRMINE", "CHRMINH")

log = logging.getLogger("collector")

SCHEMA = """
CREATE TABLE IF NOT EXISTS snapshots (
    snapshot_id        INTEGER PRIMARY KEY,
    fetched_at_utc     TEXT NOT NULL,
    source_modified_utc TEXT,
    n_records          INTEGER NOT NULL,
    n_new_flights      INTEGER NOT NULL,
    n_changes          INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS flights (
    flight_key   TEXT PRIMARY KEY,
    airline      TEXT NOT NULL,
    flight_no    TEXT NOT NULL,
    direction    TEXT NOT NULL,
    scheduled    TEXT NOT NULL,
    airline_name TEXT,
    place_iata   TEXT,
    city_en      TEXT,
    city_he      TEXT,
    country_en   TEXT,
    country_he   TEXT,
    estimated    TEXT,
    terminal     INTEGER,
    checkin      TEXT,
    checkin_zone TEXT,
    status_en    TEXT,
    status_he    TEXT,
    first_seen_utc TEXT NOT NULL,
    -- last_seen_utc / last_snapshot: the last snapshot in which this row was written,
    -- i.e. the last recorded change. Not the last time the flight was in the dataset.
    last_seen_utc  TEXT NOT NULL,
    first_snapshot INTEGER NOT NULL,
    last_snapshot  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS flight_states (
    flight_key   TEXT NOT NULL,
    snapshot_id  INTEGER NOT NULL REFERENCES snapshots(snapshot_id),
    observed_utc TEXT NOT NULL,
    estimated    TEXT,
    terminal     INTEGER,
    checkin      TEXT,
    checkin_zone TEXT,
    status_en    TEXT,
    status_he    TEXT,
    PRIMARY KEY (flight_key, snapshot_id)
);
CREATE INDEX IF NOT EXISTS ix_flights_sched ON flights(direction, scheduled);
CREATE INDEX IF NOT EXISTS ix_flights_airline ON flights(airline, flight_no);
"""


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def http_json(url: str, retries: int = 3, timeout: int = 40) -> dict:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    for attempt in range(1, retries + 1):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                body = json.load(resp)
            if not body.get("success"):
                raise RuntimeError(f"API returned success=false: {body.get('error')}")
            return body["result"]
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, RuntimeError) as exc:
            if attempt == retries:
                raise
            wait = 5 * 2 ** (attempt - 1)
            log.warning("fetch failed (%s), retry %d/%d in %ds", exc, attempt, retries - 1, wait)
            time.sleep(wait)
    raise AssertionError("unreachable")


def fetch_records() -> list[dict]:
    """Fetch the whole resource, paging in case it ever grows past one page."""
    records, offset, page = [], 0, 5000
    while True:
        q = urllib.parse.urlencode({"resource_id": RESOURCE_ID, "limit": page, "offset": offset})
        result = http_json(f"{API}/datastore_search?{q}")
        batch = result["records"]
        records.extend(batch)
        total = result.get("total", len(records))
        if not batch or len(records) >= total:
            break
        offset += page
    missing = set(FIELDS) - set(records[0]) if records else set()
    if missing:
        log.warning("dataset no longer returns fields: %s", sorted(missing))
    return records


def source_modified() -> str | None:
    """last_modified of the resource. data.gov.il returns it in UTC without a 'Z'."""
    try:
        res = http_json(f"{API}/resource_show?id={RESOURCE_ID}")
        lm = res.get("last_modified")
        return lm.split(".")[0] + "Z" if lm else None
    except Exception as exc:  # freshness is nice to have, not required
        log.warning("could not read last_modified: %s", exc)
        return None


def clean(r: dict) -> dict:
    out = {f: (r.get(f).strip() if isinstance(r.get(f), str) else r.get(f)) for f in FIELDS}
    out["CHOPERD"] = " ".join((out["CHOPERD"] or "").split())  # "ARKIA  ISRAELI" -> "ARKIA ISRAELI"
    out["key"] = "|".join(str(out[k]) for k in KEY_FIELDS)
    return out


# flights columns that hold TRACKED (same order), and the descriptive columns after them.
TRACKED_COLS = ["estimated", "terminal", "checkin", "checkin_zone", "status_en", "status_he"]
DESCRIPTIVE_COLS = ["airline_name", "place_iata", "city_en", "city_he", "country_en", "country_he"]


def descriptive(r: dict) -> list:
    """Values for DESCRIPTIVE_COLS. A change here updates flights but is not a state change."""
    return [r["CHOPERD"], r["CHLOC1"], r["CHLOC1T"] or r["CHLOC1D"], r["CHLOC1TH"],
            r["CHLOCCT"], r["CHLOC1CH"]]


def connect(db_path: Path) -> sqlite3.Connection:
    con = sqlite3.connect(db_path)
    con.execute("PRAGMA journal_mode=WAL")
    con.executescript(SCHEMA)
    return con


def collect_once(db_path: Path, force: bool = False, archive_dir: Path | None = None) -> None:
    con = connect(db_path)
    try:
        modified = source_modified()
        last = con.execute(
            "SELECT source_modified_utc FROM snapshots ORDER BY snapshot_id DESC LIMIT 1").fetchone()
        if not force and modified and last and last[0] == modified:
            log.info("source not updated since %s, nothing to do", modified)
            return

        fetched_at = utc_now()
        rows = [clean(r) for r in fetch_records()]
        if not rows:
            log.warning("API returned no records; skipping")
            return

        if archive_dir:
            archive_dir.mkdir(parents=True, exist_ok=True)
            name = fetched_at.replace(":", "").replace("-", "") + ".json.gz"
            with gzip.open(archive_dir / name, "wt", encoding="utf-8") as fh:
                json.dump(rows, fh, ensure_ascii=False)

        with con:  # one transaction per snapshot
            cur = con.execute(
                "INSERT INTO snapshots(fetched_at_utc, source_modified_utc, n_records, n_new_flights, n_changes)"
                " VALUES (?,?,?,0,0)", (fetched_at, modified, len(rows)))
            sid = cur.lastrowid
            # Only flights that are new or changed are written. Rewriting all ~2,000 rows on
            # every snapshot (as before) costs ~190,000 writes a day at 96 snapshots, which
            # is over the free daily write limit of a hosted database such as Cloudflare D1.
            latest = {k: v for k, *v in con.execute(
                f"SELECT flight_key, {', '.join(TRACKED_COLS + DESCRIPTIVE_COLS)} FROM flights")}
            new = changes = written = 0
            seen = set()
            for r in rows:
                if r["key"] in seen:      # the dataset occasionally repeats a row
                    continue
                seen.add(r["key"])
                state = [r[f] for f in TRACKED]
                described = descriptive(r)
                prev = latest.get(r["key"])
                if prev is None:
                    new += 1
                prev_state = prev[:len(TRACKED)] if prev else None
                if prev_state != state:
                    changes += 1
                    con.execute(
                        "INSERT INTO flight_states VALUES (?,?,?,?,?,?,?,?,?)",
                        (r["key"], sid, fetched_at, *state))
                elif prev[len(TRACKED):] == described:
                    continue              # nothing changed: no write at all
                written += 1
                con.execute(
                    """INSERT INTO flights VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                       ON CONFLICT(flight_key) DO UPDATE SET
                         airline_name=excluded.airline_name, place_iata=excluded.place_iata,
                         city_en=excluded.city_en, city_he=excluded.city_he,
                         country_en=excluded.country_en, country_he=excluded.country_he,
                         estimated=excluded.estimated, terminal=excluded.terminal,
                         checkin=excluded.checkin, checkin_zone=excluded.checkin_zone,
                         status_en=excluded.status_en, status_he=excluded.status_he,
                         last_seen_utc=excluded.last_seen_utc, last_snapshot=excluded.last_snapshot""",
                    (r["key"], r["CHOPER"], r["CHFLTN"], r["CHAORD"], r["CHSTOL"], *described,
                     *state, fetched_at, fetched_at, sid, sid))
            con.execute("UPDATE snapshots SET n_new_flights=?, n_changes=? WHERE snapshot_id=?",
                        (new, changes, sid))
        log.info("snapshot %d: %d records, %d new flights, %d changed, %d flight rows written"
                 " (source modified %s)", sid, len(rows), new, changes, written, modified)
    finally:
        con.close()


# ---------------------------------------------------------------- reports

FINAL_STATUSES = ("LANDED", "DEPARTED")


def report(db_path: Path, min_flights: int) -> None:
    con = connect(db_path)
    snaps = con.execute("SELECT count(*), min(fetched_at_utc), max(fetched_at_utc) FROM snapshots").fetchone()
    print(f"snapshots: {snaps[0]}  ({snaps[1]} .. {snaps[2]})")
    print("flights:", con.execute("SELECT count(*) FROM flights").fetchone()[0])
    # Delay = final estimated/actual time minus scheduled, for flights whose last status is LANDED/DEPARTED.
    # Assumption: after landing/take-off CHPTOL holds the actual time (it matches the public board).
    base = f"""
        SELECT *, (julianday(estimated) - julianday(scheduled)) * 1440.0 AS delay_min
        FROM flights WHERE status_en IN {FINAL_STATUSES} AND estimated IS NOT NULL"""
    tot = con.execute(f"""
        SELECT direction, count(*), avg(delay_min),
               avg(CASE WHEN delay_min <= 15 THEN 1.0 ELSE 0 END)
        FROM ({base}) GROUP BY direction""").fetchall()
    if not tot:
        print("\nno completed flights yet; run collect for a while first")
        return
    print("\ncompleted flights (on time = up to 15 min after schedule)")
    for d, n, avg, ot in tot:
        print(f"  {'arrivals ' if d == 'A' else 'departures'}  n={n:<5} avg delay {avg:6.1f} min   on time {ot:5.1%}")
    print("  note: departures look worse partly by construction. The schedule is gate time, while the\n"
          "  final time seems to be take-off, so taxiing (often 15-25 min) counts as delay. Arrivals\n"
          "  have the opposite effect to a smaller degree. Compare airlines within one direction.")
    cancelled = con.execute("SELECT count(*) FROM flights WHERE status_en LIKE 'CANCEL%'").fetchone()[0]
    print(f"  cancelled: {cancelled}")

    print(f"\nby airline (at least {min_flights} completed flights), worst on-time first")
    rows = con.execute(f"""
        SELECT airline_name, count(*) n, avg(delay_min), avg(CASE WHEN delay_min <= 15 THEN 1.0 ELSE 0 END) ot
        FROM ({base}) GROUP BY airline_name HAVING n >= ? ORDER BY ot, n DESC LIMIT 25""",
                       (min_flights,)).fetchall()
    for name, n, avg, ot in rows:
        print(f"  {name[:32]:<32} n={n:<4} avg {avg:6.1f} min  on time {ot:5.1%}")

    print("\nmost re-estimated flights (number of recorded changes)")
    for key, n in con.execute("""
            SELECT flight_key, count(*) n FROM flight_states GROUP BY flight_key
            ORDER BY n DESC LIMIT 5""").fetchall():
        print(f"  {key:<40} {n}")
    con.close()


def history(db_path: Path, flight: str) -> None:
    con = connect(db_path)
    code = flight.replace(" ", "").upper()
    airline, num = code[:2], code[2:]
    rows = con.execute("""
        SELECT f.flight_key, f.city_en, s.observed_utc, s.estimated, s.status_en, s.terminal, s.checkin
        FROM flight_states s JOIN flights f USING(flight_key)
        WHERE f.airline = ? AND ltrim(f.flight_no, '0') = ltrim(?, '0')
        ORDER BY f.scheduled, s.observed_utc""", (airline, num)).fetchall()
    if not rows:
        print(f"no recorded history for {flight}")
        return
    last_key = None
    for key, city, obs, est, status, term, checkin in rows:
        if key != last_key:
            print(f"\n{key}  ({city})")
            last_key = key
        print(f"  seen {obs}  estimated {est}  {status:<10} T{term} {checkin or ''}")
    con.close()


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--db", type=Path, default=DEFAULT_DB, help=f"SQLite file (default: {DEFAULT_DB})")
    sub = p.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("collect", help="fetch the dataset and record changes")
    c.add_argument("--loop", type=int, metavar="SECONDS", help="repeat every N seconds (min 300)")
    c.add_argument("--force", action="store_true", help="fetch even if the source has not changed")
    c.add_argument("--archive", type=Path, metavar="DIR", help="also keep each raw snapshot as .json.gz")
    r = sub.add_parser("report", help="on-time statistics from the collected data")
    r.add_argument("--min-flights", type=int, default=10)
    h = sub.add_parser("history", help="recorded changes of one flight, e.g. LY324")
    h.add_argument("flight")
    args = p.parse_args(argv)

    args.db.parent.mkdir(parents=True, exist_ok=True)
    handlers: list[logging.Handler] = [logging.FileHandler(args.db.parent / "collector.log", encoding="utf-8")]
    if sys.stdout is not None:  # pythonw (scheduled runs) has no console
        handlers.append(logging.StreamHandler(sys.stdout))
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", handlers=handlers)
    if args.cmd == "collect":
        if args.loop:
            interval = max(300, args.loop)
            while True:
                try:
                    collect_once(args.db, args.force, args.archive)
                except Exception:
                    log.exception("collect failed; will try again next round")
                time.sleep(interval)
        collect_once(args.db, args.force, args.archive)
    elif args.cmd == "report":
        report(args.db, args.min_flights)
    elif args.cmd == "history":
        history(args.db, args.flight)
    return 0


if __name__ == "__main__":
    sys.exit(main())
