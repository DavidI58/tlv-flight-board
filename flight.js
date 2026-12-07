// Tracking page for one flight: flight.html#ly324-20261203
//
// It fetches only that flight from data.gov.il (with filters, not the whole board), shows
// one of seven states (see STATES), and refreshes itself while the page is visible:
// status every 5 minutes, position every 90 seconds.
//
// Test screens for every state, with made-up data relative to now:
//   flight.html?demo=scheduled#ly324     (also: notyet, airborne, nopos, landed, cancelled, expired)
"use strict";

const { STATUS, COMPASS, nowIL, asMs, hhmm, dayLabel, fmtDur, titleCase, norm, group,
        dayOf, parseFlightHash, primaryCode, callsignsFor, fetchPosition, positionAge } = TLV;

const STATUS_MS = 5 * 60 * 1000;
const POSITION_MS = 90 * 1000;
// When to start looking for the aircraft. The dataset has no take-off time at the origin,
// so the flight duration is estimated from the great-circle distance to TLV (airports.js,
// from OurAirports): distance / 800 km/h + 30 min for take-off and landing. Long flights
// westbound into headwinds or around closed airspace take longer than that (Bangkok:
// 9.2 h estimated, about 11 h real), so the window adds 25% and one more hour. Before the
// window the page says "not airborne yet" without asking; an origin missing from
// airports.js falls back to 14 h, longer than any flight to TLV.
const TRACK_HOURS_FALLBACK = 14;
const TLV_POS = [32.0114, 34.8867];
function trackHoursBefore(f) {
  const at = (window.TLV_AIRPORTS || {})[f.CHLOC1];
  if (!at) return TRACK_HOURS_FALLBACK;
  const r = Math.PI / 180;
  const h = Math.sin((at[0] - TLV_POS[0]) * r / 2) ** 2 +
            Math.cos(at[0] * r) * Math.cos(TLV_POS[0] * r) * Math.sin((at[1] - TLV_POS[1]) * r / 2) ** 2;
  const km = 2 * 6371 * Math.asin(Math.sqrt(h));
  const estimated = km / 800 + 0.5;
  return Math.min(TRACK_HOURS_FALLBACK, Math.max(1.5, estimated * 1.25 + 1));
}

const STATES = {
  invalid:   "הקישור לא תקין",
  notyet:    "עדיין לא במאגר",
  scheduled: "מתוכננת",
  airborne:  "באוויר",
  nopos:     "באוויר, בלי מיקום",
  landed:    "נחתה",
  cancelled: "בוטלה",
  expired:   "פג תוקף",
};

const $ = id => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const code = text => { const c = el("bdi", "code", text); c.dir = "ltr"; return c; };

const link = parseFlightHash(location.hash);
const demo = new URLSearchParams(location.search).get("demo");
let flight = null;         // grouped flight (see TLV.group), or null
let sourceTime = null;     // Date the dataset was last updated
let lastStatusAt = 0;
let lastPosition = null;   // last /position answer
let stats = null;          // rows from /stats, or "error"
let statsFor = "";         // the flight numbers stats was fetched for
const shownTimes = new Map();   // what the time tiles showed, so only changed tiles turn over
let timers = [];

// ---------------------------------------------------------------- data

// The flight in the link. Two small requests instead of the whole board:
// 1. rows of this airline + number; 2. rows sharing its time and place = its codeshares.
async function fetchFlight() {
  const n = link.number;
  const numbers = [...new Set([n, n.padStart(3, "0"), n.padStart(4, "0")])];
  const rows = await TLV.datastore({
    filters: JSON.stringify({ CHOPER: link.airline, CHFLTN: numbers }), limit: "100",
  });
  const mine = rows.filter(r => norm(r.CHOPER + String(r.CHFLTN).replace(/^0+/, "")) === link.key);
  const pick = choose(mine);
  if (!pick) return null;
  const siblings = await TLV.datastore({
    filters: JSON.stringify({ CHAORD: pick.CHAORD, CHSTOL: pick.CHSTOL, CHLOC1: pick.CHLOC1 }), limit: "50",
  });
  return group(siblings.length ? siblings : [pick]).find(g => g.codeKeys.includes(link.key)) || group([pick])[0];
}

