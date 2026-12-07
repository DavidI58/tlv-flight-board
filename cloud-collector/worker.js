// Cloud collector: the cloud version of collector/collector.py.
//
// Every 15 minutes (Cron Trigger) it fetches the Israel Airports Authority dataset from
// data.gov.il and records what changed in Cloudflare D1, using the same tables as the local
// collector. It needs no computer to be on.
//
//   GET /health   last snapshot time and counts (no flight data)
//   GET /stats?flight=LY324   delay history of a flight number (rebuilt daily, see STATS_SQL)
//
// Why it is built the way it is (measured in spike/, see docs/phase-1-goals.md):
//   - CPU. The free plan allows 10 ms of CPU per Cron run. Parsing the full dataset as
//     JSON took 11 ms median on Cloudflare. So each run fetches only the key and the fields
//     that change, as CSV, and compares a hash of each line with the previous run's
//     hashes. Only lines that differ (typically 20-40 of ~2,000) are parsed.
//   - Writes. D1's free plan allows 100,000 rows written a day. Only new and changed
//     flights are written (~25 per run), never the whole dataset.
//   - Hebrew status is derived from the English one (one-to-one in all local data).
//     Descriptive fields (airline name, city, country) are fetched only for new flights.
//
// Bindings (wrangler.toml): DB = the D1 database.

const API = "https://data.gov.il/api/3/action";
const RESOURCE_ID = "e83f763b-b7d7-479e-b172-ae981ddc6de5";
const USER_AGENT = "tlv-flight-collector/2.0 (cloudflare worker)";

// Column order of the per-run fetch: key first (never quoted, no commas), then tracked.
const SLIM_FIELDS = ["CHOPER", "CHFLTN", "CHAORD", "CHSTOL", "CHPTOL", "CHTERM", "CHCINT", "CHCKZN", "CHRMINE"];
// Descriptive fetch, for new flights only.
const DESC_FIELDS = ["CHOPER", "CHFLTN", "CHAORD", "CHSTOL", "CHOPERD", "CHLOC1", "CHLOC1D", "CHLOC1TH",
  "CHLOC1T", "CHLOC1CH", "CHLOCCT", "CHRMINE", "CHRMINH"];
const STATUS_HE = { "CANCELED": "מבוטלת", "DELAYED": "עיכוב", "DEPARTED": "המריאה", "EARLY": "הוקדמה",
  "FINAL": "סופי", "LANDED": "נחתה", "LANDING": "בנחיתה", "NOT FINAL": "לא סופי", "ON TIME": "בזמן" };
// Above this many new flights (first run, or after a long outage) one unfiltered
// descriptive fetch is cheaper than a filter with hundreds of flight numbers.
const FULL_DESCRIBE_OVER = 200;

// Must match the daily entry in wrangler.toml [triggers].
const STATS_CRON = "5 1 * * *";

export default {
  async scheduled(event, env, ctx) {
    const result = event.cron === STATS_CRON ? await computeStats(env.DB) : await collect(env.DB);
    console.log(JSON.stringify({ collector: event.cron, ...result }));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors || {} });
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    if (cors === null) return json({ error: "origin_not_allowed" }, 403);

    if (url.pathname === "/health") {
      const last = await env.DB.prepare(
        "SELECT snapshot_id, fetched_at_utc, source_modified_utc, n_records, n_new_flights, n_changes" +
        " FROM snapshots ORDER BY snapshot_id DESC LIMIT 1").first();
      const age = last ? Math.round((Date.now() - Date.parse(last.fetched_at_utc)) / 60000) : null;
      // Healthy = a snapshot in the last 35 minutes (two missed runs are allowed).
      return json({ ok: age !== null && age <= 35, minutes_since_last_snapshot: age, last }, 200,
                  { ...cors, "Cache-Control": "max-age=60" });
    }

    // GET /stats?flight=LY324,AF7070  -> delay history of those flight numbers
    if (url.pathname === "/stats") {
      const wanted = (url.searchParams.get("flight") || "").toUpperCase().split(",")
        .map(s => s.replace(/\s+/g, "").match(/^([A-Z0-9]{2})0*(\d{1,4})$/)).filter(Boolean).slice(0, 6);
      if (!wanted.length) return json({ error: "bad_flight", hint: "?flight=LY324" }, 400, cors);
      const where = wanted.map(() => "(airline = ? AND flight_no = ?)").join(" OR ");
      const { results } = await env.DB.prepare(
        "SELECT airline, flight_no, n, n_expected, p25, p50, p75, pct_over_15, pct_early_10, pct_over_30," +
        " first_day, last_day, computed_at" +
        ` FROM flight_stats WHERE ${where}`).bind(...wanted.flatMap(m => [m[1], m[2]])).all();
      // Changes once a day; a short cache so a rebuilt table shows within 15 minutes.
      return json({ flights: results }, 200, { ...cors, "Cache-Control": "public, max-age=900" });
    }
    return json({ error: "not_found" }, 404, cors);
  },
};

