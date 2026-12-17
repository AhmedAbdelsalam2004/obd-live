/*
 * OBD Live - phone/desktop app for the OBD-II IoT device. Display only: health scores, alerts
 * and trouble-code analysis are computed on the device (firmware diag.cpp).
 *
 * Ways to get data (all carry the same status/info/data payloads, see telemetry.h):
 *   cloud  MQTT over WebSocket, topics obdiot/<id>/# (watch from anywhere, near or far).
 *   local  page served by the device itself (phone on its Wi-Fi "OBD-XXXXXX", http://192.168.4.1):
 *          WebSocket /ws. Works with no internet; device settings are changed here.
 *   ble    Bluetooth LE (Web Bluetooth). OFF (USE_BLE): with Bluetooth on, the ESP32 had too little
 *          RAM left for TLS to the cloud broker. The code stays for a board with more RAM.
 * Tabs: Health (home) · Live (gauges, tiles, trends) · Codes · Trip · Settings
 */
"use strict";

const DEFAULT_BROKER = "wss://broker.hivemq.com:8884/mqtt";
const STALE_S = 3;            // data older than this is "delayed"
const HIST_S = 600;           // keep 10 min of history for the trend charts
const MAX_TRIP_GAP_S = 5;     // don't integrate distance across gaps longer than this
const BLE_UUID = {
  svc: "0bd10001-5a1e-4c0d-9b3e-0b0d11ae0001",
  tx: "0bd10002-5a1e-4c0d-9b3e-0b0d11ae0001",   // notify: device -> app
  rx: "0bd10003-5a1e-4c0d-9b3e-0b0d11ae0001",   // write: commands
};
const $ = id => document.getElementById(id);

const LABELS = {
  rpm: "Engine speed", speed: "Speed", throttle: "Throttle", load: "Engine load", maf: "Air flow (MAF)",
  map: "Manifold pressure", timing: "Timing advance", coolant: "Coolant", iat: "Intake air", oil: "Oil temp",
  volts: "Voltage", fuel: "Fuel level", runtime: "Engine run time", baro: "Barometric", ambient: "Outside air",
  stft: "Fuel trim (short)", ltft: "Fuel trim (long)",
};
// units of the values a freeze frame can hold (same keys as live data)
const FF_UNIT = { rpm: "rpm", speed: "km/h", throttle: "%", load: "%", maf: "g/s", map: "kPa", timing: "°", coolant: "°C",
  iat: "°C", volts: "V", stft: "%", ltft: "%" };
const SUB_LABEL = { cool: "Cooling", chg: "Charging", fuel: "Fuel & air", ign: "Ignition & idle" };
const FEAT_LABEL = { idle_rpm: "Idle speed", idle_rough: "Idle smoothness", idle_trim: "Fuel trim at idle",
  cruise_trim: "Fuel trim when cruising", volts: "Charging voltage", coolant: "Warm engine temperature" };
const unitText = u => (u === "C" ? "°C" : u);
const isNum = v => typeof v === "number" && isFinite(v);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// ------------------------------------------------------------------ settings
const settings = Object.assign({ deviceId: "", broker: DEFAULT_BROKER, mqttUser: "", mqttPass: "", wake: true, bleName: "", pin: "" },
  JSON.parse(localStorage.getItem("obdlive.settings") || "{}"));
const urlId = new URLSearchParams(location.search).get("id");
if (urlId && /^[0-9a-f]{12}$/i.test(urlId)) settings.deviceId = urlId.toLowerCase();
const saveSettings = () => localStorage.setItem("obdlive.settings", JSON.stringify(settings));
saveSettings();

// ------------------------------------------------------------------ state
let MODE = "cloud";   // "local" (page served by the device) | "cloud" (hosted copy, + Bluetooth)
const S = {
  net: null, netUp: false, connecting: false,   // MQTT client, or the local WebSocket
  devStatus: null,    // status from the device directly (BLE / local): Wi-Fi, phones, cloud
  cloudStatus: null,  // retained status on the broker (online / last will)
  info: null,         // {ecu, vin, pids:[{key,pid,unit}]}
  data: null, dataAt: 0, dataSrc: "",
  srcAt: { ble: 0, cloud: 0, local: 0 },
  msgCount: 0, lastLink: null, lastUp: null,
  lastDtc: null, lastDtcAt: 0,
};
const hist = {};      // key -> [{t, v, why}]
const fresh = t => t && (Date.now() - t) / 1000 <= STALE_S;
const dataFresh = () => S.data && fresh(S.dataAt);

function log(msg) {
  const el = $("log"), row = document.createElement("div");
  row.innerHTML = `${new Date().toLocaleTimeString()} <b></b>`;
  row.querySelector("b").textContent = msg;
  el.prepend(row);
  while (el.children.length > 200) el.lastChild.remove();
}

// ------------------------------------------------------------------ trip
// A trip = one stretch of driving with this phone watching. It ends by itself when no data came
// for TRIP_BREAK_MS (car switched off) or when a different car (or the bench simulator) shows up.
const TRIP_BREAK_MS = 30 * 60 * 1000;
const NEW_TRIP = () => ({ start: null, last: null, car: null, distKm: 0, movingS: 0, idleS: 0, maxSpeed: null, maxRpm: null, fuelStart: null, fuelNow: null });
let trip = Object.assign(NEW_TRIP(), JSON.parse(localStorage.getItem("obdlive.trip") || "null") || {});
if (trip.last == null) trip = NEW_TRIP();  // trips saved by older versions never ended: start clean
let tripSavedAt = 0;

function saveTrip() { localStorage.setItem("obdlive.trip", JSON.stringify(trip)); tripSavedAt = Date.now(); }

function newTrip(why) {
  trip = NEW_TRIP(); S.lastUp = null;
  saveTrip();
  log(`new trip started (${why})`);
}

// Car identity: the VIN if the car reports it, else the list of values it supports.
function tripCarCheck(info) {
  const key = info.vin || (info.pids || []).map(p => p.key).join(",");
  if (!key) return;
  if (trip.car && trip.car !== key && trip.start != null) newTrip("different car");
  trip.car = key;
}

function updateTrip(d) {
  const now = Date.now();
  if (trip.last != null && now - trip.last > TRIP_BREAK_MS) newTrip("car was off for a while");
  if (d.link && d.link !== "POLLING") return;  // no ECU: nothing to count
  if (trip.start == null) trip.start = now;
  trip.last = now;
  const up = isNum(d.up) ? d.up : null;
  const dt = up != null && S.lastUp != null ? up - S.lastUp : 0;
  if (up != null && (S.lastUp == null || up > S.lastUp)) S.lastUp = up;
  if (dt > 0 && dt <= MAX_TRIP_GAP_S && isNum(d.speed)) {
    trip.distKm += d.speed * dt / 3600;
    if (d.speed > 2) trip.movingS += dt;
    else if (isNum(d.rpm) && d.rpm > 300) trip.idleS += dt;
  }
  if (isNum(d.speed)) trip.maxSpeed = Math.max(trip.maxSpeed ?? 0, d.speed);
  if (isNum(d.rpm)) trip.maxRpm = Math.max(trip.maxRpm ?? 0, d.rpm);
  if (isNum(d.fuel)) {
    if (trip.fuelStart == null) trip.fuelStart = d.fuel;
    else if (trip.fuelNow != null && d.fuel - trip.fuelNow > 5) {  // tank was refilled: keep counting usage
      trip.fuelStart += d.fuel - trip.fuelNow;
      log(`refuel detected (+${(d.fuel - trip.fuelNow).toFixed(0)} %)`);
    }
    trip.fuelNow = d.fuel;
  }
  if (now - tripSavedAt > 5000) saveTrip();
}

