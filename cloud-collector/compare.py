"""Compare the cloud collector (D1) with the local one, for goal G-2 in docs/phase-1-goals.md.

The two run on different clocks (local at :00/:15/..., cloud at :02/:17/...), so
intermediate states can differ. What must match is the outcome per flight: that both saw
it, its descriptive fields, and its final state once it is over.

  npx wrangler d1 export tlv-flights --remote --output=d1.sql     (in cloud-collector/)
  python cloud-collector/compare.py d1.sql --hours 48

Standard library only.
"""
from __future__ import annotations

import argparse
import os
import sqlite3
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path

LOCAL_DB = Path(os.environ.get("LOCALAPPDATA", Path.home())) / "tlv-flight-board" / "flights.sqlite"
DESCRIPTIVE = ["airline_name", "place_iata", "city_en", "city_he", "country_en", "country_he"]
FINAL = ["estimated", "terminal", "status_en", "status_he"]


def load_dump(path: Path) -> sqlite3.Connection:
    con = sqlite3.connect(":memory:")
    con.executescript(path.read_text(encoding="utf-8"))
    return con


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("d1_dump", type=Path, help="output of wrangler d1 export")
    p.add_argument("--local", type=Path, default=LOCAL_DB)
    p.add_argument("--hours", type=int, default=48, help="compare flights scheduled in the last N hours")
    p.add_argument("--all", action="store_true", help="no time window: every flight in both (smoke test)")
    args = p.parse_args()

    cloud = load_dump(args.d1_dump)
    local = sqlite3.connect(f"file:{args.local}?mode=ro", uri=True)

    # Window: flights scheduled in [cloud start, now - 6h]. The 6 hours let delayed flights
    # reach their final status in both before they are compared. Times in the data are
    # Israel local time without offset; the window is wide enough that ±2-3h does not matter.
    cloud_start = cloud.execute("SELECT min(fetched_at_utc) FROM snapshots").fetchone()[0]
    if not cloud_start:
        raise SystemExit("the D1 dump has no snapshots yet")
    now = datetime.now(timezone.utc)
    start = max(datetime.fromisoformat(cloud_start.replace("Z", "+00:00")) + timedelta(hours=3),
                now - timedelta(hours=args.hours))
    end = now - timedelta(hours=6)
    if args.all:
        start, end = datetime(2000, 1, 1), datetime(2100, 1, 1)
    elif start >= end:
        raise SystemExit(f"not enough cloud data yet: the cloud collector started {cloud_start}; "
                         "compare after it has run for at least 10 hours (or pass --all)")
    lo, hi = start.strftime("%Y-%m-%dT%H:%M:%S"), end.strftime("%Y-%m-%dT%H:%M:%S")
    print(f"window: flights scheduled {lo} .. {hi} (local time, approx.)")

    cols = ", ".join(["flight_key"] + DESCRIPTIVE + FINAL)
    q = f"SELECT {cols} FROM flights WHERE scheduled BETWEEN ? AND ?"
    a = {r[0]: r[1:] for r in cloud.execute(q, (lo, hi))}
    b = {r[0]: r[1:] for r in local.execute(q, (lo, hi))}
    only_cloud, only_local, both = set(a) - set(b), set(b) - set(a), set(a) & set(b)
    print(f"flights: cloud {len(a)}, local {len(b)}, both {len(both)}, "
          f"only cloud {len(only_cloud)}, only local {len(only_local)}")

    names = DESCRIPTIVE + FINAL
    diffs, examples = Counter(), {}
    for k in both:
        for n, x, y in zip(names, a[k], b[k]):
            if x != y:
                diffs[n] += 1
                examples.setdefault(n, (k, x, y))
    print("field mismatches on shared flights:", dict(diffs) or "none")
    for n, (k, x, y) in examples.items():
        print(f"  {n}: {k}  cloud={x!r}  local={y!r}")

    def landed(con, keys):
        if not keys:
            return 0
        marks = ",".join("?" * len(keys))
        return con.execute(f"SELECT count(*) FROM flights WHERE status_en IN ('LANDED','DEPARTED','CANCELED')"
                           f" AND flight_key IN ({marks})", list(keys)).fetchone()[0]
    print(f"final status recorded: cloud {landed(cloud, set(a))}/{len(a)}, local {landed(local, set(b))}/{len(b)}")
    for label, keys in (("only cloud", only_cloud), ("only local", only_local)):
        for k in sorted(keys)[:5]:
            print(f"  {label}: {k}")

    ok = not only_local and sum(diffs.values()) <= max(1, len(both) // 100)
    print("\nG-2:", "PASS" if ok else "CHECK", "(no flight missing from the cloud, at most 1% field mismatches)")


if __name__ == "__main__":
    main()