// ---------------------------------------------------------------- daily stats

// Percentiles in SQL (window functions), so the work happens inside D1 and not in the
// Worker's CPU budget. Window: arrivals scheduled 90 days back up to 6 hours ago (the last
// hours may not have landed yet). A percentile is the nearest-rank value.
const STATS_SQL = `
INSERT INTO flight_stats (airline, flight_no, n, n_expected, p25, p50, p75, pct_over_15,
                          first_day, last_day, computed_at, pct_early_10, pct_over_30)
WITH base AS (
  SELECT airline, ltrim(flight_no, '0') AS fn, scheduled, status_en, estimated
  FROM flights
  WHERE direction = 'A'
    AND scheduled >= strftime('%Y-%m-%dT%H:%M:%S', 'now', '-90 days')
    AND scheduled <  strftime('%Y-%m-%dT%H:%M:%S', 'now', '-6 hours')),
expected AS (
  SELECT airline, fn, COUNT(*) AS n_expected FROM base
  WHERE status_en NOT LIKE 'CANCEL%' GROUP BY airline, fn),
d AS (
  SELECT airline, fn, scheduled, (julianday(estimated) - julianday(scheduled)) * 1440.0 AS delay
  FROM base WHERE status_en = 'LANDED' AND estimated IS NOT NULL),
r AS (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY airline, fn ORDER BY delay) AS rn,
            COUNT(*) OVER (PARTITION BY airline, fn) AS n
  FROM d)
SELECT r.airline, r.fn, r.n, e.n_expected,
  CAST(round(MAX(CASE WHEN rn = CAST(0.25 * (r.n - 1) AS INT) + 1 THEN delay END)) AS INT),
  CAST(round(MAX(CASE WHEN rn = CAST(0.50 * (r.n - 1) AS INT) + 1 THEN delay END)) AS INT),
  CAST(round(MAX(CASE WHEN rn = CAST(0.75 * (r.n - 1) AS INT) + 1 THEN delay END)) AS INT),
  CAST(round(100.0 * AVG(delay > 15)) AS INT),
  MIN(substr(scheduled, 1, 10)), MAX(substr(scheduled, 1, 10)), ?,
  CAST(round(100.0 * AVG(delay < -10)) AS INT),
  CAST(round(100.0 * AVG(delay > 30)) AS INT)
FROM r JOIN expected e USING (airline, fn)
GROUP BY r.airline, r.fn`;

export async function computeStats(db) {
  const at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  // One batch = one transaction: the page never sees a half-built table.
  await db.batch([db.prepare("DELETE FROM flight_stats"), db.prepare(STATS_SQL).bind(at)]);
  const row = await db.prepare("SELECT count(*) AS flights, sum(n >= 8) AS with_8 FROM flight_stats").first();
  return { stats_at: at, ...row };
}

function corsHeaders(request, env) {
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
  const origin = request.headers.get("Origin");
  const base = { "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Max-Age": "86400", Vary: "Origin" };
  if (!origin) return base;                       // direct visit: no CORS needed
  if (allowed.includes(origin)) return { ...base, "Access-Control-Allow-Origin": origin };
  return null;
}