// The row the link means: that day if the link has one, otherwise the nearest one that
// has not landed yet (or the latest). Arrivals before departures: this page is for them.
function choose(rows) {
  let pool = link.day ? rows.filter(r => dayOf(r) === link.day) : rows;
  if (!pool.length) return null;
  const arrivals = pool.filter(r => r.CHAORD === "A");
  if (arrivals.length) pool = arrivals;
  const now = nowIL();
  const upcoming = pool.filter(r => (r.CHPTOL || r.CHSTOL) >= addHours(now, -3))
    .sort((a, b) => (a.CHPTOL || a.CHSTOL).localeCompare(b.CHPTOL || b.CHSTOL));
  return upcoming[0] || pool.sort((a, b) => b.CHSTOL.localeCompare(a.CHSTOL))[0];
}
const addHours = (local, h) => new Date(asMs(local) + h * 3600e3).toISOString().slice(0, 19);
const hoursUntil = local => (asMs(local) - asMs(nowIL())) / 3600e3;

async function refreshStatus() {
  try {
    if (demo) {
      ({ flight, sourceTime } = demoData(demo));
    } else {
      const [f, t] = await Promise.all([fetchFlight(), TLV.sourceModified().catch(() => null)]);
      flight = f;
      sourceTime = t;
    }
    lastStatusAt = Date.now();
    render();
    if (canTrack()) refreshPosition();
    refreshStats();
  } catch (e) {
    // Keep what is on screen; say that it may be old.
    if (flight) {
      $("banner").hidden = false;
      $("banner").className = "banner info";
      $("banner").textContent = "לא הצלחתי לרענן את הנתונים. מוצג המידע האחרון שנטען.";
    } else {
      showState(`לא הצלחתי להגיע למאגר הטיסות (${e.message}). בדקו את החיבור לאינטרנט, והדף ינסה שוב בעוד כמה דקות.`);
    }
  }
}

function canTrack() {
  if (!flight || flight.CHAORD !== "A") return false;
  if (["LANDED", "CANCELED", "CANCELLED"].includes(flight.CHRMINE)) return false;
  if (!demo && !TLV.POSITION_API) return false;
  if (!callsignsFor(flight).length) return false;
  const h = hoursUntil(flight.CHPTOL || flight.CHSTOL);
  return h < trackHoursBefore(flight) && h > -1;
}

async function refreshPosition() {
  if (!canTrack()) return;
  try {
    lastPosition = demo ? demoPosition(demo) : await fetchPosition(callsignsFor(flight));
  } catch (e) {
    lastPosition = { error: e.code || "unreachable" };
  }
  render();
}

// History changes once a day: fetched once per set of flight numbers.
async function refreshStats() {
  if (!link) return;
  const codes = flight ? flight.codes : [link.label];
  if (codes.join() === statsFor) return;
  statsFor = codes.join();
  if (!demo && !TLV.STATS_API) return;
  try {
    stats = demo ? demoStats(demo) : await TLV.fetchStats(codes);
  } catch {
    stats = "error";
  }
  render();
}

// ---------------------------------------------------------------- state

function stateOf() {
  if (!link) return "invalid";
  if (!flight) {
    // The dataset holds about a day back and a few days ahead.
    const today = nowIL().slice(0, 10);
    if (!link.isoDay || link.isoDay >= today) return "notyet";
    return "expired";
  }
  if (["CANCELED", "CANCELLED"].includes(flight.CHRMINE)) return "cancelled";
  if (flight.CHRMINE === "LANDED") {
    return hoursUntil(flight.CHPTOL || flight.CHSTOL) < -24 ? "expired" : "landed";
  }
  if (flight.CHAORD === "A" && lastPosition?.found && !lastPosition.aircraft.on_ground) return "airborne";
  if (flight.CHAORD === "A" && (flight.CHRMINE === "LANDING" || hoursUntil(flight.CHPTOL || flight.CHSTOL) < 1)
      && !(lastPosition?.found)) return "nopos";
  return "scheduled";
}

// ---------------------------------------------------------------- render

function render() {
  const state = stateOf();
  document.body.dataset.state = state;
  renderHeader();
  renderBanner(state);
  renderCard(state);
  renderPosition(state);
  renderHistory(state);
  $("state").hidden = true;
  $("share").hidden = !link || !navigator.share && !navigator.clipboard;

  if (state === "invalid") {
    showState("הקישור לא מכיל מספר טיסה תקין. קישור תקין נראה כך: flight.html#ly324-20261203");
  } else if (state === "notyet") {
    showState(`רשות שדות התעופה עוד לא פרסמה את טיסה ${link.label}` +
      (link.isoDay ? ` ל${dayLabel(link.isoDay)}` : "") +
      ". הטיסה תופיע כאן כשתפורסם, בדרך כלל כמה ימים מראש. הדף בודק שוב כל 5 דקות.");
  } else if (state === "expired" && !flight) {
    showState(`טיסה ${link.label}` + (link.isoDay ? ` מ${dayLabel(link.isoDay)}` : "") +
      " כבר לא נמצאת במאגר. המאגר שומר טיסות רק כיום אחורה.");
  }
}

