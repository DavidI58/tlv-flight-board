// Cloudflare Worker: live aircraft position for the flight board and the tracking page.
//
// Why it exists: the position sources do not allow calls from other sites' pages (no
// CORS), so the page cannot call them directly. The Worker asks for one callsign, caches
// the answer briefly so viewers of the same flight share it, and returns a small summary.
//
//   GET /position?callsign=ELY324,ELY0324   ->  { found, aircraft: {...}, data_time, source }
//
// Sources: community ADS-B feeds by default (see "ADS-B community feeds" below). OpenSky
// is still supported (PROVIDER=opensky) but does not answer requests from Cloudflare.
//
// Measurement (one week from 03.12.2026, see docs/phase-1-goals.md, risk 4): every call to
// a source is logged to D1 table position_attempts: time, source, HTTP status, duration,
// found or not. Nothing about the visitor (no IP, no user agent, no callsign) is stored.
// A Cron also probes each source every 15 minutes, so there is data without visitors.
//
// Settings (wrangler.toml or dashboard -> Variables and Secrets):
//   ALLOWED_ORIGINS   comma-separated origins allowed to call it from a browser
//   PROVIDER          "adsb" (default) or "opensky"
//   CACHE_SECONDS     OpenSky only: how long one snapshot is reused (default 90, minimum 30)
//   OPENSKY_CLIENT_ID / OPENSKY_CLIENT_SECRET   OpenSky only (secrets, optional)
//   DB                D1 binding for the measurement table (optional)

const OPENSKY_STATES = "https://opensky-network.org/api/states/all";
const OPENSKY_TOKEN =
  "https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token";
const TLV = { lat: 32.0114, lon: 34.8867 }; // Ben Gurion, runway area

// Kept between requests while this Worker instance stays warm.
let snapshot = null;      // { text, fetchedAt, dataTime, creditsLeft }
let inflight = null;      // one OpenSky request at a time
let token = null;         // { value, expiresAt }

export default {
  // Probe: one lookup per source, of a callsign no aircraft uses. Measures whether the
  // source answers Cloudflare at all, independent of visitors.
  async scheduled(event, env, ctx) {
    const log = [];
    for (const src of ADSB_SOURCES) {
      // attempt() throws on a refusal (403/429) after logging it; a refusal is exactly
      // what the probe is here to count, so it must not end the run before recording.
      try { await attempt(src, "ZZZ000", log); } catch { /* logged */ }
    }
    await recordAttempts(env, "probe", log);
  },

  async fetch(request, env, ctx) {
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405, cors);
    if (cors === null) return json({ error: "origin_not_allowed" }, 403, {});

    const url = new URL(request.url);
    if (url.pathname === "/" || url.pathname === "/health") {
      const provider = env.PROVIDER || "adsb";
      return json(provider === "adsb"
        ? { ok: true, provider, sources: ADSB_SOURCES.map(s => s.name), cached_for: ADSB_CACHE_MS / 1000 }
        : { ok: true, provider, cached_for: cacheSeconds(env), has_credentials: hasCredentials(env),
            auth_problem: authProblem }, 200, cors);
    }
    if (url.pathname !== "/position") return json({ error: "not_found" }, 404, cors);

    const callsigns = (url.searchParams.get("callsign") || "")
      .toUpperCase().split(",").map(s => s.trim())
      .filter(s => /^[A-Z0-9]{3,8}$/.test(s)).slice(0, 4);
    if (!callsigns.length) return json({ error: "bad_callsign", hint: "?callsign=ELY324" }, 400, cors);

    if ((env.PROVIDER || "adsb") === "adsb") {
      const log = [];
      try {
        const hit = await findByCallsign(callsigns, log);
        ctx.waitUntil(recordAttempts(env, "live", log));
        return json({
          found: !!hit, asked: callsigns, source: hit?.source ?? ADSB_SOURCES[0].name,
          data_time: hit ? hit.dataTime : Math.floor(Date.now() / 1000),
          aircraft: hit ? describeReadsb(hit.ac, hit.dataTime) : null,
        }, 200, { ...cors, "Cache-Control": "no-store" });
      } catch (err) {
        ctx.waitUntil(recordAttempts(env, "live", log));
        return json({ error: "position_unavailable", detail: String(err.message || err) }, 502, cors);
      }
    }

    let snap;
    try {
      snap = await getSnapshot(env);
    } catch (err) {
      const status = err.status === 429 ? 429 : 502;
      return json({ error: status === 429 ? "opensky_quota_exhausted" : "opensky_unavailable",
                    retry_after: err.retryAfter ?? null, detail: String(err.message || err) },
                  status, cors);
    }

    const state = findState(snap.text, callsigns);
    const body = {
      found: !!state,
      asked: callsigns,
      data_time: snap.dataTime,
      fetched_at: Math.floor(snap.fetchedAt / 1000),
      credits_left: snap.creditsLeft,
      authenticated: !authProblem && hasCredentials(env),
      aircraft: state ? describe(state, snap.dataTime) : null,
    };
    return json(body, 200, { ...cors, "Cache-Control": "no-store" });
  },
};