export async function collect(db, fetchImpl = fetch) {
  const fetchedAt = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const stored = await db.prepare("SELECT source_modified, line_hashes FROM collector_state WHERE id = 1").first();

  const modified = await sourceModified(fetchImpl);
  if (modified && stored && stored.source_modified === modified) {
    return { skipped: "source_not_updated", source_modified: modified };
  }

  const csv = await fetchCsv(fetchImpl, SLIM_FIELDS);
  const lines = csv.split("\n").filter(Boolean);
  if (!lines.length) return { skipped: "no_records" };

  // A line whose hash was in the previous run is byte-for-byte the same: skip it unparsed.
  // Storing hashes (~24 KB) instead of the previous text (~140 KB) is what keeps the run
  // within the CPU budget: the stored value goes through D1 twice per run.
  const previous = new Set(stored?.line_hashes ? stored.line_hashes.split(",") : []);
  const hashes = new Array(lines.length);
  const candidates = new Map();     // flight_key -> row; Map also drops repeated rows
  let unknownStatus = 0;
  for (let i = 0; i < lines.length; i++) {
    const h = hash53(lines[i]);
    hashes[i] = h;
    if (previous.has(h)) continue;
    const r = toSlimRow(parseCsvLine(lines[i]));
    if (candidates.has(r.key)) continue;
    if (!(r.CHRMINE in STATUS_HE)) unknownStatus++;
    candidates.set(r.key, r);
  }

  // D1 says which candidates are new, which changed, and which only look changed (e.g.
  // the stored hashes are from before an outage): those are dropped, so no history row
  // is written for a change that did not happen.
  const changed = new Map();
  const newKeys = new Set(candidates.keys());
  const known = candidates.size ? await knownStates(db, [...candidates.keys()]) : new Map();
  for (const [k, r] of candidates) {
    const s = known.get(k);
    if (!s) { changed.set(k, r); continue; }
    newKeys.delete(k);
    if (s.estimated !== r.CHPTOL || s.terminal !== r.CHTERM || s.checkin !== r.CHCINT ||
        s.checkin_zone !== r.CHCKZN || s.status_en !== r.CHRMINE) changed.set(k, r);
  }

  const described = newKeys.size ? await describe(fetchImpl, [...newKeys].map(k => changed.get(k))) : new Map();

  // One batch = one transaction: either the whole snapshot is recorded or none of it.
  const stmts = [];
  const snap = await db.prepare(
    "INSERT INTO snapshots(fetched_at_utc, source_modified_utc, n_records, n_new_flights, n_changes)" +
    " VALUES (?,?,?,?,?) RETURNING snapshot_id")
    .bind(fetchedAt, modified, lines.length, newKeys.size, changed.size).first();
  const sid = snap.snapshot_id;

  const insState = db.prepare("INSERT OR IGNORE INTO flight_states VALUES (?,?,?,?,?,?,?,?,?)");
  const updFlight = db.prepare(
    "UPDATE flights SET estimated=?, terminal=?, checkin=?, checkin_zone=?, status_en=?, status_he=?," +
    " last_seen_utc=?, last_snapshot=? WHERE flight_key=?");
  const insFlight = db.prepare(
    "INSERT INTO flights VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(flight_key) DO NOTHING");

  for (const r of changed.values()) {
    const statusHe = STATUS_HE[r.CHRMINE] ?? described.get(r.key)?.CHRMINH ?? null;
    const state = [r.CHPTOL, r.CHTERM, r.CHCINT, r.CHCKZN, r.CHRMINE, statusHe];
    stmts.push(insState.bind(r.key, sid, fetchedAt, ...state));
    if (newKeys.has(r.key)) {
      const d = described.get(r.key) || {};
      stmts.push(insFlight.bind(r.key, r.CHOPER, r.CHFLTN, r.CHAORD, r.CHSTOL,
        d.CHOPERD ?? null, d.CHLOC1 ?? null, (d.CHLOC1T || d.CHLOC1D) ?? null, d.CHLOC1TH ?? null,
        d.CHLOCCT ?? null, d.CHLOC1CH ?? null, ...state, fetchedAt, fetchedAt, sid, sid));
    } else {
      stmts.push(updFlight.bind(...state, fetchedAt, sid, r.key));
    }
  }
  stmts.push(db.prepare(
    "INSERT INTO collector_state(id, source_modified, line_hashes, updated_at_utc) VALUES (1,?,?,?)" +
    " ON CONFLICT(id) DO UPDATE SET source_modified=excluded.source_modified," +
    " line_hashes=excluded.line_hashes, updated_at_utc=excluded.updated_at_utc")
    .bind(modified, hashes.join(","), fetchedAt));

  try {
    await db.batch(stmts);
  } catch (err) {
    // The snapshot row is already in; remove it so a failed run leaves no trace,
    // and the next run compares against the same stored hashes again.
    await db.prepare("DELETE FROM snapshots WHERE snapshot_id = ?").bind(sid).run();
    throw err;
  }
  return { snapshot_id: sid, records: lines.length, changed: changed.size, new_flights: newKeys.size,
           described: described.size, unknown_status: unknownStatus, statements: stmts.length,
           source_modified: modified };
}