const hms = s => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(x).padStart(2, "0")}` : `${m}:${String(x).padStart(2, "0")}`; };

function renderTrip() {
  $("tripDist").textContent = trip.distKm.toFixed(2);
  const avg = trip.movingS > 0 ? trip.distKm / (trip.movingS / 3600) : null;
  const fuelUsed = trip.fuelStart != null && trip.fuelNow != null ? Math.max(0, trip.fuelStart - trip.fuelNow) : null;
  const items = [
    ["Trip time", trip.start == null ? "—" : hms((trip.last - trip.start) / 1000), ""],
    ["Moving", hms(trip.movingS), ""],
    ["Idling", hms(trip.idleS), ""],
    ["Average speed", avg == null ? "—" : avg.toFixed(0), "km/h"],
    ["Top speed", trip.maxSpeed == null ? "—" : trip.maxSpeed.toFixed(0), "km/h"],
    ["Max engine speed", trip.maxRpm == null ? "—" : trip.maxRpm.toFixed(0), "rpm"],
    ["Fuel used", fuelUsed == null ? "—" : fuelUsed.toFixed(1), "% tank"],
  ];
  $("tripTiles").innerHTML = items.map(([k, v, u]) =>
    `<div class="tile"><div class="k">${k}</div><div class="v">${v}${u ? `<small>${u}</small>` : ""}</div></div>`).join("");
}

$("tripReset").addEventListener("click", () => {
  if (!confirm("Start a new trip? The current trip's numbers will be cleared.")) return;
  const car = trip.car;
  newTrip("started by hand"); trip.car = car; renderTrip();
});

// ------------------------------------------------------------------ gauges
const GAUGES = { rpm: { el: "gRpm", max: 7000, red: 6000 }, speed: { el: "gSpeed", max: 200 } };
function arc(f0, f1, r) {  // 180° arc, centre (100,100); f = 0..1 from left to right
  const pt = f => [100 - r * Math.cos(Math.PI * f), 100 - r * Math.sin(Math.PI * f)];
  const [x0, y0] = pt(f0), [x1, y1] = pt(f1);
  return `M${x0.toFixed(2)},${y0.toFixed(2)} A${r},${r} 0 0 1 ${x1.toFixed(2)},${y1.toFixed(2)}`;
}
function drawGauge(key, v) {
  const g = GAUGES[key];
  const f = isNum(v) ? Math.max(0, Math.min(1, v / g.max)) : 0;
  let s = `<path d="${arc(0, 1, 82)}" stroke="var(--track)" stroke-width="13" fill="none" stroke-linecap="round"/>`;
  if (g.red) s += `<path d="${arc(g.red / g.max, 1, 82)}" stroke="var(--critical)" stroke-opacity=".4" stroke-width="13" fill="none"/>`;
  if (isNum(v) && f > 0.003) s += `<path d="${arc(0, f, 82)}" stroke="var(--series-1)" stroke-width="13" fill="none" stroke-linecap="round"/>`;
  s += `<text class="axis" x="18" y="121" text-anchor="middle">0</text><text class="axis" x="182" y="121" text-anchor="middle">${g.max}</text>`;
  $(g.el).innerHTML = s;
}

// ------------------------------------------------------------------ tiles (built from info)
function fmt(key, unit, v) {
  if (!isNum(v)) return "—";
  if (key === "maf" || key === "volts") return v.toFixed(2);
  if (key === "stft" || key === "ltft") return (v > 0 ? "+" : "") + v.toFixed(1);
  if (unit === "%") return v.toFixed(0);
  return Math.round(v).toString();
}
function buildTiles() {
  const pids = S.info ? S.info.pids.filter(p => p.key !== "rpm" && p.key !== "speed") : [];
  $("tiles").innerHTML = pids.map(p => `<div class="tile missing" id="t_${p.key}"><div class="k">${LABELS[p.key] || p.key}</div>
    <div class="v"><span>—</span><small>${unitText(p.unit)}</small></div><div class="why"></div></div>`).join("");
  buildCharts();
}
function renderLive() {
  const d = S.data, ok = dataFresh();
  const err = (d && d.err) || {};
  const reason = k => !d ? "waiting for data" : !ok ? "data delayed" : err[k] || (k in d ? "no reading" : "not supported");
  for (const k of ["rpm", "speed"]) {
    const v = d && ok && isNum(d[k]) ? d[k] : null;
    drawGauge(k, v);
    const K = k === "rpm" ? "Rpm" : "Speed";
    $("v" + K).textContent = v == null ? "—" : Math.round(v);
    $("w" + K).textContent = v == null ? `⚠ ${reason(k)}` : "";
  }
  for (const p of (S.info ? S.info.pids : [])) {
    const t = $("t_" + p.key); if (!t) continue;
    const v = d && ok && isNum(d[p.key]) ? d[p.key] : null;
    t.classList.toggle("missing", v == null);
    t.querySelector(".v span").textContent = fmt(p.key, p.unit, v);
    t.querySelector(".why").textContent = v == null ? `⚠ ${reason(p.key)}` : "";
  }
  $("liveFoot").textContent = S.info ? `ECU ${S.info.ecu} · ${S.info.pids.length} values supported by this car` : "";
  if ($("trendsBox").open) charts.forEach(drawChart);
}

// ------------------------------------------------------------------ alerts
// Car alerts come from the device (diag.alerts); the app adds only connection-level ones.
// Status colour always comes with an icon and a word (never colour alone).
const LEVEL = { 1: ["advisory", "ℹ️", "Advisory"], 2: ["serious", "⚠️", "Warning"], 3: ["critical", "⛔", "Critical"] };
const n1 = v => (+v).toFixed(1), n0 = v => Math.round(+v);

function deviceAlertText(a) {
  const v = a.v, x = a.x;
  switch (a.id) {
    case "cool_hot":
      return a.sev >= 3 ? ["Engine overheating", `Coolant ${n0(v)} °C. Stop somewhere safe and switch the engine off. Don't open the radiator cap while hot.`]
        : a.sev === 2 ? ["Coolant too hot", `${n0(v)} °C (normal is about 90 °C). Check the coolant level when cold and whether the radiator fan runs.`]
        : ["Engine running warm", `${n0(v)} °C, above the usual ~90 °C. Keep an eye on it.`];
    case "cool_thermo":
      return ["Engine not reaching normal temperature", `${n0(v)} °C after warming up. Usually a thermostat stuck open: more fuel use, weaker heater.`];
    case "chg_low":
      return a.sev >= 3 ? ["Battery not being charged", `${n1(v)} V with the engine running (normal 13.5–14.7 V). The car runs on the battery alone and may stall. Have the alternator checked now.`]
        : ["Charging voltage low", `${n1(v)} V with the engine running (normal 13.5–14.7 V). Alternator or its belt may be weak.`];
    case "chg_high":
      return ["Charging voltage too high", `${n1(v)} V. A faulty voltage regulator can damage the battery and electronics.`];
    case "bat_low":
      return ["Battery low", `${n1(v)} V with the engine off. It may not start next time.`];
    case "trim_lean":
      return ["Engine running lean", `The engine computer is adding ${n0(v)} % extra fuel to compensate. ` +
        (x === "idle" ? "Worse at idle: typical of an air (vacuum) leak." : x === "load" ? "Worse under load: typical of weak fuel delivery or a dirty air-flow sensor." : "Air leak, fuel delivery or air-flow sensor.")];
    case "trim_rich":
      return ["Engine running rich", `The engine computer is removing ${n0(Math.abs(v))} % fuel. Possible leaking injector, high fuel pressure or a faulty sensor.`];
    case "idle_rough":
      return [a.sev >= 2 ? "Rough idle" : "Slightly uneven idle", `Engine speed varies by about ±${n0(v)} rpm at idle. Typical of a misfire: spark plug, ignition coil or injector.`];
    case "stuck":
      return [`${(x || "sensor").toUpperCase()} sensor reading frozen`, "It has shown exactly the same value for a minute while the engine speed changed: sensor or wiring fault."];
    case "dtc_stored":
      return ["Check-engine codes stored", `${n0(v)} code(s). See the Codes tab for what they mean.`];
    case "dtc_pending":
      return ["Possible fault being confirmed", `${n0(v)} pending code(s): the engine computer saw a problem once and is watching it. See the Codes tab.`];
    case "anom":
      return ["Unusual for this car", `${FEAT_LABEL[x] || x} is ${v > 0 ? "higher" : "lower"} than this car normally shows (${n1(Math.abs(v))}× its usual spread). Not a fault yet: an early warning.`];
    case "trend": {
      const f = TREND_UNIT[x] || { u: "", d: 2 };
      const eta = a.eta >= 0 ? (a.eta === 0 ? " It has reached the warning limit." : ` At this rate it reaches the warning limit in about ${a.eta} drive${a.eta === 1 ? "" : "s"}.`) : "";
      return [`Slowly getting worse: ${(FEAT_LABEL[x] || x).toLowerCase()}`,
        `Changing by about ${v > 0 ? "+" : "−"}${Math.abs(v).toFixed(f.d)}${f.u} per drive over the recent drives.${eta}`];
    }
  }
  return [a.id, ""];
}
const TREND_UNIT = { volts: { u: " V", d: 2 }, coolant: { u: " °C", d: 1 }, idle_rpm: { u: " rpm", d: 0 },
  idle_rough: { u: " rpm", d: 1 }, idle_trim: { u: " %", d: 1 }, cruise_trim: { u: " %", d: 1 } };
const ISSUE_LABEL = { cool_hot: "Engine hot", cool_thermo: "Engine not warming up", chg_low: "Low charging voltage",
  chg_high: "High charging voltage", bat_low: "Battery low", trim_lean: "Running lean", trim_rich: "Running rich",
  idle_rough: "Rough idle", stuck: "Frozen sensor", dtc_stored: "Check-engine codes", dtc_pending: "Pending codes",
  anom: "Unusual for this car", trend: "Slow trend" };
// Full text of a device alert, including "keeps coming back" when the device says so.
function alertText(a) {
  const [title, text] = deviceAlertText(a);
  if (!a.rec || a.rec < 2) return [title, text];
  return [title, `${text} Came up in ${a.rec} of the last 5 drives${a.rec >= 3 && a.id !== "trend" ? ", so it is reported one level higher" : ""}.`];
}

let lastAlertsKey = "";
function computeAlerts() {
  const A = [], add = (cls, ico, tag, title, text) => A.push({ cls, ico, tag, title, text });
  const conn = (cls, title, text) => A.push({ conn: true, cls, ico: cls === "critical" ? "⛔" : cls === "advisory" ? "ℹ️" : "⚠️", tag: cls === "critical" ? "Critical" : cls === "advisory" ? "Info" : "Connection", title, text });
  const age = S.dataAt ? (Date.now() - S.dataAt) / 1000 : null;
  const d = S.data;
  if (dataFresh()) {
    if (d.link !== "POLLING") conn("critical", "No data from the car", "The device is on but the car's computer isn't answering. Is the ignition on?");
  } else if (MODE === "local" && !S.netUp) {
    conn("warning", "Not connected to the device", "Is the phone still on the device's Wi-Fi?");
  } else if (!ble.up && !S.netUp) {
    if (settings.deviceId || ble.device) conn("warning", "Not connected", ble.device ? "Bluetooth out of range and no internet connection." : "Waiting for an internet connection…");
  } else if (!ble.up && S.cloudStatus && S.cloudStatus.online === false) {
    if (S.cloudStatus.sleep) conn("advisory", "Car off", `The device is asleep to save the car's battery${isNum(S.cloudStatus.vbat) ? ` (${S.cloudStatus.vbat.toFixed(1)} V)` : ""}. It wakes up by itself when the engine starts.`);
    else conn("critical", "Device offline", "The OBD device lost power or its internet connection.");
  } else if (age == null) {
    conn("warning", "Waiting for data", "Connected. No data from the device yet.");
  } else {
    conn("warning", "Data delayed", `Last update ${Math.round(age)} s ago.`);
  }
  if (!dataFresh()) return A;
  const al = (d.diag && d.diag.alerts) || [];
  for (const a of [...al].sort((p, q) => q.sev - p.sev)) {
    const [cls, ico, tag] = LEVEL[a.sev] || LEVEL[1];
    const [title, text] = alertText(a);
    add(cls, ico, tag, title, text);
  }
  if (isNum(d.fuel) && d.fuel < 10) add("advisory", "⛽", "Info", "Fuel low", `${Math.round(d.fuel)} % left.`);
  return A;
}
function renderAlerts() {
  const A = computeAlerts(), key = JSON.stringify(A);
  if (key === lastAlertsKey) return;
  lastAlertsKey = key;
  const html = L => L.map(a => `<div class="alert ${a.cls}" role="${a.cls === "critical" ? "alert" : "status"}">
    <span class="ico" aria-hidden="true">${a.ico}</span>
    <div><b>${esc(a.title)} <em>${a.tag}</em></b><span>${esc(a.text)}</span></div></div>`).join("");
  $("connAlerts").innerHTML = html(A.filter(a => a.conn));   // above the score: is the data current at all?
  $("alerts").innerHTML = html(A.filter(a => !a.conn));      // car alerts: below the score
}