function renderHeader() {
  if (!link) { $("title").textContent = "מעקב טיסה"; return; }
  const title = $("title");
  title.textContent = "";
  if (!flight) {
    title.append(code(link.label));
    document.title = `מעקב טיסה ${link.label}`;
    return;
  }
  const lead = primaryCode(flight, link.key);
  const place = flight.CHLOC1TH || titleCase(flight.CHLOC1T || flight.CHLOC1D);
  title.append(code(lead), ` · ${place}`);
  document.title = `${lead} · ${place}`;
  const airline = titleCase(flight.airlines[flight.codes.indexOf(lead)]);
  $("eyebrow").textContent = `${flight.CHAORD === "A" ? "נחיתה" : "המראה"} · ${dayLabel(flight.CHSTOL.slice(0, 10))}`;
  const also = $("also");
  also.textContent = "";
  also.append(airline);
  const others = flight.codes.filter(c => c !== lead);
  if (others.length) also.append(" · גם ", code(others.join(", ")));
}

function renderBanner(state) {
  const b = $("banner");
  b.hidden = true;
  if (state === "cancelled") {
    b.hidden = false; b.className = "banner bad";
    b.textContent = "הטיסה בוטלה. כדאי לבדוק מול חברת התעופה אם נקבעה טיסה חלופית.";
  } else if (state === "expired" && flight) {
    b.hidden = false; b.className = "banner info";
    b.textContent = "הטיסה נחתה לפני יותר מיממה. זה הסיכום האחרון שנשמר.";
  }
}

function renderCard(state) {
  const card = $("card");
  card.textContent = "";
  card.hidden = !flight;
  if (!flight) return;
  const f = flight;
  const arrival = f.CHAORD === "A";
  const changed = TLV.isNotable(f);
  const differs = f.CHPTOL && f.CHPTOL !== f.CHSTOL;
  const cls = STATUS[f.CHRMINE] ?? "";
  card.className = "card" + (changed ? " changed" : "") + (changed && f.delay > 0 ? " late" : "") + (cls === "bad" ? " cancelled" : "");

  const label = state === "landed" || state === "expired" ? (arrival ? "נחתה ב-" : "המריאה ב-")
    : (arrival ? "נחיתה צפויה" : "המראה צפויה");
  const when = el("div", "when");
  const est = el("span", "est");
  est.append(TLV.flaps(hhmm(f.CHPTOL || f.CHSTOL), "card", shownTimes));
  when.append(el("span", "when-label", label), est);
  if (differs) {
    // Struck through only when the shift is notable; a few minutes is just "planned: 14:35".
    const s = el("span", "sched" + (changed ? " moved" : "")); s.append(changed ? "במקום " : "מתוכנן ", code(hhmm(f.CHSTOL)));
    when.append(s);
  } else if (state !== "landed" && state !== "expired") {
    when.append(el("span", "sched", "לפי התכנון"));
  }

  const facts = el("div", "facts");
  facts.append(el("span", "pill " + cls + (f.CHRMINE === "LANDING" ? " blink" : ""), f.CHRMINH || f.CHRMINE));
  if (Math.abs(f.delay) >= 10 && cls !== "bad") {
    facts.append(el("span", "delta" + (f.delay < 0 ? " early" : ""), f.delay > 0 ? `איחור של ${fmtDur(f.delay)}` : `מוקדם ב-${fmtDur(-f.delay)}`));
  }
  const term = el("span", null, "טרמינל ");
  term.append(code(String(f.CHTERM)));
  facts.append(term);

  card.append(when, facts, freshness());
}