// ---------------------------------------------------------------- ADS-B community feeds
//
// OpenSky does not answer requests from Cloudflare at all (both its API and its token
// server time out with HTTP 522, while they answer from a home connection), so the default
// source is a community ADS-B network that can be asked for one callsign at a time:
// a few hundred bytes per answer instead of a 1.5 MB global snapshot.
//   adsb.lol  data under ODbL 1.0, attribution required. Without an API key: 500 requests
//             a day per IP address, and Cloudflare's outgoing addresses are shared with
//             everyone, so 429 answers are expected (measured, see position_attempts).
// adsb.fi was dropped on 07.12.2026: it always refused Cloudflare (403), and its terms
// block an IP temporarily after repeated refused requests.

const ADSB_SOURCES = [
  { name: "adsb.lol", url: cs => `https://api.adsb.lol/v2/callsign/${cs}` },
];
const ADSB_CACHE_MS = 30 * 1000;   // every viewer of the same flight shares one lookup
const adsbCache = new Map();       // callsign -> { at, result }

async function findByCallsign(callsigns, log = []) {
  let lastError = null;
  const errors = [];
  for (const cs of callsigns) {
    const cached = adsbCache.get(cs);
    if (cached && Date.now() - cached.at < ADSB_CACHE_MS) {
      if (cached.result) return cached.result;
      continue;
    }
    let result = null, answered = false;
    for (const src of ADSB_SOURCES) {
      try {
        const body = await attempt(src, cs, log);
        const dataTime = Math.floor((body.now || Date.now()) / 1000);
        // The exact callsign only, and the freshest position if there are several.
        const ac = (body.ac || [])
          .filter(a => (a.flight || "").trim() === cs && a.lat != null)
          .sort((a, b) => (a.seen_pos ?? 99) - (b.seen_pos ?? 99))[0];
        result = ac ? { ac, dataTime, source: src.name } : null;
        log[log.length - 1].found = result ? 1 : 0;
        answered = true;
        break;
      } catch (err) {
        lastError = new Error(`${src.name}: ${err.name === "TimeoutError" ? "no answer in 6 s" : err.message}`);
        errors.push(lastError.message);   // try the next source
      }
    }
    if (!answered) continue;
    adsbCache.set(cs, { at: Date.now(), result });
    if (adsbCache.size > 500) adsbCache.delete(adsbCache.keys().next().value);
    if (result) return result;
  }
  if (lastError && ![...callsigns].some(cs => adsbCache.has(cs))) throw new Error(errors.join("; "));
  return null;
}

// One request to one source. Appends { source, status, ms } to log; status 0 = no answer.
async function attempt(src, cs, log) {
  const started = Date.now();
  const entry = { source: src.name, status: 0, ms: 0, found: null };
  log.push(entry);
  try {
    const res = await fetch(src.url(cs), { headers: { "User-Agent": "tlv-flight-board-worker/1.1" },
                                           signal: AbortSignal.timeout(6000) });
    entry.status = res.status;
    if (!res.ok) throw new Error(`${src.name} HTTP ${res.status}`);
    return await res.json();
  } finally {
    entry.ms = Date.now() - started;
  }
}