// ------------------------------------------------------------------ health (from the device)
const scoreState = s => s >= 80 ? ["good", "✓", "Good"] : s >= 50 ? ["warning", "⚠", "Needs attention"] : ["critical", "⛔", "Have it checked"];
function renderHealth() {
  const g = dataFresh() ? S.data.diag : undefined;
  const subs = $("hSubs");
  if (!g) {
    $("hScore").textContent = "—";
    $("hState").className = "score-state";
    $("hState").textContent = !S.data ? "Waiting for the car…" : !dataFresh() ? "No current data" :
      g === null ? "Car not answering (ignition off?)" : "This device firmware doesn't report health";
    subs.innerHTML = Object.keys(SUB_LABEL).map(k => `<div class="sub"><span>${SUB_LABEL[k]}</span><div class="bar"><i></i></div><span class="sv">—</span></div>`).join("");
  } else {
    const [cls, ico, word] = scoreState(g.health);
    $("hScore").textContent = g.health;
    $("hState").className = "score-state " + cls;
    $("hState").textContent = `${ico} ${word}`;
    subs.innerHTML = Object.keys(SUB_LABEL).map(k => {
      const v = g.sub ? g.sub[k] : null;
      if (v == null) return `<div class="sub"><span>${SUB_LABEL[k]}</span><span class="pill">Not tested · car doesn't report it</span></div>`;
      const [c, i, w] = scoreState(v);
      return `<div class="sub"><span>${SUB_LABEL[k]}</span><div class="bar ${c}"><i style="width:${v}%"></i></div><span class="sv">${v} · ${i} ${w}</span></div>`;
    }).join("");
  }
  // learning
  const learn = g ? g.learn : null;
  $("lBar").querySelector("i").style.width = (learn || 0) + "%";
  $("lBar").setAttribute("aria-valuenow", learn || 0);
  let t;
  if (learn == null) t = "Starts when the car is connected.";
  else if (learn < 100) t = `${learn} % confident about what's normal for this car. Drive normally: idling, town and steady cruising all count; full confidence needs a few drives. Until then early warnings need stronger evidence.`;
  else t = "Learned. The device now compares every drive with this car's own normal.";
  if (g && isNum(g.drives)) t += ` ${g.drives} drive${g.drives === 1 ? "" : "s"} remembered for trends.`;
  if (g && g.lim) t += ` Using this car's own advisory limits: rough idle above ${g.lim.rough} rpm, fuel trim beyond ±${g.lim.trim} %.`;
  if (g && g.anom) {
    const z = Math.abs(g.anom.z);
    const need = g.anom.need || 4;
    t += ` Most unusual right now: ${FEAT_LABEL[g.anom.f] || g.anom.f} (${z.toFixed(1)}× usual spread; warning at ${need.toFixed(1)}×${z < 2 ? ", within normal" : z < need ? ", slightly off" : ""}).`;
  }
  $("lText").textContent = t;
}

// ------------------------------------------------------------------ codes
let codeLog = JSON.parse(localStorage.getItem("obdlive.codes") || "{}");  // car -> code -> first seen
function noteCodes(dtc) {
  const car = (S.info && S.info.vin) || settings.deviceId || "car";
  const book = codeLog[car] ||= {};
  let changed = false;
  for (const c of [...(dtc.stored || []), ...(dtc.pending || [])]) if (!book[c]) { book[c] = Date.now(); changed = true; log(`new trouble code ${c}`); }
  if (changed) localStorage.setItem("obdlive.codes", JSON.stringify(codeLog));
  return book;
}
function codeRows(list, book, kind) {
  if (!list) return `<p class="hint">Not read yet…</p>`;
  if (!list.length) return `<p class="none">✓ None</p>`;
  return list.map(c => {
    const first = Math.min(book[c] || Infinity, histFirstSeen(c));
    const i = dtcInfo(c), seen = isFinite(first) ? new Date(first).toLocaleString([], { dateStyle: "short", timeStyle: "short" }) : "";
    return `<div class="code ${kind}"><div class="code-h"><b>${c}</b><span class="tag">${esc(i.group)}${i.generic ? "" : " · make-specific"}</span></div>
      <div class="code-t">${esc(i.title)}</div>${i.advice ? `<div class="code-a">${esc(i.advice)}</div>` : ""}
      ${seen ? `<div class="code-s">first seen ${seen}</div>` : ""}</div>`;
  }).join("");
}
function renderCodes() {
  const dtc = S.lastDtc, book = dtc ? noteCodes(dtc) : {};
  const m = $("milCard");
  if (!dtc) m.innerHTML = `<div class="label">Check-engine light</div><p class="hint">${S.data ? "Not read yet (car not answering?)" : "Waiting for the car…"}</p>`;
  else if (dtc.mil == null) m.innerHTML = `<div class="label">Check-engine light</div><p class="hint">Unknown (the car doesn't report it)</p>`;
  else m.innerHTML = `<div class="label">Check-engine light</div><div class="milrow ${dtc.mil ? "on" : "off"}">
      <span class="ico" aria-hidden="true">${dtc.mil ? "⛔" : "✓"}</span><b>${dtc.mil ? "ON" : "Off"}</b>
      <span>${dtc.mil ? `the engine computer reports ${dtc.n} confirmed code(s)` : dtc.n ? `${dtc.n} code(s) stored without the light` : "no confirmed faults"}</span></div>`;
  $("storedList").innerHTML = codeRows(dtc && dtc.stored, book, "stored");
  $("pendingList").innerHTML = codeRows(dtc && dtc.pending, book, "pending");
  $("storedWhen").textContent = S.lastDtcAt ? (fresh(S.lastDtcAt) ? "live" : `as of ${new Date(S.lastDtcAt).toLocaleTimeString()}`) : "";
  const rows = [["VIN", S.info && S.info.vin ? S.info.vin : "not reported"], ["ECU", S.info ? S.info.ecu : "—"]];
  $("vehicle").innerHTML = rows.map(() => "<dt></dt><dd></dd>").join("");
  $("vehicle").querySelectorAll("dt").forEach((e, i) => (e.textContent = rows[i][0]));
  $("vehicle").querySelectorAll("dd").forEach((e, i) => (e.textContent = rows[i][1]));
  renderCarRecord(book);
}

// The car's own record (PIDs A6, 31/4E/30, 21/4D, mode 0A, mode 02). Unsupported items are absent.
function renderCarRecord(book) {
  const c = S.car;
  $("carCard").hidden = !c;
  if (!c) return;
  const dur = m => (m >= 120 ? `${Math.floor(m / 60)} h ${Math.round(m % 60)} min` : `${Math.round(m)} min`);
  const has = k => k in c, val = k => (isNum(c[k]) ? c[k] : null);
  const rows = [];
  if (has("odo")) rows.push(["Odometer", val("odo") != null ? `${Math.round(c.odo).toLocaleString()} km` : "no reading"]);
  const since = [];
  if (val("clrkm") != null) since.push(`${c.clrkm.toLocaleString()} km`);
  if (val("clrmin") != null) since.push(dur(c.clrmin));
  if (val("warm") != null) since.push(`${c.warm} warm-up${c.warm === 1 ? "" : "s"}`);
  if (since.length) rows.push(["Since codes were last cleared", since.join(" · ")]);
  const mil = [];
  if (val("milkm") != null) mil.push(`${c.milkm.toLocaleString()} km`);
  if (val("milmin") != null) mil.push(dur(c.milmin));
  if (mil.length) rows.push(["Driven with the check-engine light on", mil.join(" · ")]);
  $("carRec").innerHTML = rows.map(() => "<dt></dt><dd></dd>").join("");
  $("carRec").querySelectorAll("dt").forEach((e, i) => (e.textContent = rows[i][0]));
  $("carRec").querySelectorAll("dd").forEach((e, i) => (e.textContent = rows[i][1]));
  // Recently cleared: the car hasn't had time to re-test itself, so "no codes" means little yet
  const recent = (val("clrkm") != null && c.clrkm < 100) || (val("warm") != null && c.warm < 10);
  $("carNote").innerHTML = recent ? `<div class="carnote">Codes were cleared recently. Until the car has been driven
    more (about 100 km and 10 warm-ups) its self-tests haven't all run again, so "no codes" doesn't yet mean "no faults".</div>` : "";
  $("permList").innerHTML = "perm" in c ? codeRows(c.perm, book, "permanent") : `<p class="hint">Not reported by this car</p>`;
  const ff = c.ff;
  if (!ff) { $("ffBox").innerHTML = `<p class="hint">Not reported by this car</p>`; $("ffWhen").textContent = ""; return; }
  if (!ff.dtc) { $("ffBox").innerHTML = `<p class="none">✓ None stored</p>`; $("ffWhen").textContent = ""; return; }
  $("ffWhen").textContent = `Engine conditions at the moment ${ff.dtc} was set.`;
  const fr = Object.entries(ff.v || {});
  $("ffBox").innerHTML = `<dl class="diag">${fr.map(() => "<dt></dt><dd></dd>").join("")}</dl>`;
  $("ffBox").querySelectorAll("dt").forEach((e, i) => (e.textContent = LABELS[fr[i][0]] || fr[i][0]));
  $("ffBox").querySelectorAll("dd").forEach((e, i) => (e.textContent = `${+(+fr[i][1]).toFixed(2)} ${FF_UNIT[fr[i][0]] || ""}`.trim()));
}
function renderBadge() {
  const dtc = S.lastDtc, n = dtc ? (dtc.stored || []).length + (dtc.pending || []).length : 0;
  $("codeBadge").hidden = !n;
  $("codeBadge").textContent = n;
}