// ---------------------------------------------------------------- data.gov.il

async function sourceModified(fetchImpl) {
  try {
    const res = await fetchImpl(`${API}/resource_show?id=${RESOURCE_ID}`, { headers: headers() });
    if (!res.ok) return null;
    const lm = (await res.json())?.result?.last_modified;
    return lm ? lm.split(".")[0] + "Z" : null;   // UTC without a "Z" in the source
  } catch {
    return null;                                 // freshness check is optional
  }
}

async function fetchCsv(fetchImpl, fields, filters) {
  const params = new URLSearchParams({ resource_id: RESOURCE_ID, limit: "10000",
                                       records_format: "csv", fields: fields.join(",") });
  if (filters) params.set("filters", JSON.stringify(filters));
  const res = await fetchImpl(`${API}/datastore_search?${params}`, { headers: headers() });
  if (!res.ok) throw new Error("data.gov.il HTTP " + res.status);
  const body = await res.json();
  if (!body.success) throw new Error("data.gov.il success=false: " + JSON.stringify(body.error));
  if (body.result.total > 10000) throw new Error("dataset grew past one page: " + body.result.total);
  return body.result.records;
}

async function describe(fetchImpl, rows) {
  const filters = rows.length > FULL_DESCRIBE_OVER ? undefined
    : { CHFLTN: [...new Set(rows.map(r => r.CHFLTN))] };
  const csv = await fetchCsv(fetchImpl, DESC_FIELDS, filters);
  const wanted = new Set(rows.map(r => r.key));
  const out = new Map();
  for (const line of csv.split("\n")) {
    if (!line) continue;
    const v = parseCsvLine(line);
    const d = Object.fromEntries(DESC_FIELDS.map((f, i) => [f, v[i]]));
    d.CHOPERD = (d.CHOPERD || "").split(/\s+/).filter(Boolean).join(" ");  // "ARKIA  ISRAELI"
    const key = [d.CHOPER, d.CHFLTN, d.CHAORD, d.CHSTOL].join("|");
    if (wanted.has(key) && !out.has(key)) out.set(key, d);
  }
  return out;
}

function headers() {
  return { "User-Agent": USER_AGENT, Accept: "application/json" };
}

// ---------------------------------------------------------------- D1

// Current state of the given flights that are already in D1.
async function knownStates(db, keys) {
  const known = new Map();
  for (let i = 0; i < keys.length; i += 90) {   // stay under D1's 100 bound parameters
    const part = keys.slice(i, i + 90);
    const { results } = await db.prepare(
      "SELECT flight_key, estimated, terminal, checkin, checkin_zone, status_en FROM flights" +
      ` WHERE flight_key IN (${part.map(() => "?").join(",")})`)
      .bind(...part).all();
    for (const r of results) known.set(r.flight_key, r);
  }
  return known;
}

// ---------------------------------------------------------------- CSV

function toSlimRow(v) {
  const r = Object.fromEntries(SLIM_FIELDS.map((f, i) => [f, v[i] ?? ""]));
  r.CHTERM = /^\d+$/.test(r.CHTERM) ? Number(r.CHTERM) : (r.CHTERM || null);  // INTEGER, as in collector.py
  r.key = [r.CHOPER, r.CHFLTN, r.CHAORD, r.CHSTOL].join("|");
  return r;
}

// 53-bit string hash (cyrb53), as base 36. With ~2,000 lines a run, the chance that a
// changed line collides with an old one is about 1 in 10^12 per run.
export function hash53(str) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

// RFC 4180 line: fields may be quoted, "" inside quotes is a literal quote. Values are
// trimmed, as collector.py does.
export function parseCsvLine(line) {
  const out = [];
  let i = 0;
  while (i <= line.length) {
    if (line[i] === '"') {
      let v = "";
      i++;
      while (i < line.length) {
        if (line[i] === '"' && line[i + 1] === '"') { v += '"'; i += 2; }
        else if (line[i] === '"') { i++; break; }
        else v += line[i++];
      }
      out.push(v.trim());
      i++;                                      // skip the comma
    } else {
      const j = line.indexOf(",", i);
      const end = j < 0 ? line.length : j;
      out.push(line.slice(i, end).trim());
      i = end + 1;
    }
  }
  return out;
}

function json(body, status, extra = {}) {
  return new Response(JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json; charset=utf-8", ...extra },
  });
}