async function recordAttempts(env, kind, log) {
  if (!env.DB || !log.length) return;
  const at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const stmt = env.DB.prepare(
    "INSERT INTO position_attempts(at_utc, kind, source, status, ms, found) VALUES (?,?,?,?,?,?)");
  try {
    await env.DB.batch(log.map(e => stmt.bind(at, kind, e.source, e.status, e.ms, e.found)));
  } catch { /* measurement must never break positions */ }
}

// readsb aircraft fields: https://github.com/wiedehopf/readsb/blob/dev/README-json.md
function describeReadsb(a, dataTime) {
  const onGround = a.alt_baro === "ground";
  const altFt = onGround ? 0 : (typeof a.alt_baro === "number" ? a.alt_baro : a.alt_geom ?? null);
  const speedKmh = a.gs != null ? a.gs * 1.852 : null;
  const distKm = haversineKm(a.lat, a.lon, TLV.lat, TLV.lon);
  const vRate = a.baro_rate ?? a.geom_rate;
  return {
    icao24: a.hex,
    callsign: (a.flight || "").trim(),
    registration: a.r ?? null,
    aircraft_type: a.t ?? null,
    lat: a.lat, lon: a.lon,
    on_ground: onGround,
    altitude_ft: altFt != null ? Math.round(altFt) : null,
    speed_kmh: speedKmh != null ? Math.round(speedKmh) : null,
    track_deg: a.track ?? null,
    vertical_rate_mps: vRate != null ? +(vRate * 0.00508).toFixed(1) : null,   // ft/min -> m/s
    squawk: a.squawk ?? null,
    seconds_since_contact: a.seen != null ? Math.round(a.seen) : null,
    seconds_since_position: a.seen_pos != null ? Math.round(a.seen_pos) : null,
    distance_to_tlv_km: Math.round(distKm),
    bearing_from_tlv_deg: Math.round(bearing(TLV.lat, TLV.lon, a.lat, a.lon)),
    straight_line_minutes: speedKmh > 150 ? Math.round(distKm / speedKmh * 60) : null,
  };
}

// ---------------------------------------------------------------- OpenSky (PROVIDER=opensky)

function cacheSeconds(env) {
  return Math.max(30, Number(env.CACHE_SECONDS) || 90);
}
function hasCredentials(env) {
  return !!(env.OPENSKY_CLIENT_ID && env.OPENSKY_CLIENT_SECRET);
}

async function getSnapshot(env) {
  if (snapshot && Date.now() - snapshot.fetchedAt < cacheSeconds(env) * 1000) return snapshot;
  if (!inflight) {
    inflight = fetchStates(env).finally(() => { inflight = null; });
  }
  return inflight;
}

let authProblem = null;   // last reason the Worker fell back to anonymous calls

async function fetchStates(env, retried = false) {
  const headers = { "User-Agent": "tlv-flight-board-worker/1.0" };
  if (hasCredentials(env)) {
    // If the token server cannot be reached, positions still work anonymously (with the
    // smaller shared quota) instead of failing altogether.
    try {
      headers.Authorization = "Bearer " + await getToken(env);
      authProblem = null;
    } catch (err) {
      authProblem = String(err.message || err);
    }
  }
  const res = await fetch(OPENSKY_STATES, { headers });
  if (res.status === 401 && headers.Authorization && !retried) {
    token = null;                     // expired early; get a new one once
    return fetchStates(env, true);
  }
  if (!res.ok) {
    const err = new Error("OpenSky HTTP " + res.status);
    err.status = res.status;
    err.retryAfter = Number(res.headers.get("X-Rate-Limit-Retry-After-Seconds")) || null;
    throw err;
  }
  // The payload is ~1.5 MB. It is kept as text and searched as text: parsing all of it
  // on every request would cost more CPU than the free plan allows.
  const text = await res.text();
  const m = text.match(/"time"\s*:\s*(\d+)/);
  snapshot = {
    text,
    fetchedAt: Date.now(),
    dataTime: m ? Number(m[1]) : null,
    creditsLeft: Number(res.headers.get("X-Rate-Limit-Remaining")) || null,
  };
  return snapshot;
}