// ------------------------------------------------------------------ header pill
function renderConn() {
  const el = $("conn"), age = S.dataAt ? (Date.now() - S.dataAt) / 1000 : null;
  const via = { ble: "Bluetooth", cloud: "Cloud", local: "Wi-Fi" }[S.dataSrc] || "";
  let cls, txt;
  if (dataFresh()) [cls, txt] = S.data.link !== "POLLING" ? ["bad", "No ECU"] : ["good", `Live · ${via}`];
  else if (!settings.deviceId && !ble.device && MODE !== "local") [cls, txt] = ["bad", "Not set up"];
  else if (!ble.up && !S.netUp) [cls, txt] = S.connecting || ble.connecting ? ["warn", "Connecting…"] : ["bad", "Offline"];
  else if (!ble.up && S.cloudStatus && S.cloudStatus.online === false) [cls, txt] = S.cloudStatus.sleep ? ["warn", "Car off · asleep"] : ["bad", "Device offline"];
  else if (age == null) [cls, txt] = ["warn", "Waiting…"];
  else [cls, txt] = ["warn", "Delayed"];
  el.className = "conn " + cls;
  $("connText").textContent = txt;
}

// ------------------------------------------------------------------ trend charts (one series each, gaps for missing data)
const CHART_DEFS = [
  { key: "rpm", title: "Engine speed", unit: "rpm", floor: 1000 },
  { key: "speed", title: "Speed", unit: "km/h", floor: 50 },
  { key: "coolant", title: "Coolant", unit: "°C", floor: 100 },
  { key: "throttle", title: "Throttle", unit: "%", floor: 100 },
  { key: "volts", title: "Voltage", unit: "V", floor: 15 },
];
let charts = [], winS = 120;
function buildCharts() {
  const supported = new Set(S.info ? S.info.pids.map(p => p.key) : ["rpm", "speed"]);
  charts = CHART_DEFS.filter(c => supported.has(c.key));
  $("charts").innerHTML = charts.map(c => `<div class="chart" id="ch_${c.key}">
    <div class="label">${c.title} (${c.unit})<span class="now"></span></div><svg></svg><div class="tip"></div></div>`).join("");
  for (const c of charts) {
    const box = $("ch_" + c.key);
    c.svg = box.querySelector("svg"); c.tip = box.querySelector(".tip"); c.nowEl = box.querySelector(".now");
    const move = e => { const r = c.svg.getBoundingClientRect(); c.hoverX = e.clientX - r.left; drawChart(c); };
    c.svg.addEventListener("pointermove", move);
    c.svg.addEventListener("pointerdown", move);
    c.svg.addEventListener("pointerleave", () => { c.hoverX = null; drawChart(c); });
  }
}
function niceMax(v, floor) {
  const m = Math.max(v, floor), p = Math.pow(10, Math.floor(Math.log10(m)));
  for (const k of [1, 1.2, 1.6, 2, 2.4, 3, 4, 5, 6, 8, 10]) if (k * p >= m) return k * p;  // all divide by 4 cleanly
  return 10 * p;
}
function drawChart(c) {
  const W = Math.max(200, c.svg.clientWidth), H = 150, PL = 40, PR = 6, PT = 8, PB = 20;
  const pts = hist[c.key] || [], now = Date.now(), t0 = now - winS * 1000;
  const vis = pts.filter(p => p.t >= t0), vals = vis.filter(p => p.v != null).map(p => p.v);
  const ymax = niceMax(vals.length ? Math.max(...vals) * 1.08 : 0, c.floor);
  const x = t => PL + (t - t0) / (winS * 1000) * (W - PL - PR);
  const y = v => PT + (1 - v / ymax) * (H - PT - PB);
  let s = "";
  for (let i = 0; i <= 4; i++) {
    const v = ymax * i / 4, yy = y(v).toFixed(1);
    s += `<line class="gridline" x1="${PL}" x2="${W - PR}" y1="${yy}" y2="${yy}"/>`;
    s += `<text class="axis" x="${PL - 6}" y="${+yy + 4}" text-anchor="end">${+v.toFixed(v < 10 ? 1 : 0)}</text>`;
  }
  const marks = winS === 120 ? [[120, "−2 min"], [60, "−1 min"], [0, "now"]] : [[600, "−10 min"], [300, "−5 min"], [0, "now"]];
  for (const [sec, lbl] of marks)
    s += `<text class="axis" x="${x(now - sec * 1000)}" y="${H - 4}" text-anchor="${sec === 0 ? "end" : sec === winS ? "start" : "middle"}">${lbl}</text>`;
  let d = "", pen = false, last = null;
  for (const p of vis) {
    // a missing reading, or a hole longer than 3 s in the stream, breaks the line
    if (p.v == null || (last && p.t - last.t > 3000)) pen = false;
    if (p.v != null) { d += `${pen ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`; pen = true; }
    last = p;
  }
  s += `<path d="${d}" fill="none" stroke="var(--series-1)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
  c.tip.style.display = "none";
  if (c.hoverX != null && vis.length) {
    const th = t0 + (c.hoverX - PL) / (W - PL - PR) * winS * 1000;
    let best = vis[0];
    for (const p of vis) if (Math.abs(p.t - th) < Math.abs(best.t - th)) best = p;
    const bx = x(best.t);
    s += `<line x1="${bx}" x2="${bx}" y1="${PT}" y2="${H - PB}" stroke="var(--text-secondary)" stroke-dasharray="3 3"/>`;
    if (best.v != null) s += `<circle cx="${bx}" cy="${y(best.v)}" r="4.5" fill="var(--series-1)" stroke="var(--surface-1)" stroke-width="2"/>`;
    const ago = Math.round((now - best.t) / 1000);
    c.tip.textContent = best.v != null ? `${+best.v.toFixed(c.unit === "V" ? 2 : 0)} ${c.unit} · ${ago} s ago` : `no reading (${best.why}) · ${ago} s ago`;
    c.tip.style.display = "block";
    c.tip.style.left = Math.max(0, Math.min(bx + 10, W - c.tip.offsetWidth)) + "px";
    c.tip.style.top = "30px";
  }
  c.svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  c.svg.innerHTML = s;
  const latest = pts.length ? pts[pts.length - 1] : null;
  c.nowEl.textContent = latest && latest.v != null && now - latest.t < STALE_S * 1000 ? `${+latest.v.toFixed(c.unit === "V" ? 2 : 0)} ${c.unit}` : "—";
}
document.querySelectorAll(".seg button[data-win]").forEach(b => b.addEventListener("click", () => {
  winS = +b.dataset.win;
  document.querySelectorAll(".seg button[data-win]").forEach(x => x.setAttribute("aria-checked", String(x === b)));
  charts.forEach(drawChart);
}));
$("trendsBox").addEventListener("toggle", () => { if ($("trendsBox").open) charts.forEach(drawChart); });

// ------------------------------------------------------------------ diagnostics (settings)
function setDl(el, rows) {
  el.innerHTML = rows.map(() => "<dt></dt><dd></dd>").join("");
  el.querySelectorAll("dt").forEach((e, i) => (e.textContent = rows[i][0]));
  el.querySelectorAll("dd").forEach((e, i) => (e.textContent = rows[i][1]));
}
function cloudText(st) {
  if (!st) return "unknown";
  const saved = st.nets ? st.nets.length : st.wifi ? 1 : 0;
  return st.cloud ? `working (via ${st.wifi})` : st.wifiUp ? "internet OK, broker not connected"
    : st.wifi ? `joining ${st.wifi}…` : saved ? "no saved network in range (data kept on the device)" : "off (no network saved)";
}
function renderDiag() {
  const ds = S.devStatus || {}, cs = S.cloudStatus || {}, d = S.data || {};
  const rows = [
    ["Data from", dataFresh() ? { ble: "Bluetooth", cloud: "cloud (MQTT)", local: "device Wi-Fi" }[S.dataSrc] : "—"],
    ...(MODE === "local" ? [["Device Wi-Fi", S.netUp ? "connected" : "disconnected"]]
      : [...(USE_BLE ? [["Bluetooth", !bleAvailable() ? "not available in this browser" : ble.up ? `connected (${ble.device.name})` : ble.device ? `${ble.connecting ? "connecting" : "waiting for"} ${ble.device.name}` : "not paired"]] : []),
         ["Cloud", !settings.deviceId ? "no device ID yet" : S.netUp ? "connected to broker" : S.connecting ? "connecting…" : "disconnected"]]),
    ["Device ID", settings.deviceId || "—"],
    ["Device (cloud)", cs.online == null ? "unknown" : cs.online ? `online · ${cs.ip} · ${cs.rssi} dBm` : "offline"],
    ["Cloud upload", cloudText(S.devStatus)],
    ["Phones nearby", ds.phones == null ? "—" : USE_BLE ? `${ds.phones} (${ds.ble ?? 0} via Bluetooth)` : `${ds.phones} on the device's Wi-Fi`],
    ["Firmware", ds.fw || cs.fw || "—"],
    ["ECU link", d.link || "—"],
    ["Supported", S.info ? S.info.pids.map(p => `${p.key} (${p.pid})`).join(", ") : "—"],
    ["Messages", `${S.msgCount}${ble.dropped ? ` (${ble.dropped} Bluetooth messages incomplete)` : ""}`],
    ["Last data", S.dataAt ? `${((Date.now() - S.dataAt) / 1000).toFixed(1)} s ago` : "—"],
    ["Device uptime", isNum(d.up) ? hms(d.up) : "—"],
    ["Device clock", d.ts ? new Date(d.ts * 1000).toLocaleTimeString() : "not synced"],
  ];
  setDl($("diag"), rows);
  // Bluetooth card
  if (bleAvailable()) {
    setDl($("bleState"), [["State", ble.up ? `connected to ${ble.device.name}` : ble.connecting ? "connecting…" : ble.device ? `${ble.device.name}: out of range, retrying` : "no device paired"]]);
    $("bleConnect2").textContent = ble.device ? "Pair a different device" : "Connect via Bluetooth";
    $("bleForget").hidden = !ble.device;
  }
  // nearby settings card
  const near = MODE === "local" || ble.up;
  $("nearCard").hidden = !near;
  $("pinField").hidden = MODE === "local";
  if (near) {
    setDl($("wifiState"), [["Connected to", ds.wifiUp ? `${ds.wifi} · ${ds.rssi} dBm` : ds.wifi ? `trying ${ds.wifi}` : "none"],
      ["Cloud upload", cloudText(S.devStatus)]]);
    renderSavedNets(ds);
  }
}