// "Updated X minutes ago": from the dataset's own update time, so it says how old the
// information is, not when this page last asked.
function freshness() {
  const p = el("div", "fresh");
  if (sourceTime) {
    const mins = Math.max(0, Math.round((Date.now() - sourceTime) / 60000));
    p.textContent = mins < 1 ? "רשות שדות התעופה עדכנה את הנתונים עכשיו" : `רשות שדות התעופה עדכנה את הנתונים לפני ${mins} דק׳`;
  } else if (lastStatusAt) {
    p.textContent = "נטען ב-" + new Date(lastStatusAt).toLocaleTimeString("he-IL", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit" });
  }
  return p;
}

function renderPosition(state) {
  const section = $("position");
  const box = $("pos");
  box.textContent = "";
  const show = flight && flight.CHAORD === "A" && ["scheduled", "airborne", "nopos"].includes(state);
  section.hidden = !show;
  if (!show) return;

  const note = text => box.append(el("div", "pos-note", text));
  if (!callsignsFor(flight).length) {
    box.append(el("div", "pos-main", "אין מיקום לטיסה הזו"));
    note("חברת התעופה משדרת אות קריאה שלא תואם למספר הטיסה, ולכן אי אפשר לזהות את המטוס. השעה בכרטיס היא המידע הרשמי.");
    return;
  }
  if (!demo && !TLV.POSITION_API) {
    box.append(el("div", "pos-main", "מיקום המטוס לא זמין כרגע"));
    note("שירות המיקום עוד לא מחובר. השעה בכרטיס היא המידע הרשמי.");
    return;
  }
  if (!canTrack()) {
    box.append(el("div", "pos-main", "המטוס עוד לא באוויר"));
    note("המיקום יופיע כאן אחרי שהמטוס ימריא.");
    return;
  }
  const p = lastPosition;
  if (!p) { note("מחפש את המטוס…"); return; }
  if (p.error) {
    box.append(el("div", "pos-main", "המיקום לא זמין כרגע"));
    note(p.error === "opensky_quota_exhausted"
      ? "המכסה היומית של שירות המיקום נגמרה, והיא תתחדש מחר. השעה בכרטיס לא מושפעת מזה."
      : "לא הצלחתי להגיע לשירות המיקום. הדף ינסה שוב בעוד דקה וחצי.");
    return;
  }
  if (!p.found) {
    box.append(el("div", "pos-main", state === "nopos" ? "המטוס לא נראה כרגע" : "המטוס עוד לא באוויר"));
    note("המטוס לא משדר מיקום שאפשר לקלוט. זה קורה לפני ההמראה, ומעל אזורים בלי כיסוי, כמו חלקים מהים התיכון.");
    return;
  }
  const a = p.aircraft;
  const main = el("div", "pos-main");
  if (a.on_ground) {
    main.textContent = a.distance_to_tlv_km < 5 ? "על הקרקע בנתב״ג" : `על הקרקע, ${a.distance_to_tlv_km.toLocaleString("he-IL")} ק״מ מנתב״ג`;
  } else {
    const side = a.bearing_from_tlv_deg != null ? COMPASS[Math.round(a.bearing_from_tlv_deg / 45) % 8] : "";
    main.textContent = `${a.distance_to_tlv_km.toLocaleString("he-IL")} ק״מ מנתב״ג, מ${side}`;
  }
  const facts = el("div", "pos-facts");
  const bits = [];
  if (!a.on_ground && a.altitude_ft != null) bits.push(`גובה ${a.altitude_ft.toLocaleString("he-IL")} רגל`);
  if (!a.on_ground && a.speed_kmh != null) bits.push(`${a.speed_kmh.toLocaleString("he-IL")} קמ״ש`);
  if (!a.on_ground && a.vertical_rate_mps != null && a.vertical_rate_mps < -2) bits.push("בירידה");
  const age = positionAge(p);
  if (age != null) bits.push(age < 5 ? "המיקום עדכני" : age < 60 ? `המיקום מלפני ${age} שנ׳` : `המיקום מלפני ${Math.round(age / 60)} דק׳`);
  facts.textContent = bits.join(" · ");
  box.append(main, facts, el("div", "pos-src", `${a.callsign} · ${sourceName(p.source)}`));
}

// ---------------------------------------------------------------- history

const MIN_HISTORY = 8;   // below this, a range says more about chance than about the flight

// Context, not a forecast (D-3): what past landings of this flight number were like, in
// one plain sentence, with how often it happened below. Under MIN_HISTORY landings the
// section is not shown at all.
function renderHistory(state) {
  const section = $("history");
  const box = $("hist");
  box.textContent = "";
  let show = link && ["notyet", "scheduled", "airborne", "nopos"].includes(state) &&
             (!flight || flight.CHAORD === "A") && (demo || TLV.STATS_API) && Array.isArray(stats);

  // The number the link asked for, if it has history; otherwise the code with the most.
  let row = null;
  if (show) {
    const lead = flight ? primaryCode(flight, link.key) : link.label;
    const keyOf = r => norm(r.airline + r.flight_no);
    row = stats.find(r => keyOf(r) === norm(lead.replace(/\s0*/, ""))) || [...stats].sort((a, b) => b.n - a.n)[0];
    show = !!row && row.n >= MIN_HISTORY;
  }
  section.hidden = !show;
  if (!show) return;

  const c = classifyHistory(row);
  box.append(el("div", "hist-head", c.head));
  box.append(el("div", "hist-detail", c.detail));
  const since = row.first_day.split("-").reverse().slice(0, 2).map(Number).join(".");
  const basis = el("div", "hist-basis");
  basis.append(`לפי ${row.n} הנחיתות של `, code(`${row.airline} ${row.flight_no}`), ` מאז ${since}`);
  if (row.n_expected && row.n / row.n_expected < 0.8) basis.append(" (לחלק מהטיסות לא נרשמה שעת נחיתה)");
  basis.append(". זה מה שקרה בטיסות קודמות, לא תחזית: השעה בכרטיס היא העדכנית.");
  box.append(basis);
}

// Delay = published landing time minus scheduled time (minutes; negative = early).
// p25/p50/p75 are the quarter, half and three-quarter points of past landings; pct_* are
// shares of landings. Thresholds were chosen on the real data (07.12.2026, 260 flight
// numbers): most flights land early, since schedules include slack.
function classifyHistory(r) {
  const tenths = pct => Math.round((pct ?? 0) / 10);
  const howOften = (pct, what) => {
    const t = tenths(pct);
    if (t <= 0) return `כמעט אף פעם ${what.never}.`;
    if (t >= 10) return `כמעט תמיד ${what.always}.`;
    return `בערך ${t} מתוך 10 נחיתות ${what.some}.`;
  };
  const late15 = { never: "לא מאחרת ביותר מרבע שעה", always: "מאחרת ביותר מרבע שעה", some: "היו באיחור של יותר מרבע שעה" };
  const late30 = { never: "לא מאחרת ביותר מחצי שעה", always: "מאחרת ביותר מחצי שעה", some: "היו באיחור של יותר מחצי שעה" };
  const early10 = { never: "לא נוחתת יותר מ-10 דק׳ לפני הזמן", always: "נוחתת יותר מ-10 דק׳ לפני הזמן", some: "נחתו יותר מ-10 דק׳ לפני הזמן" };
  const about = m => { const r5 = Math.max(5, Math.round(Math.abs(m) / 5) * 5); return r5 === 60 ? "כשעה" : r5 === 30 ? "כחצי שעה" : r5 === 15 ? "כרבע שעה" : `כ-${r5} דק׳`; };

  if (r.p50 <= -10 && r.p75 <= 0)
    return { head: `בדרך כלל נוחתת מוקדם, ${about(r.p50)} לפני הזמן`, detail: howOften(r.pct_early_10, early10) };
  if (r.p75 <= 10)
    return { head: "בדרך כלל נוחתת בזמן", detail: howOften(r.pct_over_15, late15) };
  if (r.p25 <= 5 && r.p75 >= 45)
    return { head: "זמני הנחיתה שלה משתנים מאוד", detail: `לפעמים בזמן, אבל ${howOften(r.pct_over_30, late30)}` };
  if (r.p50 < 15 && (r.pct_over_15 ?? 0) < 35)
    return { head: "לרוב בזמן, אבל לפעמים מאחרת", detail: howOften(r.pct_over_15, late15) };
  if (r.p50 < 15)
    return { head: "מאחרת לעיתים קרובות", detail: howOften(r.pct_over_15, late15) };
  if (r.p50 < 30)
    return { head: `בדרך כלל מאחרת, ${about(r.p50)}`, detail: howOften(r.pct_over_15, late15) };
  if (r.p50 < 60)
    return { head: `בדרך כלל מאחרת, ${about(r.p50)}`, detail: howOften(r.pct_over_30, late30) };
  return { head: "בדרך כלל מאחרת בשעה ויותר", detail: howOften(r.pct_over_30, late30) };
}

const sourceName = s => s === "adsb.lol" ? "adsb.lol (ODbL)" : s || "";

function showState(text) {
  $("state").hidden = false;
  $("state").textContent = text;
}

// ---------------------------------------------------------------- share

async function share() {
  const btn = $("share");
  const url = location.href.split("?")[0];
  const done = text => { btn.textContent = text; setTimeout(() => { btn.textContent = "שתף מעקב"; }, 2500); };
  if (navigator.share) {
    try {
      await navigator.share({ title: document.title, url });
      return;
    } catch (e) {
      if (e.name === "AbortError") return;
    }
  }
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(url).then(() => done("הקישור הועתק"), () => done("העתקה נכשלה"));
  }
}