async function getToken(env) {
  if (token && Date.now() < token.expiresAt) return token.value;
  const res = await fetch(OPENSKY_TOKEN, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: env.OPENSKY_CLIENT_ID,
      client_secret: env.OPENSKY_CLIENT_SECRET,
    }),
  });
  if (!res.ok) throw new Error("OpenSky token HTTP " + res.status);
  const body = await res.json();
  // tokens last 30 minutes; renew a minute early
  token = { value: body.access_token, expiresAt: Date.now() + ((body.expires_in || 1800) - 60) * 1000 };
  return token.value;
}

// Callsigns in the payload are padded to 8 characters: "ELY324  ".
function findState(text, callsigns) {
  for (const cs of callsigns) {
    let from = 0;
    while (true) {
      const i = text.indexOf('"' + cs, from);
      if (i < 0) break;
      from = i + 1;
      const after = text.slice(i + 1 + cs.length, i + 10);
      if (!/^ *"/.test(after)) continue;          // ELY32 must not match ELY324
      const start = text.lastIndexOf("[", i);
      const end = text.indexOf("]", i);
      try {
        const s = JSON.parse(text.slice(start, end + 1));
        if (typeof s[0] === "string" && (s[1] || "").trim() === cs) return s;
      } catch { /* sensors array or odd row: fall back below */ }
      const all = JSON.parse(text).states || [];
      const hit = all.find(s => (s[1] || "").trim() === cs);
      if (hit) return hit;
    }
  }
  return null;
}

// State vector fields: https://openskynetwork.github.io/opensky-api/rest.html#all-state-vectors
function describe(s, dataTime) {
  const [icao24, callsign, country, timePos, lastContact, lon, lat, baroAlt, onGround,
         velocity, track, vRate, , geoAlt, squawk] = s;
  const distKm = lat != null && lon != null ? haversineKm(lat, lon, TLV.lat, TLV.lon) : null;
  const speedKmh = velocity != null ? velocity * 3.6 : null;
  return {
    icao24,
    callsign: (callsign || "").trim(),
    registered_in: country,
    lat, lon,
    on_ground: onGround,
    altitude_ft: baroAlt != null ? Math.round(baroAlt * 3.28084) : (geoAlt != null ? Math.round(geoAlt * 3.28084) : null),
    speed_kmh: speedKmh != null ? Math.round(speedKmh) : null,
    track_deg: track,
    vertical_rate_mps: vRate,
    squawk,
    seconds_since_contact: dataTime && lastContact ? dataTime - lastContact : null,
    seconds_since_position: dataTime && timePos ? dataTime - timePos : null,
    distance_to_tlv_km: distKm != null ? Math.round(distKm) : null,
    bearing_from_tlv_deg: lat != null && lon != null ? Math.round(bearing(TLV.lat, TLV.lon, lat, lon)) : null,
    // straight line at current speed: a rough lower bound, not an arrival estimate
    straight_line_minutes: distKm != null && speedKmh > 150 ? Math.round(distKm / speedKmh * 60) : null,
  };
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180, R = 6371;
  const a = Math.sin((lat2 - lat1) * r / 2) ** 2 +
            Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin((lon2 - lon1) * r / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
function bearing(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180;
  const y = Math.sin((lon2 - lon1) * r) * Math.cos(lat2 * r);
  const x = Math.cos(lat1 * r) * Math.sin(lat2 * r) - Math.sin(lat1 * r) * Math.cos(lat2 * r) * Math.cos((lon2 - lon1) * r);
  return (Math.atan2(y, x) / r + 360) % 360;
}

// ---------------------------------------------------------------- HTTP

function corsHeaders(request, env) {
  const allowed = (env.ALLOWED_ORIGINS || "*").split(",").map(s => s.trim()).filter(Boolean);
  const origin = request.headers.get("Origin");
  const base = { "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Max-Age": "86400", Vary: "Origin" };
  if (allowed.includes("*")) return { ...base, "Access-Control-Allow-Origin": "*" };
  if (!origin) return base;                        // direct visit (curl, address bar): no CORS needed
  if (allowed.includes(origin)) return { ...base, "Access-Control-Allow-Origin": origin };
  return null;
}

function json(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}