// ------------------------------------------------------------------ incoming messages (all transports)
function resetDeviceState() {
  Object.assign(S, { devStatus: null, cloudStatus: null, info: null, data: null, dataAt: 0, dataSrc: "", msgCount: 0,
    lastLink: null, lastUp: null, lastDtc: null, lastDtcAt: 0, car: null, carAt: 0, srcAt: { ble: 0, cloud: 0, local: 0 }, cloudDiag: undefined });
  for (const k in hist) delete hist[k];
  H = null;
  lastAlertsKey = "";
  buildTiles();
  $("raw").textContent = "—";
}

function handle(sub, j, src) {
  S.msgCount++;
  if (sub === "status") {
    if (src === "cloud") {
      if (!S.cloudStatus || S.cloudStatus.online !== j.online) {
        log(j.online ? `device online in the cloud (${j.rssi} dBm${j.wake === "engine" ? ", woke up: engine started" : ""})`
          : j.sleep ? `car off: device asleep${isNum(j.vbat) ? ` (battery ${j.vbat.toFixed(1)} V)` : ""}, wakes when the engine starts` : "device went offline (cloud)");
        if (j.online) setTimeout(() => histRequestCloud(true), 500);   // fetch what happened while it was offline
      }
      S.cloudStatus = j;
    } else S.devStatus = j;
  } else if (sub === "info") {
    const changed = JSON.stringify(j) !== JSON.stringify(S.info);
    S.info = j;
    tripCarCheck(j);
    if (changed) { buildTiles(); log(`car supports: ${j.pids.map(p => p.key).join(", ")}${j.vin ? ` · VIN ${j.vin}` : ""}`); }
  } else if (sub === "hist") {
    histMerge(j);
  } else if (sub === "car") {
    S.car = j; S.carAt = Date.now();
    if (!document.hidden && currentView === "codes") renderCodes();
  } else if (sub === "data") {
    const now = Date.now();
    S.srcAt[src] = now;
    if (src !== "ble" && fresh(S.srcAt.ble)) return;   // Bluetooth is fresher and faster: use it
    if (src === "cloud" && fresh(S.srcAt.local)) return;
    // cloud messages leave out health/alerts while they haven't changed: keep the last ones
    if (src === "cloud") { if ("diag" in j) S.cloudDiag = j.diag; else if (S.cloudDiag !== undefined) j.diag = S.cloudDiag; }
    if (S.dataSrc !== src) log(`data via ${{ ble: "Bluetooth", cloud: "cloud", local: "device Wi-Fi" }[src]}`);
    S.data = j; S.dataAt = now; S.dataSrc = src;
    if (j.dtc) { S.lastDtc = j.dtc; S.lastDtcAt = now; }
    if (j.link !== S.lastLink) { log(`ECU link: ${j.link}`); S.lastLink = j.link; }
    const err = j.err || {};
    for (const k of CHART_DEFS.map(c => c.key)) {
      if (!(k in j)) continue;
      (hist[k] ||= []).push({ t: now, v: isNum(j[k]) ? j[k] : null, why: err[k] || "no reading" });
      const cut = now - HIST_S * 1000;
      while (hist[k].length && hist[k][0].t < cut) hist[k].shift();
    }
    updateTrip(j);
    if (!document.hidden) {   // display only: no rendering work while the app is in the background
      if (currentView === "settings") $("raw").textContent = JSON.stringify(j, null, 1);
      renderView();
    }
  }
}

// ------------------------------------------------------------------ cloud (MQTT)
function onMqttMessage(topic, buf) {
  const prefix = `obdiot/${settings.deviceId}/`;
  if (!topic.startsWith(prefix)) return;
  const sub = topic.slice(prefix.length), txt = buf.toString();
  if (!txt || sub === "cmd") return;          // cmd = requests from phones (ours included)                           // empty retained message = cleared
  let j; try { j = JSON.parse(txt); } catch { log(`bad JSON on ${sub}`); return; }
  handle(sub, j, "cloud");
}

let mqttLoading = null;
async function connectCloud() {
  if (S.net) { S.net.end(true); S.net = null; }
  S.netUp = false; S.cloudStatus = null;
  if (!settings.deviceId) return;
  if (!window.mqtt) {
    mqttLoading ||= loadScript("vendor/mqtt-5.17.0.min.js").catch(() => { log("MQTT library failed to load"); mqttLoading = null; });
    await mqttLoading;
    if (!window.mqtt) return;
  }
  S.connecting = true;
  const id = settings.deviceId;
  const c = mqtt.connect(settings.broker, {
    clientId: "obdlive-" + Math.random().toString(16).slice(2, 10),
    reconnectPeriod: 3000, connectTimeout: 10000, keepalive: 30, clean: true,
    ...(settings.mqttUser ? { username: settings.mqttUser, password: settings.mqttPass } : {}),
  });
  c.on("connect", () => {
    S.netUp = true; S.connecting = false; c.subscribe(`obdiot/${id}/#`); log("connected to broker");
    setTimeout(() => histRequestCloud(true), 1500);   // after the retained status says whether the device is online
    sendWatch();
  });
  c.on("reconnect", () => { S.connecting = true; });
  c.on("close", () => { if (S.netUp) log("broker connection lost"); S.netUp = false; });
  c.on("offline", () => { S.connecting = false; });
  c.on("error", e => {
    log("broker error: " + e.message);
    if (/auth|Not authorized|Bad User Name/i.test(e.message)) { c.end(true); S.connecting = false; log("check the broker username and password in Settings"); }
  });
  c.on("message", onMqttMessage);
  S.net = c;
}

// The device streams to the cloud every second only while someone is watching (free broker traffic
// is limited); otherwise it sends one update a minute. Tell it we're watching every 20 s.
function sendWatch() {
  if (MODE !== "cloud" || !S.net || !S.netUp || !settings.deviceId || document.hidden) return;
  if (ble.up && fresh(S.srcAt.ble)) return;    // Bluetooth already gives us everything
  S.net.publish(`obdiot/${settings.deviceId}/cmd`, "watch");
}
setInterval(sendWatch, 20000);
document.addEventListener("visibilitychange", sendWatch);

// ------------------------------------------------------------------ local (page served by the device)
function connectLocal() {
  S.connecting = true;
  const ws = new WebSocket(`ws://${location.host}/ws`);
  const client = {
    get connected() { return ws.readyState === WebSocket.OPEN; },
    end() { ws.onclose = null; ws.close(); },
    reconnect() { if (S.net === client) connectLocal(); },
  };
  ws.onopen = () => { S.netUp = true; S.connecting = false; log("connected to device"); };
  ws.onmessage = e => {
    let m; try { m = JSON.parse(e.data); } catch { log("bad JSON from device"); return; }
    if (m && m.t && m.p) handle(m.t, m.p, "local");
  };
  ws.onclose = () => {
    if (S.netUp) log("device connection lost");
    S.netUp = false; S.connecting = false;
    setTimeout(() => { if (S.net === client) connectLocal(); }, 2000);
  };
  S.net = client;
}

// Was this page served by the device itself? Then it answers api/device.
async function detectDevice() {
  if (location.protocol !== "http:") return null;  // hosted (HTTPS) copy
  try {
    const r = await fetch("api/device", { cache: "no-store", signal: AbortSignal.timeout(2500) });
    if (!r.ok) return null;
    const j = await r.json();
    return j && /^[0-9a-f]{12}$/.test(j.id) ? j : null;
  } catch { return null; }
}

function loadScript(src) {
  return new Promise((ok, fail) => {
    const s = document.createElement("script");
    s.src = src; s.onload = ok; s.onerror = () => fail(new Error("could not load " + src));
    document.head.appendChild(s);
  });
}

// ------------------------------------------------------------------ Bluetooth LE
// Device -> app: notifications of [header][text]; header bit 7 = last chunk, bits 0-6 = counter.
const ble = { device: null, rx: null, up: false, connecting: false, parts: [], expect: null, dropped: 0,
              retryT: null, waiters: [] };
const USE_BLE = false;   // must match the firmware's USE_BLE (platformio.ini)
const bleAvailable = () => USE_BLE && !!(navigator.bluetooth && window.isSecureContext) && MODE !== "local";
const utf8 = new TextDecoder();

function bleChunk(dv) {
  const b = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
  if (!b.length) return;
  const last = b[0] & 0x80, seq = b[0] & 0x7f;
  if (ble.expect != null && seq !== ble.expect && ble.parts.length) { ble.parts = []; ble.dropped++; }  // lost a chunk
  ble.expect = (seq + 1) & 0x7f;
  ble.parts.push(b.slice(1));
  if (!last) return;
  const len = ble.parts.reduce((n, p) => n + p.length, 0), all = new Uint8Array(len);
  let o = 0;
  for (const p of ble.parts) { all.set(p, o); o += p.length; }
  ble.parts = [];
  let m; try { m = JSON.parse(utf8.decode(all)); } catch { ble.dropped++; return; }
  if (!m || !m.t) return;
  for (const w of [...ble.waiters]) if (w.match(m)) { ble.waiters.splice(ble.waiters.indexOf(w), 1); w.done(m.p); }
  if (m.t === "device") {
    bleDevice(m.p);
    // our clock for the device's records, then whatever history we don't have yet
    bleSend(`time\n${Math.floor(Date.now() / 1000)}`).then(() => bleSend(`hist\n${histLoad().last}`));
  } else if (["status", "info", "data", "hist", "car"].includes(m.t)) handle(m.t, m.p, "ble");
}

function bleSend(text) {  // command without waiting for an answer
  if (!ble.up || !ble.rx) return Promise.resolve();
  return ble.rx.writeValueWithResponse(new TextEncoder().encode(text)).catch(e => log("Bluetooth write failed: " + e.message));
}