// ---------------------------------------------------------------- refresh loop

// Nothing runs while the page is hidden (a tab in the background, a locked phone).
// On return, whatever is due runs at once.
function start() {
  stop();
  if (Date.now() - lastStatusAt >= STATUS_MS) refreshStatus();
  else if (canTrack()) refreshPosition();
  timers.push(setInterval(refreshStatus, STATUS_MS));
  timers.push(setInterval(refreshPosition, POSITION_MS));
  timers.push(setInterval(() => { if (flight) renderCard(stateOf()); }, 60 * 1000)); // "X minutes ago"
}
function stop() {
  timers.forEach(clearInterval);
  timers = [];
}
document.addEventListener("visibilitychange", () => (document.hidden ? stop() : start()));
window.addEventListener("hashchange", () => location.reload());
$("share").addEventListener("click", share);
$("board").href = "index.html" + (link ? "#" + location.hash.slice(1) : "");

if (!link) render();
else start();

// ---------------------------------------------------------------- demo data

function demoData(kind) {
  const now = nowIL();
  const at = h => addHours(now, h).slice(0, 16) + ":00";
  const base = {
    CHOPER: link?.airline || "LY", CHFLTN: link?.number || "324", CHOPERD: "EL AL ISRAEL AIRLINES",
    CHAORD: "A", CHLOC1: "CDG", CHLOC1D: "PARIS", CHLOC1T: "PARIS", CHLOC1TH: "פריז",
    CHLOC1CH: "צרפת", CHLOCCT: "FRANCE", CHTERM: 3, CHCINT: "", CHCKZN: "",
  };
  const v = {
    scheduled: { CHSTOL: at(20), CHPTOL: at(20.5), CHRMINE: "DELAYED", CHRMINH: "עיכוב" },
    airborne:  { CHSTOL: at(1.5), CHPTOL: at(1.6), CHRMINE: "ON TIME", CHRMINH: "בזמן" },
    nopos:     { CHSTOL: at(0.5), CHPTOL: at(0.5), CHRMINE: "LANDING", CHRMINH: "בנחיתה", CHOPER: "FR", CHOPERD: "RYANAIR" },
    landed:    { CHSTOL: at(-2), CHPTOL: at(-1.8), CHRMINE: "LANDED", CHRMINH: "נחתה" },
    cancelled: { CHSTOL: at(3), CHPTOL: at(3), CHRMINE: "CANCELED", CHRMINH: "מבוטלת" },
    expired:   { CHSTOL: at(-30), CHPTOL: at(-29.5), CHRMINE: "LANDED", CHRMINH: "נחתה" },
  }[kind];
  if (!v) return { flight: null, sourceTime: new Date(Date.now() - 6 * 60000) };   // "notyet"
  const row = { ...base, ...v };
  const codeshare = { ...row, CHOPER: "AF", CHFLTN: "7070", CHOPERD: "AIR FRANCE" };
  const key = norm(row.CHOPER + row.CHFLTN);
  if (link && key !== link.key) link.key = key;                 // demo: lead with the demo's own number
  const rows = kind === "nopos" ? [row] : [row, codeshare];     // nopos: no codeshare that has a callsign
  return { flight: group(rows)[0], sourceTime: new Date(Date.now() - 6 * 60000) };
}

function demoStats(kind) {
  if (kind === "nopos") return [{ airline: "FR", flight_no: "1234", n: 5, n_expected: 6 }];
  return [{ airline: "LY", flight_no: "324", n: 17, n_expected: 21, p25: -6, p50: 8, p75: 24, pct_over_15: 35,
            pct_early_10: 12, pct_over_30: 12, first_day: "2026-11-11", last_day: "2026-12-02" }];
}

function demoPosition(kind) {
  if (kind !== "airborne") return { found: false };
  return {
    found: true, source: "adsb.lol", data_time: Math.floor(Date.now() / 1000) - 20,
    aircraft: { callsign: "ELY324", on_ground: false, altitude_ft: 31000, speed_kmh: 830, vertical_rate_mps: 0,
                distance_to_tlv_km: 640, bearing_from_tlv_deg: 300, seconds_since_position: 4, icao24: "738abc" },
  };
}
