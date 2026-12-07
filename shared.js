// Shared by index.html (the board) and flight.html (one flight's tracking page).
// A classic script, not a module, so both pages still work when opened from disk.
// Everything is on one global: TLV.
(function () {
  "use strict";

  // Address of the Cloudflare Worker for live positions (see worker/). Empty = no position.
  const POSITION_API = "https://tlv-flight-position.flight-board.workers.dev";
  // Cloud collector (cloud-collector/): delay history per flight number. Empty = none.
  const STATS_API = "https://tlv-flight-collector.flight-board.workers.dev";

  const API = "https://data.gov.il/api/3/action";
  const RESOURCE = "e83f763b-b7d7-479e-b172-ae981ddc6de5";

  // Airline IATA code -> ICAO prefix used in the aircraft's radio callsign (LY 324 -> ELY324).
  // Only airlines whose callsign usually follows the flight number. Others are left out on purpose.
  const ICAO = {
    LY: "ELY", "6H": "ISR", IZ: "AIZ", BZ: "BBG", E2: "HFA",
    A3: "AEE", AA: "AAL", AF: "AFR", AM: "AMX", AR: "ARG", AZ: "ITY", B2: "BRU", BA: "BAW",
    BT: "BTI", DE: "CFG", DL: "DAL", EK: "UAE", ET: "ETH", EW: "EWG", EY: "ETD", GQ: "SEH",
    HM: "SEY", HY: "UZB", I2: "IBS", IB: "IBE", J2: "AHY", JU: "ASL", KL: "KLM", KQ: "KQA",
    LH: "DLH", LO: "LOT", LX: "SWR", MU: "CES", OS: "AUA", QF: "QFA", QS: "TVS", RO: "ROT",
    SK: "SAS", SN: "BEL", TG: "THA", TO: "TVF", TP: "TAP", UA: "UAL", UX: "AEA", VN: "HVN",
    VS: "VIR", VY: "VLG", W4: "WMT", W6: "WZZ", W9: "WUK", WZ: "RWZ",
  };

  // CHRMINE (English status) -> pill style. CHRMINH is the Hebrew label shown on the board.
  const STATUS = {
    "ON TIME": "ok", "LANDED": "ok", "DEPARTED": "ok", "EARLY": "ok",
    "LANDING": "warn", "DELAYED": "warn", "FINAL": "warn", "NOT FINAL": "", "CHECKIN": "",
    "CANCELED": "bad", "CANCELLED": "bad",
  };

  // --- time: the API gives naive local Israel time ("2026-11-05T20:10:00") ---
  function nowIL() {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Jerusalem", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date()).map(x => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
  }
  const asMs = s => Date.parse(s + "Z"); // as UTC, only for arithmetic between two local times
  const hhmm = s => s ? s.slice(11, 16) : "—";
  const addDays = (isoDay, n) => new Date(Date.parse(isoDay + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
  function dayLabel(isoDay) {
    const today = nowIL().slice(0, 10);
    if (isoDay === today) return "היום";
    if (isoDay === addDays(today, 1)) return "מחר";
    if (isoDay === addDays(today, -1)) return "אתמול";
    const d = new Date(isoDay + "T12:00:00Z");
    return d.toLocaleDateString("he-IL", { weekday: "long", day: "numeric", month: "numeric", timeZone: "UTC" });
  }
  const fmtDur = m => m < 60 ? `${m} דק׳` : `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")} ש׳`;
  const titleCase = s => (s || "").toLowerCase().replace(/\s+/g, " ").replace(/\b\w/g, c => c.toUpperCase());

  // A shift smaller than this is not highlighted: the dataset moves estimates by a few
  // minutes all the time, and highlighting every one turned most of the board burgundy.
  const NOTABLE_MIN = 10;
  const isNotable = f => !!f.CHPTOL && Math.abs(f.delay ?? 0) >= NOTABLE_MIN;

  const norm = s => (s || "").toString().toLowerCase().replace(/[\s'"׳״\-.]/g, "");
  const flightCode = r => `${r.CHOPER} ${String(r.CHFLTN).trim()}`;

  // Merge codeshares: same direction, scheduled time, place, terminal, estimate and status =
  // one physical flight (inferred).
  function group(records) {
    const map = new Map();
    for (const r of records) {
      const key = [r.CHAORD, r.CHSTOL, r.CHPTOL, r.CHLOC1, r.CHTERM, r.CHRMINE].join("|");
      if (!map.has(key)) map.set(key, { ...r, codes: [], airlines: [] });
      const g = map.get(key);
      g.codes.push(flightCode(r));
      g.airlines.push(r.CHOPERD);
    }
    return [...map.values()].map(g => {
      // primary: the place itself and the flight numbers; secondary: country and airline.
      // Kept apart so "פריס" finds Paris and not Cyprus ("קפריסין").
      g.places = [g.CHLOC1TH, g.CHLOC1T, g.CHLOC1D, g.CHLOC1].map(norm).filter(Boolean);
      g.codeKeys = g.codes.flatMap(c => {
        const [op, num] = c.split(" ");
        return [norm(op + num), norm(op + num.replace(/^0+/, ""))];
      });
      g.secondary = [g.CHLOC1CH, g.CHLOCCT, ...g.airlines].map(norm).filter(Boolean);
      g.delay = (g.CHPTOL && g.CHSTOL) ? Math.round((asMs(g.CHPTOL) - asMs(g.CHSTOL)) / 60000) : 0;
      return g;
    }).sort((a, b) => (a.CHPTOL || a.CHSTOL).localeCompare(b.CHPTOL || b.CHSTOL));
  }

  // ---- links to one flight: #<airline><number>[-YYYYMMDD], e.g. #ly324-20261112 ----
  const dayOf = f => f.CHSTOL.slice(0, 10).replace(/-/g, "");
  function parseFlightHash(hash) {
    const raw = decodeURIComponent((hash || "").replace(/^#/, "")).toLowerCase();
    const m = raw.match(/^([a-z0-9]{2})0*(\d{1,4})(?:-(\d{8}))?$/);
    if (!m) return null;
    return {
      key: m[1] + m[2], airline: m[1].toUpperCase(), number: m[2], day: m[3] || null,
      isoDay: m[3] ? m[3].replace(/(\d{4})(\d\d)(\d\d)/, "$1-$2-$3") : null,
      label: (m[1] + " " + m[2]).toUpperCase(),
    };
  }
  // The number the person asked for (LY 324) leads, not whichever codeshare came first (AF 7070).
  function primaryCode(f, askedKey) {
    return f.codes.find(c => {
      const [o, n] = c.split(" ");
      return norm(o + n) === askedKey || norm(o + n.replace(/^0+/, "")) === askedKey;
    }) || f.codes[0];
  }
  function linkFor(f, askedKey) {
    const [op, num] = primaryCode(f, askedKey).split(" ");
    return `${op}${num.replace(/^0+/, "")}-${dayOf(f)}`.toLowerCase();
  }
  // Address of the tracking page for a flight, next to the current page.
  function trackingUrl(f, askedKey) {
    return new URL("flight.html#" + linkFor(f, askedKey), location.href).href;
  }

  // ---- live position ----
  function callsignsFor(f) {
    // operating flights usually have short numbers, codeshares 4-digit ones: try short first
    const codes = [...f.codes].sort((a, b) => a.split(" ")[1].length - b.split(" ")[1].length);
    const out = [];
    for (const c of codes) {
      const [op, num] = c.split(" ");
      if (!ICAO[op]) continue;
      for (const n of [num.replace(/^0+/, ""), num]) {
        const cs = ICAO[op] + n;
        if (!out.includes(cs)) out.push(cs);
      }
    }
    return out.slice(0, 4);
  }
  const COMPASS = ["צפון", "צפון-מזרח", "מזרח", "דרום-מזרח", "דרום", "דרום-מערב", "מערב", "צפון-מערב"];

  async function fetchPosition(callsigns) {
    const res = await fetch(`${POSITION_API.replace(/\/$/, "")}/position?callsign=${callsigns.join(",")}`);
    const body = await res.json();
    if (!res.ok) {
      const err = new Error(body.error || "HTTP " + res.status);
      err.code = body.error;
      throw err;
    }
    return body;
  }
  // Seconds since the position was measured. The Worker reuses one OpenSky snapshot for up
  // to 90 s, so the age is measured against now, not against the snapshot.
  function positionAge(body) {
    const a = body.aircraft;
    const lag = a.seconds_since_position ?? a.seconds_since_contact;
    return lag != null && body.data_time ? Math.max(0, Math.round(Date.now() / 1000 - (body.data_time - lag))) : null;
  }

  // Delay history of flight numbers ("LY 324", "AF 7070"), one row each where there is one.
  async function fetchStats(codes) {
    const q = codes.map(c => c.replace(/\s+/g, "")).join(",");
    const res = await fetch(`${STATS_API.replace(/\/$/, "")}/stats?flight=${encodeURIComponent(q)}`);
    if (!res.ok) throw new Error("HTTP " + res.status);
    return (await res.json()).flights || [];
  }

  // ---- split-flap tiles (styles in theme.css) ----
  // One tile per character. memo remembers what each key showed last time, so only tiles
  // whose character changed turn over. Screen readers get the text once, not tile by tile.
  function flaps(text, key, memo) {
    const box = document.createElement("span");
    box.className = "flaps";
    box.setAttribute("role", "img");
    box.setAttribute("aria-label", text);
    const before = memo ? memo.get(key) : undefined;
    [...text].forEach((ch, i) => {
      const t = document.createElement("span");
      t.className = "flap" + (ch === ":" || ch === " " ? " sep" : "");
      t.textContent = ch;
      t.setAttribute("aria-hidden", "true");
      if (before !== undefined ? before[i] !== ch : true) if (ch !== " " && ch !== ":") t.classList.add("flip");
      box.append(t);
    });
    if (memo) memo.set(key, text);
    return box;
  }

  // ---- data.gov.il ----
  async function datastore(params) {
    const q = new URLSearchParams({ resource_id: RESOURCE, ...params });
    const res = await fetch(`${API}/datastore_search?${q}`);
    if (!res.ok) throw new Error("HTTP " + res.status);
    const body = await res.json();
    if (!body.success) throw new Error("API error");
    return body.result.records;
  }
  // last_modified of the resource, as a Date (the API gives UTC without a "Z")
  async function sourceModified() {
    const res = await fetch(`${API}/resource_show?id=${RESOURCE}`);
    const lm = (await res.json())?.result?.last_modified;
    return lm ? new Date(lm.replace(/\.\d+$/, "") + "Z") : null;
  }

  window.TLV = {
    POSITION_API, STATS_API, API, RESOURCE, ICAO, STATUS, COMPASS, fetchStats,
    NOTABLE_MIN, isNotable, flaps, nowIL, asMs, hhmm, addDays, dayLabel, fmtDur, titleCase, norm, flightCode, group,
    dayOf, parseFlightHash, primaryCode, linkFor, trackingUrl,
    callsignsFor, fetchPosition, positionAge, datastore, sourceModified,
  };
})();