// The device told us its id: use it for the cloud too (watch from anywhere later).
function bleDevice(p) {
  if (!p || !/^[0-9a-f]{12}$/.test(p.id) || p.id === settings.deviceId) return;
  const had = settings.deviceId;
  settings.deviceId = p.id; saveSettings(); fillSettingsForm();
  log(`device ID ${p.id} saved from Bluetooth`);
  if (had) resetDeviceState();
  connectCloud();
}

async function bleChoose() {
  if (!bleAvailable()) { alert("Bluetooth needs Chrome or Edge (Android, Windows, Linux)."); return; }
  let dev;
  try { dev = await navigator.bluetooth.requestDevice({ filters: [{ namePrefix: "OBD-" }], optionalServices: [BLE_UUID.svc] }); }
  catch (e) { if (e.name !== "NotFoundError") log("Bluetooth: " + e.message); return; }  // NotFoundError = chooser cancelled
  bleUse(dev);
}

function bleUse(dev) {
  if (ble.device && ble.device !== dev) { ble.device.ongattserverdisconnected = null; try { ble.device.gatt.disconnect(); } catch {} }
  ble.device = dev; ble.up = false;
  settings.bleName = dev.name || ""; saveSettings();
  dev.ongattserverdisconnected = () => {
    if (ble.up) log("Bluetooth connection lost");
    ble.up = false; ble.rx = null;
    bleRetry();
  };
  bleConnect();
}

async function bleConnect() {
  if (!ble.device || ble.connecting || ble.up) return;
  ble.connecting = true;
  const dev = ble.device;
  try {
    const timeout = new Promise((_, no) => setTimeout(() => no(new Error("not in range")), 12000));
    const server = await Promise.race([dev.gatt.connect(), timeout]);
    const svc = await server.getPrimaryService(BLE_UUID.svc);
    const tx = await svc.getCharacteristic(BLE_UUID.tx);
    ble.rx = await svc.getCharacteristic(BLE_UUID.rx);
    ble.parts = []; ble.expect = null;
    tx.addEventListener("characteristicvaluechanged", e => bleChunk(e.target.value));
    await tx.startNotifications();
    if (dev !== ble.device) return;
    ble.up = true;
    log(`Bluetooth: connected to ${dev.name}`);
  } catch (e) {
    try { dev.gatt.disconnect(); } catch {}
    if (dev === ble.device) bleRetry();
  } finally { ble.connecting = false; }
}

function bleRetry() {
  clearTimeout(ble.retryT);
  if (!ble.device) return;
  ble.retryT = setTimeout(() => (document.visibilityState === "visible" ? bleConnect() : bleRetry()), 4000);
}

function bleForget() {
  clearTimeout(ble.retryT);
  if (ble.device) { ble.device.ongattserverdisconnected = null; try { ble.device.gatt.disconnect(); } catch {} }
  Object.assign(ble, { device: null, rx: null, up: false });
  settings.bleName = ""; saveSettings();
  log("Bluetooth disconnected");
}

// Send a command, wait for the device's answer message.
function bleCommand(text, match, timeoutMs = 20000) {
  return new Promise(async (ok, no) => {
    if (!ble.up || !ble.rx) return no(new Error("Bluetooth not connected"));
    const w = { match, done: ok };
    ble.waiters.push(w);
    setTimeout(() => { const i = ble.waiters.indexOf(w); if (i >= 0) { ble.waiters.splice(i, 1); no(new Error("no answer from the device")); } }, timeoutMs);
    try { await ble.rx.writeValueWithResponse(new TextEncoder().encode(text)); }
    catch (e) { ble.waiters.splice(ble.waiters.indexOf(w), 1); no(e); }
  });
}
const ackFor = c => m => m.t === "ack" && m.p && m.p.c === c;

// Reconnect to a device paired earlier without the chooser (Chrome: getDevices).
async function bleRestore() {
  if (!bleAvailable() || !navigator.bluetooth.getDevices || !settings.bleName) return;
  try {
    const devs = await navigator.bluetooth.getDevices();
    const d = devs.find(x => x.name === settings.bleName) || devs.find(x => (x.name || "").startsWith("OBD-"));
    if (d) { log(`Bluetooth: looking for ${d.name}`); bleUse(d); }
  } catch { /* not supported */ }
}

$("bleConnect1").addEventListener("click", bleChoose);
$("bleConnect2").addEventListener("click", bleChoose);
$("bleForget").addEventListener("click", bleForget);

// ------------------------------------------------------------------ device settings: over Bluetooth or local Wi-Fi
async function api(path, opts) {
  const r = await fetch(path, Object.assign({ cache: "no-store", signal: AbortSignal.timeout(8000) }, opts));
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
function pin() {
  const p = $("pin").value || settings.pin;
  if (!p) throw new Error("enter the device password first");
  return p;
}
async function deviceCmd(cmd, args) {   // -> resolves on success, throws with the device's message
  if (MODE === "local") {
    if (cmd === "wifi") return api("api/wifi", { method: "POST", body: new URLSearchParams({ ssid: args[0], pass: args[1] }) });
    if (cmd === "wifidel" || cmd === "wifitop") return api(`api/wifi/${cmd.slice(4)}`, { method: "POST", body: new URLSearchParams({ ssid: args[0] }) });
    if (cmd === "reset") return api("api/baseline/reset", { method: "POST" });
  }
  const p = pin();
  const a = await bleCommand([cmd, ...args, p].join("\n"), ackFor(cmd));
  if (!a.ok) throw new Error(a.err || "refused");
  if (settings.pin !== p) { settings.pin = p; saveSettings(); }
  return a;
}

// Saved networks, in the order the device prefers them (when several are in range).
let savedKey = "";
function renderSavedNets(ds) {
  const nets = ds.nets || (ds.wifi ? [{ ssid: ds.wifi }] : []);
  const key = JSON.stringify([nets, ds.wifiUp && ds.wifi]);
  if (key === savedKey) return;   // re-rendering every status message would eat button taps
  savedKey = key;
  const box = $("wifiSaved");
  box.innerHTML = nets.length ? "" : `<p class="hint">No networks saved: add the driver's phone hotspot and/or your home Wi-Fi below.</p>`;
  nets.forEach((n, i) => {
    const row = document.createElement("div");
    row.className = "saved";
    row.innerHTML = `<span class="n"></span><span class="s"></span><span class="b"></span>`;
    row.querySelector(".n").textContent = `${i + 1}. ${n.ssid}`;
    row.querySelector(".s").textContent = n.builtin ? "built into the firmware" : ds.wifiUp && ds.wifi === n.ssid ? "● in use" : "";
    if (!n.builtin) {
      const mk = (txt, cmd, label) => {
        const b = document.createElement("button");
        b.className = "btn secondary small"; b.textContent = txt; b.setAttribute("aria-label", `${label} ${n.ssid}`);
        b.addEventListener("click", async () => {
          if (cmd === "wifidel" && !confirm(`Forget "${n.ssid}"? The device stops using it for cloud upload.`)) return;
          $("wifiErr").textContent = "";
          try {
            await deviceCmd(cmd, [n.ssid]);
            const list = (S.devStatus.nets || []).filter(x => x.ssid !== n.ssid);   // show it now; the device confirms in its next status
            S.devStatus.nets = cmd === "wifidel" ? list : [n, ...list];
            renderDiag();
          } catch (e) { $("wifiErr").textContent = e.message; }
        });
        row.querySelector(".b").appendChild(b);
      };
      if (i > 0) mk("Prefer", "wifitop", "Prefer");
      mk("Forget", "wifidel", "Forget");
    }
    box.appendChild(row);
  });
}

$("wifiScan").addEventListener("click", async () => {
  const btn = $("wifiScan"), list = $("wifiList");
  btn.disabled = true; btn.textContent = "Searching…"; list.innerHTML = ""; $("wifiErr").textContent = "";
  try {
    let j = {};
    if (MODE === "local") {
      for (let i = 0; i < 15; i++) {           // the device scans in the background; poll for the result
        j = await api("api/scan");
        if (j.networks) break;
        await new Promise(r => setTimeout(r, 1000));
      }
    } else j = await bleCommand("scan", m => m.t === "scan");
    const nets = (j.networks || []).sort((a, b) => b.rssi - a.rssi)
      .filter((n, i, all) => all.findIndex(m => m.ssid === n.ssid) === i);  // one entry per name
    if (!nets.length) list.textContent = "No networks found.";
    for (const n of nets) {
      const b = document.createElement("button");
      b.innerHTML = "<b></b><span></span>";
      b.querySelector("b").textContent = n.ssid;
      b.querySelector("span").textContent = `${n.rssi > -60 ? "strong" : n.rssi > -75 ? "ok" : "weak"}${n.secure ? " · 🔒" : ""}`;
      b.addEventListener("click", () => { $("wifiSsid").value = n.ssid; $("wifiPass").focus(); });
      list.appendChild(b);
    }
  } catch (e) { $("wifiErr").textContent = "Scan failed: " + e.message; }
  btn.disabled = false; btn.textContent = "Find networks";
});
$("wifiSave").addEventListener("click", async () => {
  const ssid = $("wifiSsid").value.trim(), pass = $("wifiPass").value;
  if (!ssid) { $("wifiErr").textContent = "Enter or pick a network name."; return; }
  if (pass && pass.length < 8) { $("wifiErr").textContent = "Wi-Fi passwords are at least 8 characters."; return; }
  $("wifiErr").textContent = "";
  try {
    await deviceCmd("wifi", [ssid, pass]);
    $("wifiPass").value = "";
    $("wifiSsid").value = "";
    log(`"${ssid}" saved for cloud upload`);
    if (S.devStatus) {
      const list = S.devStatus.nets || [];
      if (!list.some(x => x.ssid === ssid)) S.devStatus.nets = [...list.filter(x => !x.builtin), { ssid }];
      renderDiag();
    }
    alert(`Saved "${ssid}". The device uses it whenever it's in range and no network higher in the list is.` +
      (MODE === "local" ? " Your phone may drop off the device's Wi-Fi for a few seconds when the device joins a network." : ""));
  } catch (e) { $("wifiErr").textContent = "Saving failed: " + e.message; }
});
$("baseReset").addEventListener("click", async () => {
  if (!confirm("Forget everything the device learned about this car? Early warnings pause until it has learned again.")) return;
  $("baseErr").textContent = "";
  try { await deviceCmd("reset", []); log("learned baseline reset"); }
  catch (e) { $("baseErr").textContent = "Failed: " + e.message; }
});

// ------------------------------------------------------------------ history (kept on the device, copied here)
// The device logs events and one summary per drive (firmware history.h). The app keeps a copy per
// device, fetches only records it doesn't have (Bluetooth / device Wi-Fi) and adds live records
// from any link, including the cloud.
const HIST_MAX_EV = 3000, HIST_MAX_DR = 600;
let H = null;          // {id, last, ev:[], dr:[], syncedAt}
let histDays = 7;
function histLoad() {
  const id = settings.deviceId || "unknown";
  if (H && H.id === id) return H;
  H = Object.assign({ last: 0, ev: [], dr: [], syncedAt: 0 }, JSON.parse(localStorage.getItem("obdlive.hist." + id) || "null") || {});
  H.id = id;
  fixTimes(H);
  return H;
}
let histSaveT = null;
function histSave() {
  clearTimeout(histSaveT);
  histSaveT = setTimeout(() => {
    const { last, ev, dr, syncedAt } = H;
    try { localStorage.setItem("obdlive.hist." + H.id, JSON.stringify({ last, ev, dr, syncedAt })); } catch { log("history copy too big for this browser's storage"); }
  }, 1000);
}
// Records written before the device knew the time have ts 0: estimate from a later record of
// the same boot (same uptime clock).
function fixTimes(h) {
  const ref = {};
  for (const r of [...h.ev, ...h.dr]) if (r.ts > 0 && !(r.b in ref)) ref[r.b] = r;
  for (const r of [...h.ev, ...h.dr]) r.t = r.ts > 0 ? r.ts : ref[r.b] ? ref[r.b].ts - (ref[r.b].up - r.up) : 0;
}
function histMerge(p) {
  const h = histLoad();
  if (isNum(p.seq) && p.seq < h.last) { h.ev = []; h.dr = []; h.last = 0; log("device history was reset: starting a new copy"); }
  const add = (arr, recs) => {
    if (!recs || !recs.length) return;
    const have = new Set(arr.map(r => r.s));
    for (const r of recs) if (!have.has(r.s)) arr.push(r);
    arr.sort((a, b) => a.s - b.s);
  };
  add(h.ev, p.ev); add(h.dr, p.dr);
  if (h.ev.length > HIST_MAX_EV) h.ev.splice(0, h.ev.length - HIST_MAX_EV);
  if (h.dr.length > HIST_MAX_DR) h.dr.splice(0, h.dr.length - HIST_MAX_DR);
  if (!p.live && isNum(p.last)) {
    // a page continues from `since`: complete up to `last` only if we already had everything up to `since`
    // (cloud pages can be answers to another phone's request)
    if (!isNum(p.since) || p.since <= h.last) { h.last = Math.max(h.last, p.last); if (!p.more) h.syncedAt = Date.now(); }
  }
  else for (const r of [...(p.ev || []), ...(p.dr || [])].sort((a, b) => a.s - b.s)) if (r.s === h.last + 1) h.last = r.s;  // gap: next sync fills it
  for (const e of p.live ? p.ev || [] : []) logHistEvent(e);
  if (p.live && isNum(p.seq) && p.seq > h.last) histRequestCloud();   // missed something: fetch the gap
  fixTimes(h); histSave();
  if (!document.hidden && currentView === "history") renderHistory();
}
function logHistEvent(e) { const [, txt] = eventText(e); log(txt); }
// Over the cloud: ask the device for records newer than ours (it answers on .../hist in pages).
// Bluetooth does the same when it's connected, so skip the cloud then.
let histCloudAt = 0;
function histRequestCloud(force) {
  if (!S.net || !S.netUp || MODE !== "cloud" || ble.up || !settings.deviceId) return;
  if (!force && Date.now() - histCloudAt < 30000) return;
  histCloudAt = Date.now();
  S.net.publish(`obdiot/${settings.deviceId}/cmd`, `hist\n${histLoad().last}`);
}
async function localHistSync() {
  try {
    await api("api/time", { method: "POST", body: new URLSearchParams({ t: Math.floor(Date.now() / 1000) }) });
    for (let i = 0; i < 50; i++) {
      const p = await api(`api/hist?since=${histLoad().last}`);
      histMerge(p);
      if (!p.more) break;
    }
  } catch (e) { log("history download failed: " + e.message); }
}
function histFirstSeen(code) {
  const e = H && H.ev.find(r => r.e === "code" && r.c === code && r.on && r.t);
  return e ? e.t * 1000 : Infinity;
}

const fmtWhen = t => !t ? "time unknown" : new Date(t * 1000).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const fmtDur = s => s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round(s % 3600 / 60)} min` : `${Math.max(1, Math.round(s / 60))} min`;
const SEV_ICON = ["✓", "ℹ️", "⚠️", "⛔"], SEV_WORD = ["", "Advisory", "Warning", "Critical"];

// [severity 0-3, text] for one event record
function eventText(e) {
  switch (e.e) {
    case "alert": {
      const [title] = deviceAlertText(e);
      return e.sev ? [e.sev, `${title} (${SEV_WORD[e.sev]}${e.rec >= 3 ? ", keeps coming back" : ""})`] : [0, `${ISSUE_LABEL[e.id] || e.id}: cleared`];
    }
    case "code": {
      const i = dtcInfo(e.c);
      if (e.k === "permanent") return e.on ? [1, `${e.c} permanent code: ${i.title}`] : [0, `${e.c} permanent code erased by the car (repair verified)`];
      return e.on ? [e.k === "stored" ? 2 : 1, `${e.c} ${e.k === "stored" ? "stored" : "pending"}: ${i.title}`] : [0, `${e.c} no longer ${e.k === "stored" ? "stored" : "pending"}`];
    }
    case "mil": return e.on ? [2, `Check-engine light ON (${e.n} code${e.n === 1 ? "" : "s"})`] : [0, "Check-engine light off"];
    case "drive": return [-1, `Drive #${e.d} started`];
    case "cleared": return [1, `Trouble codes were cleared (scan tool or battery disconnected)${e.km >= 0 ? `; ${e.km} km since the previous clear` : ""}`];
    case "ecu": return e.on ? [-1, "Car answering again"] : [-1, "Car stopped answering (ignition off?)"];
    case "trend": {
      const [title, text] = deviceAlertText({ id: "trend", sev: e.sev, v: e.d, x: e.f, eta: e.eta });
      return [e.sev || 1, `${title}. ${text}`];
    }
    case "base": return e.what === "reset" ? [-1, "Learned values reset (learning again)"] : [-1, `Learned this car's normal: ${(FEAT_LABEL[e.f] || e.f).toLowerCase()}`];
    case "car": return [-1, e.new ? "New car: learning what's normal starts" : "Car recognised (learned values loaded)"];
  }
  return [-1, e.e];
}

function inPeriod(t) { return histDays === 0 || (t && t * 1000 >= Date.now() - histDays * 86400e3); }

function renderHistory() {
  const h = histLoad();
  const drives = h.dr.filter(d => inPeriod(d.t)), events = h.ev.filter(e => inPeriod(e.t) && e.e !== "drive");  // drives have their own list
  // summary
  const runS = drives.reduce((a, d) => a + (d.run || 0), 0), km = drives.reduce((a, d) => a + (d.km || 0), 0);
  const withH = drives.filter(d => isNum(d.hAvg));
  const wsum = withH.reduce((a, d) => a + (d.dur || 1), 0);
  const avgH = wsum ? Math.round(withH.reduce((a, d) => a + d.hAvg * (d.dur || 1), 0) / wsum) : null;
  const minH = withH.length ? Math.min(...withH.map(d => d.hMin)) : null;
  const al = drives.reduce((a, d) => (d.al || [0, 0, 0]).map((n, i) => a[i] + n), [0, 0, 0]);
  const st = v => v == null ? "" : ` <small>${scoreState(v)[1]} ${["Good", "Attention", "Check"][["good", "warning", "critical"].indexOf(scoreState(v)[0])]}</small>`;
  const tiles = [
    ["Drives", drives.length, ""], ["Distance", km.toFixed(1), "km"], ["Engine running", runS ? fmtDur(runS) : "—", ""],
    ["Average health", avgH ?? "—", st(avgH)], ["Lowest health", minH ?? "—", st(minH)],
    ["Alerts", `${al[2]}<small>⛔</small> ${al[1]}<small>⚠️</small> ${al[0]}<small>ℹ️</small>`, ""],
  ];
  $("histTiles").innerHTML = tiles.map(([k, v, u]) => `<div class="tile"><div class="k">${k}</div><div class="v">${v}${u && !u.startsWith(" ") ? `<small>${u}</small>` : u}</div></div>`).join("");
  const counts = {};
  for (const d of drives) for (const id of d.ids || []) counts[id] = (counts[id] || 0) + 1;
  const codes = [...new Set(drives.flatMap(d => d.codes || []))];
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 5);
  $("histIssues").innerHTML = (top.length ? `<div class="sublabel">Most frequent issues</div>` + top.map(([id, n]) =>
      `<div class="issue"><span>${esc(ISSUE_LABEL[id] || id)}</span><span class="hint">${n} of ${drives.length} drive${drives.length === 1 ? "" : "s"}</span></div>`).join("")
    : drives.length ? `<p class="none">✓ No alerts in this period</p>` : "") +
    (codes.length ? `<div class="sublabel">Trouble codes seen</div><p class="hint">${codes.map(c => `<b>${c}</b> ${esc(dtcInfo(c).title)}`).join("<br>")}</p>` : "");
  drawHistChart(drives);
  // drives (newest first)
  $("driveList").innerHTML = drives.length ? [...drives].reverse().slice(0, 50).map(d => {
    const start = d.t0 > 0 ? d.t0 : d.t ? d.t - (d.dur || 0) : 0;
    const hs = isNum(d.hAvg) ? scoreState(d.hMin) : null;
    const issues = (d.ids || []).map(id => ISSUE_LABEL[id] || id);
    return `<div class="row"><div class="row-h"><b>${fmtWhen(start)}</b><span class="hint">#${d.d}${d.cut ? " · cut short (power lost)" : ""}</span></div>
      <div class="row-m">${fmtDur(d.dur || 0)} · ${(d.km || 0).toFixed(1)} km${isNum(d.hAvg) ? ` · health ${d.hAvg} avg, ${d.hMin} lowest <span class="st ${hs[0]}">${hs[1]} ${hs[2]}</span>` : ""}</div>
      ${issues.length || (d.codes || []).length ? `<div class="row-s">${esc([...issues, ...(d.codes || [])].join(" · "))}</div>` : ""}</div>`;
  }).join("") : `<p class="hint">No drives ${histDays ? `in the last ${histDays} days` : "yet"}.</p>`;
  // events (newest first)
  $("eventList").innerHTML = events.length ? [...events].reverse().slice(0, 150).map(e => {
    const [sev, txt] = eventText(e);
    const ico = sev < 0 ? "•" : SEV_ICON[sev];
    return `<div class="row ev ${sev > 0 ? "sev" + sev : ""}"><span class="ico" aria-hidden="true">${ico}</span><div><div>${esc(txt)}</div>
      <div class="hint">${fmtWhen(e.t)}</div></div></div>`;
  }).join("") : `<p class="hint">No events ${histDays ? `in the last ${histDays} days` : "yet"}.</p>`;
  const linkNow = ble.up ? "over Bluetooth" : MODE === "local" && S.netUp ? "over the device's Wi-Fi" : MODE === "cloud" && S.netUp ? "through the cloud" : "";
  $("histFoot").textContent = `${h.ev.length} events and ${h.dr.length} drives copied from the device` +
    (h.syncedAt ? `, last full download ${new Date(h.syncedAt).toLocaleString()}` : "") + ". " +
    (linkNow ? `Connected ${linkNow}: new records arrive as they happen.` :
     "Not connected: what happens meanwhile stays on the device and is downloaded when the app connects again (cloud or the device's Wi-Fi).");
}

let histPts = [], histHover = null;
function drawHistChart(drives) {
  const svg = $("histChart"), tip = $("histTip");
  const W = Math.max(200, svg.clientWidth), Hh = 170, PL = 34, PR = 10, PT = 10, PB = 22;
  const pts = drives.filter(d => isNum(d.hAvg));
  const x = i => pts.length < 2 ? (PL + W - PR) / 2 : PL + i / (pts.length - 1) * (W - PL - PR);
  const y = v => PT + (1 - v / 100) * (Hh - PT - PB);
  let s = "";
  for (const v of [0, 25, 50, 75, 100])
    s += `<line class="gridline" x1="${PL}" x2="${W - PR}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${PL - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`;
  if (!pts.length) s += `<text class="axis" x="${(PL + W) / 2}" y="${Hh / 2}" text-anchor="middle">no drives with health data in this period</text>`;
  else {
    const day = d => { const t = d.t0 > 0 ? d.t0 : d.t; return t ? new Date(t * 1000).toLocaleDateString([], { day: "numeric", month: "short" }) : `#${d.d}`; };
    s += `<text class="axis" x="${PL}" y="${Hh - 5}" text-anchor="start">${day(pts[0])}</text>`;
    if (pts.length > 1) s += `<text class="axis" x="${W - PR}" y="${Hh - 5}" text-anchor="end">${day(pts[pts.length - 1])}</text>`;
    s += `<path d="${pts.map((d, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(d.hAvg).toFixed(1)}`).join("")}" fill="none" stroke="var(--series-1)" stroke-width="2" stroke-linejoin="round"/>`;
    pts.forEach((d, i) => { s += `<circle cx="${x(i)}" cy="${y(d.hAvg)}" r="${i === histHover ? 6 : 4}" fill="var(--series-1)" stroke="var(--surface-1)" stroke-width="2"/>`; });
  }
  svg.setAttribute("viewBox", `0 0 ${W} ${Hh}`);
  svg.innerHTML = s;
  histPts = pts.map((d, i) => ({ d, x: x(i) }));
  tip.style.display = "none";
  if (histHover != null && pts[histHover]) {
    const d = pts[histHover], start = d.t0 > 0 ? d.t0 : d.t ? d.t - d.dur : 0;
    tip.textContent = `${fmtWhen(start)} · health ${d.hAvg} avg, ${d.hMin} lowest · ${(d.km || 0).toFixed(1)} km`;
    tip.style.display = "block";
    tip.style.left = Math.max(0, Math.min(x(histHover) - tip.offsetWidth / 2, W - tip.offsetWidth)) + "px";
    tip.style.top = "36px";
  }
}
{
  const pick = e => {
    const r = $("histChart").getBoundingClientRect(), px = e.clientX - r.left;
    let best = null;
    for (let i = 0; i < histPts.length; i++) if (best == null || Math.abs(histPts[i].x - px) < Math.abs(histPts[best].x - px)) best = i;
    histHover = best; renderHistory();
  };
  $("histChart").addEventListener("pointermove", pick);
  $("histChart").addEventListener("pointerdown", pick);
  $("histChart").addEventListener("pointerleave", () => { histHover = null; renderHistory(); });
}
document.querySelectorAll("#histWin button").forEach(b => b.addEventListener("click", () => {
  histDays = +b.dataset.days;
  document.querySelectorAll("#histWin button").forEach(x => x.setAttribute("aria-checked", String(x === b)));
  renderHistory();
}));

// ------------------------------------------------------------------ screen wake lock (dashboard use in the car)
let wakeLock = null;
async function updateWake() {
  if (!("wakeLock" in navigator)) return;
  if (settings.wake && document.visibilityState === "visible") {
    if (!wakeLock) try { wakeLock = await navigator.wakeLock.request("screen"); wakeLock.addEventListener("release", () => (wakeLock = null)); } catch { /* not allowed now */ }
  } else if (wakeLock) { wakeLock.release(); wakeLock = null; }
}
document.addEventListener("visibilitychange", () => {
  updateWake();
  if (document.visibilityState !== "visible") return;
  // phones pause timers in the background: reconnect straight away when the app comes back
  if (S.net && !S.net.connected) S.net.reconnect();
  if (ble.device && !ble.up) bleConnect();
  renderAll();
});

// ------------------------------------------------------------------ navigation + settings form
let currentView = "health";
function renderView() {
  renderConn(); renderAlerts(); renderBadge();
  if (currentView === "health") renderHealth();
  else if (currentView === "live") renderLive();
  else if (currentView === "codes") renderCodes();
  else if (currentView === "history") { renderHistory(); renderTrip(); }
  else if (currentView === "settings") renderDiag();
  const showConnect = MODE !== "local" && !dataFresh() && !ble.device && (bleAvailable() || !settings.deviceId);
  $("connectCard").hidden = !showConnect;
}
const renderAll = renderView;
function show(view) {
  currentView = view;
  document.querySelectorAll(".view").forEach(v => (v.hidden = v.id !== "view-" + view));
  document.querySelectorAll(".tabs button").forEach(b => b.toggleAttribute("aria-current", b.dataset.view === view));
  if (view === "settings" && S.data) $("raw").textContent = JSON.stringify(S.data, null, 1);
  renderView();
  window.scrollTo(0, 0);
}
document.querySelectorAll(".tabs button").forEach(b => b.addEventListener("click", () => show(b.dataset.view)));
$("conn").addEventListener("click", () => show("settings"));

function fillSettingsForm() {
  $("setId").value = settings.deviceId;
  $("setBroker").value = settings.broker;
  $("setUser").value = settings.mqttUser;
  $("setPass").value = settings.mqttPass;
  $("setWake").checked = settings.wake;
}
$("setSave").addEventListener("click", () => {
  const id = $("setId").value.trim().toLowerCase().replace(/[^0-9a-f]/g, "");
  const broker = $("setBroker").value.trim() || DEFAULT_BROKER;
  if (id && !/^[0-9a-f]{12}$/.test(id)) { $("setErr").textContent = "The device ID is 12 characters, 0-9 and a-f."; return; }
  if (!/^wss?:\/\//.test(broker)) { $("setErr").textContent = "The broker URL must start with wss:// (or ws://)."; return; }
  $("setErr").textContent = "";
  const mqttUser = $("setUser").value.trim(), mqttPass = $("setPass").value;
  const changed = id !== settings.deviceId || broker !== settings.broker || mqttUser !== settings.mqttUser || mqttPass !== settings.mqttPass;
  Object.assign(settings, { deviceId: id, broker, mqttUser, mqttPass, wake: $("setWake").checked });
  saveSettings(); updateWake();
  if (changed) { log(id ? `device set to ${id}` : "device ID cleared"); resetDeviceState(); connectCloud(); }
  fillSettingsForm();
  show("health");
});

// ------------------------------------------------------------------ start
async function start() {
  buildTiles();
  drawGauge("rpm", null); drawGauge("speed", null);
  const dev = await detectDevice();
  if (dev) {
    MODE = "local";
    settings.deviceId = dev.id; saveSettings();
    $("deviceCard").hidden = true;
    log(`opened from the device ${dev.ap} (no internet needed)`);
    connectLocal();
    localHistSync();
  } else {
    $("bleCard").hidden = !bleAvailable();
    if (!bleAvailable()) {
      $("bleConnect1").hidden = true;
      $("connectHint").textContent = USE_BLE ? "This browser has no Bluetooth (use Chrome or Edge on Android, Windows or Linux). " +
        "To watch over the internet instead, enter the device ID in Settings." :
        "Over the internet: enter the device ID and broker login in Settings. Near the car without internet: join the " +
        "device's Wi-Fi (OBD-…) and open http://192.168.4.1.";
    }
    connectCloud();
    bleRestore();
  }
  fillSettingsForm();
  show("health");
  updateWake();
}
start();

setInterval(() => { if (!document.hidden) renderView(); }, 1000);

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(e => log("offline cache unavailable: " + e.message));
