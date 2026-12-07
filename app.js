/*
 * OBD Live - phone app for the OBD-II IoT device.
 *
 * Two ways to get data, picked automatically:
 *   local  the page was served by the device itself (phone on its Wi-Fi "OBD-XXXXXX",
 *          http://192.168.4.1): live data over the device's WebSocket /ws, no internet needed
 *   cloud  the page is hosted elsewhere (HTTPS): MQTT over WebSocket, topics obdiot/<id>/#
 * Both carry the same status/info/data payloads. The app shows:
 *   Live     gauges + tiles + alerts      Trends  last 2/10 min per value
 *   Trip     distance, times, maxima      Settings device id, broker, diagnostics
 * Payload contract: see src/obd_client/telemetry.h in the firmware.
 */
"use strict";

const DEFAULT_BROKER = "wss://broker.hivemq.com:8884/mqtt";
const STALE_S = 3;            // data older than this is "delayed"
const HIST_S = 600;           // keep 10 min of history for the trend charts
const MAX_TRIP_GAP_S = 5;     // don't integrate distance across gaps longer than this
const $ = id => document.getElementById(id);

const LABELS = {
  rpm: "Engine speed", speed: "Speed", throttle: "Throttle", load: "Engine load", maf: "Air flow (MAF)",
  map: "Manifold pressure", timing: "Timing advance", coolant: "Coolant", iat: "Intake air", oil: "Oil temp",
  volts: "Voltage", fuel: "Fuel level", runtime: "Engine run time", baro: "Barometric", ambient: "Outside air",
};
const unitText = u => (u === "C" ? "°C" : u);
const isNum = v => typeof v === "number" && isFinite(v);

// ------------------------------------------------------------------ settings
const settings = Object.assign({ deviceId: "", broker: DEFAULT_BROKER, wake: true },
  JSON.parse(localStorage.getItem("obdlive.settings") || "{}"));
const urlId = new URLSearchParams(location.search).get("id");
if (urlId && /^[0-9a-f]{12}$/i.test(urlId)) settings.deviceId = urlId.toLowerCase();
const saveSettings = () => localStorage.setItem("obdlive.settings", JSON.stringify(settings));
saveSettings();

// ------------------------------------------------------------------ state
let MODE = "cloud";   // "local" | "cloud", decided at start
const S = {
  client: null, brokerUp: false, connecting: false,
  status: null,       // last /status payload
  info: null,         // last /info payload {ecu, pids:[{key,pid,unit}]}
  data: null,         // last /data payload
  dataAt: 0,          // Date.now() when it arrived
  msgCount: 0,
  lastLink: null,
  lastUp: null,       // device uptime of the previous data message (for trip integration)
};
const hist = {};      // key -> [{t, v, why}]

function log(msg) {
  const el = $("log"), row = document.createElement("div");
  row.innerHTML = `${new Date().toLocaleTimeString()} <b></b>`;
  row.querySelector("b").textContent = msg;
  el.prepend(row);
  while (el.children.length > 200) el.lastChild.remove();
}

// ------------------------------------------------------------------ trip
const NEW_TRIP = () => ({ start: Date.now(), distKm: 0, movingS: 0, idleS: 0, maxSpeed: null, maxRpm: null, fuelStart: null, fuelNow: null });
let trip = Object.assign(NEW_TRIP(), JSON.parse(localStorage.getItem("obdlive.trip") || "null") || {});
let tripSavedAt = 0;

function updateTrip(d) {
  const up = isNum(d.up) ? d.up : null;
  const dt = up != null && S.lastUp != null ? up - S.lastUp : 0;
  S.lastUp = up;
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
  if (Date.now() - tripSavedAt > 5000) { localStorage.setItem("obdlive.trip", JSON.stringify(trip)); tripSavedAt = Date.now(); }
}

const hms = s => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(x).padStart(2, "0")}` : `${m}:${String(x).padStart(2, "0")}`; };

function renderTrip() {
  $("tripDist").textContent = trip.distKm.toFixed(2);
  const avg = trip.movingS > 0 ? trip.distKm / (trip.movingS / 3600) : null;
  const fuelUsed = trip.fuelStart != null && trip.fuelNow != null ? Math.max(0, trip.fuelStart - trip.fuelNow) : null;
  const items = [
    ["Trip time", hms((Date.now() - trip.start) / 1000), ""],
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
  trip = NEW_TRIP(); S.lastUp = null;
  localStorage.setItem("obdlive.trip", JSON.stringify(trip));
  log("new trip started"); renderTrip();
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

// ------------------------------------------------------------------ tiles (built from /info)
function fmt(key, unit, v) {
  if (!isNum(v)) return "—";
  if (key === "maf" || key === "volts") return v.toFixed(2);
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
  const d = S.data, fresh = d && (Date.now() - S.dataAt) / 1000 <= STALE_S;
  const err = (d && d.err) || {};
  const reason = k => !d ? "waiting for data" : !fresh ? "data delayed" : err[k] || (k in d ? "no reading" : "not supported");
  for (const k of ["rpm", "speed"]) {
    const v = d && fresh && isNum(d[k]) ? d[k] : null;
    drawGauge(k, v);
    const K = k === "rpm" ? "Rpm" : "Speed";
    $("v" + K).textContent = v == null ? "—" : Math.round(v);
    $("w" + K).textContent = v == null ? `⚠ ${reason(k)}` : "";
  }
  for (const p of (S.info ? S.info.pids : [])) {
    const t = $("t_" + p.key); if (!t) continue;
    const v = d && fresh && isNum(d[p.key]) ? d[p.key] : null;
    t.classList.toggle("missing", v == null);
    t.querySelector(".v span").textContent = fmt(p.key, p.unit, v);
    t.querySelector(".why").textContent = v == null ? `⚠ ${reason(p.key)}` : "";
  }
  $("liveFoot").textContent = S.info ? `ECU ${S.info.ecu} · ${S.info.pids.length} values supported by this car` : "";
}

// ------------------------------------------------------------------ alerts (status colour + icon + label, never colour alone)
let lastAlertsKey = "";
function computeAlerts() {
  const A = [], add = (lvl, title, text) => A.push({ lvl, title, text });
  if (!settings.deviceId) { add("warning", "No device set up", "Enter your device ID in Settings."); return A; }
  const age = S.dataAt ? (Date.now() - S.dataAt) / 1000 : null;
  if (!S.brokerUp) {
    if (MODE === "local") add("warning", "Not connected to the device", "Is the phone still on the device's Wi-Fi?");
    else add("warning", "Not connected to the server", "Waiting for an internet connection…");
  }
  else if (S.status && S.status.online === false) add("critical", "Device offline", "The OBD device lost power or Wi-Fi.");
  else if (age == null) add("warning", "Waiting for data", "Connected. No data from the device yet.");
  else if (age > STALE_S) add("warning", "Data delayed", `Last update ${Math.round(age)} s ago.`);
  const d = S.data;
  if (!d || age == null || age > STALE_S) return A;
  if (d.link !== "POLLING") add("critical", "No data from the car", "The device is online but the car's computer isn't answering. Is the ignition on?");
  if (isNum(d.coolant) && d.coolant >= 105) add("critical", "Engine overheating", `Coolant ${Math.round(d.coolant)} °C. Stop safely and let the engine cool.`);
  else if (isNum(d.coolant) && d.coolant >= 100) add("warning", "Coolant hot", `Coolant ${Math.round(d.coolant)} °C.`);
  if (isNum(d.volts) && isNum(d.rpm) && d.rpm > 400 && d.volts < 12.8)
    add("warning", "Battery not charging", `${d.volts.toFixed(1)} V with the engine running (normal 13.5–14.7 V).`);
  if (isNum(d.volts) && d.volts > 15.0) add("warning", "Charging voltage high", `${d.volts.toFixed(1)} V.`);
  if (isNum(d.fuel) && d.fuel < 10) add("warning", "Fuel low", `${Math.round(d.fuel)} % left.`);
  if (isNum(d.rpm) && d.rpm > 6000) add("warning", "High engine speed", `${Math.round(d.rpm)} rpm.`);
  return A;
}
function renderAlerts() {
  const A = computeAlerts(), key = JSON.stringify(A);
  if (key === lastAlertsKey) return;
  lastAlertsKey = key;
  $("alerts").innerHTML = A.map(a => `<div class="alert ${a.lvl}" role="${a.lvl === "critical" ? "alert" : "status"}">
    <span class="ico" aria-hidden="true">${a.lvl === "critical" ? "⛔" : "⚠️"}</span>
    <div><b>${a.title}</b><span>${a.text}</span></div></div>`).join("");
}

// ------------------------------------------------------------------ header pill
function renderConn() {
  const el = $("conn"), age = S.dataAt ? (Date.now() - S.dataAt) / 1000 : null;
  let cls, txt;
  if (!settings.deviceId) [cls, txt] = ["bad", "Set up device"];
  else if (!S.brokerUp) [cls, txt] = S.connecting ? ["warn", "Connecting…"] : ["bad", "Offline"];
  else if (S.status && S.status.online === false) [cls, txt] = ["bad", "Device offline"];
  else if (age == null) [cls, txt] = ["warn", "Waiting…"];
  else if (age > STALE_S) [cls, txt] = ["warn", "Delayed"];
  else if (S.data && S.data.link !== "POLLING") [cls, txt] = ["bad", "No ECU"];
  else [cls, txt] = ["good", "Live"];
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
  $("charts").innerHTML = charts.map(c => `<div class="card chart" id="ch_${c.key}">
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
document.querySelectorAll(".seg button").forEach(b => b.addEventListener("click", () => {
  winS = +b.dataset.win;
  document.querySelectorAll(".seg button").forEach(x => x.setAttribute("aria-checked", String(x === b)));
  charts.forEach(drawChart);
}));

// ------------------------------------------------------------------ diagnostics
function renderDiag() {
  const st = S.status || {}, d = S.data || {};
  const conn = MODE === "local" ? "direct to device (its Wi-Fi)" : "cloud (MQTT)";
  const rows = [
    ["Connection", `${conn}: ${S.brokerUp ? "connected" : S.connecting ? "connecting…" : "disconnected"}`],
    ["Device ID", settings.deviceId || "—"],
    ["Device", st.online == null ? "unknown" : !st.online ? "offline"
      : MODE === "local" ? `${st.ap || ""} · ${st.phones ?? "?"} phone(s) connected` : `online · ${st.ip} · ${st.rssi} dBm`],
    ...(MODE === "local" ? [["Cloud upload", st.cloud ? `working (via ${st.wifi})` : st.wifiUp ? "internet OK, broker not connected" : st.wifi ? `no internet (${st.wifi} not in range)` : "off (no network set)"]] : []),
    ["Firmware", st.fw || "—"],
    ["ECU link", d.link || "—"],
    ["ECU", S.info ? S.info.ecu : "—"],
    ["Supported", S.info ? S.info.pids.map(p => `${p.key} (${p.pid})`).join(", ") : "—"],
    ["Messages", String(S.msgCount)],
    ["Last data", S.dataAt ? `${((Date.now() - S.dataAt) / 1000).toFixed(1)} s ago` : "—"],
    ["Device uptime", isNum(d.up) ? hms(d.up) : "—"],
    ["Device clock", d.ts ? new Date(d.ts * 1000).toLocaleTimeString() : "not synced"],
  ];
  $("diag").innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd></dd>`).join("");
  $("diag").querySelectorAll("dd").forEach((dd, i) => (dd.textContent = rows[i][1]));
}

// ------------------------------------------------------------------ MQTT
function resetDeviceState() {
  Object.assign(S, { status: null, info: null, data: null, dataAt: 0, msgCount: 0, lastLink: null, lastUp: null });
  for (const k in hist) delete hist[k];
  lastAlertsKey = "";
  buildTiles();
  $("raw").textContent = "—";
}

function onMqttMessage(topic, buf) {
  const prefix = `obdiot/${settings.deviceId}/`;
  if (!topic.startsWith(prefix)) return;
  const sub = topic.slice(prefix.length), txt = buf.toString();
  if (!txt) return;                           // empty retained message = cleared
  let j; try { j = JSON.parse(txt); } catch { log(`bad JSON on ${sub}`); return; }
  handle(sub, j);
}

function handle(sub, j) {
  S.msgCount++;
  if (sub === "status") {
    if (!S.status || S.status.online !== j.online) log(j.online ? `device online (${j.rssi} dBm)` : "device went offline");
    S.status = j;
  } else if (sub === "info") {
    S.info = j; buildTiles();
    log(`car supports: ${j.pids.map(p => p.key).join(", ")}`);
  } else if (sub === "data") {
    S.data = j; S.dataAt = Date.now();
    if (S.status && S.status.online === false) S.status = Object.assign({}, S.status, { online: true });
    if (j.link !== S.lastLink) { log(`ECU link: ${j.link}`); S.lastLink = j.link; }
    const err = j.err || {};
    for (const k of CHART_DEFS.map(c => c.key)) {
      if (!(k in j)) continue;
      (hist[k] ||= []).push({ t: S.dataAt, v: isNum(j[k]) ? j[k] : null, why: err[k] || "no reading" });
      const cut = S.dataAt - HIST_S * 1000;
      while (hist[k].length && hist[k][0].t < cut) hist[k].shift();
    }
    updateTrip(j);
    $("raw").textContent = JSON.stringify(j, null, 1);
    renderLive();
  }
}

function connect() {
  if (S.client) { S.client.end(true); S.client = null; }
  S.brokerUp = false;
  resetDeviceState();
  if (MODE === "local") return connectLocal();
  if (!settings.deviceId || !window.mqtt) return;
  S.connecting = true;
  const c = mqtt.connect(settings.broker, {
    clientId: "obdlive-" + Math.random().toString(16).slice(2, 10),
    reconnectPeriod: 3000, connectTimeout: 10000, keepalive: 30, clean: true,
  });
  c.on("connect", () => {
    S.brokerUp = true; S.connecting = false;
    c.subscribe(`obdiot/${settings.deviceId}/#`);
    log("connected to broker");
  });
  c.on("reconnect", () => { S.connecting = true; });
  c.on("close", () => { if (S.brokerUp) log("broker connection lost"); S.brokerUp = false; });
  c.on("offline", () => { S.connecting = false; });
  c.on("error", e => log("broker error: " + e.message));
  c.on("message", onMqttMessage);
  S.client = c;
}

// Local mode: the device's own WebSocket. Messages are {"t":"status|info|data","p":{...}}.
function connectLocal() {
  S.connecting = true;
  const ws = new WebSocket(`ws://${location.host}/ws`);
  const client = {
    get connected() { return ws.readyState === WebSocket.OPEN; },
    end() { ws.onclose = null; ws.close(); },
    reconnect() { if (S.client === client) connectLocal(); },
  };
  ws.onopen = () => { S.brokerUp = true; S.connecting = false; log("connected to device"); };
  ws.onmessage = e => {
    let m; try { m = JSON.parse(e.data); } catch { log("bad JSON from device"); return; }
    if (m && m.t && m.p) handle(m.t, m.p);
  };
  ws.onclose = () => {
    if (S.brokerUp) log("device connection lost");
    S.brokerUp = false; S.connecting = false;
    setTimeout(() => { if (S.client === client) connectLocal(); }, 2000);
  };
  S.client = client;
}

// Was this page served by the device itself? Then it answers api/device.
async function detectDevice() {
  if (location.protocol !== "http:") return null;  // hosted (HTTPS) copy: cloud mode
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

// ------------------------------------------------------------------ device Wi-Fi setup (local mode only)
async function api(path, opts) {
  const r = await fetch(path, Object.assign({ cache: "no-store", signal: AbortSignal.timeout(8000) }, opts));
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
async function refreshWifiState() {
  try {
    const w = await api("api/wifi");
    const rows = [["Saved network", w.ssid || "none"],
                  ["State", w.connected ? `connected · ${w.ip} · ${w.rssi} dBm` : w.ssid ? "not connected" : "—"]];
    $("wifiState").innerHTML = rows.map(() => "<dt></dt><dd></dd>").join("");
    $("wifiState").querySelectorAll("dt").forEach((dt, i) => (dt.textContent = rows[i][0]));
    $("wifiState").querySelectorAll("dd").forEach((dd, i) => (dd.textContent = rows[i][1]));
  } catch (e) { $("wifiErr").textContent = "Could not read the device's Wi-Fi state: " + e.message; }
}
$("wifiScan").addEventListener("click", async () => {
  const btn = $("wifiScan"), list = $("wifiList");
  btn.disabled = true; btn.textContent = "Searching…"; list.innerHTML = ""; $("wifiErr").textContent = "";
  try {
    let j;
    for (let i = 0; i < 15; i++) {           // the device scans in the background; poll for the result
      j = await api("api/scan");
      if (j.networks) break;
      await new Promise(r => setTimeout(r, 1000));
    }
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
    await api("api/wifi", { method: "POST", body: new URLSearchParams({ ssid, pass }) });
    $("wifiPass").value = "";
    log(`device will use "${ssid}" for cloud upload`);
    $("wifiErr").textContent = "";
    setTimeout(refreshWifiState, 6000);
    alert(`Saved. The device is joining "${ssid}". Your phone may drop off the device's Wi-Fi for a few seconds and reconnect.`);
  } catch (e) { $("wifiErr").textContent = "Saving failed: " + e.message; }
});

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
  // phones pause timers in the background: reconnect straight away when the app comes back
  if (document.visibilityState === "visible" && S.client && !S.client.connected) S.client.reconnect();
});

// ------------------------------------------------------------------ navigation + settings form
let currentView = "live";
function show(view) {
  currentView = view;
  document.querySelectorAll(".view").forEach(v => (v.hidden = v.id !== "view-" + view));
  document.querySelectorAll(".tabs button").forEach(b => b.toggleAttribute("aria-current", b.dataset.view === view));
  if (view === "trends") charts.forEach(drawChart);
  if (view === "trip") renderTrip();
  if (view === "settings") { renderDiag(); if (MODE === "local") refreshWifiState(); }
  window.scrollTo(0, 0);
}
document.querySelectorAll(".tabs button").forEach(b => b.addEventListener("click", () => show(b.dataset.view)));
$("conn").addEventListener("click", () => show("settings"));

function fillSettingsForm() {
  $("setId").value = settings.deviceId;
  $("setBroker").value = settings.broker;
  $("setWake").checked = settings.wake;
}
$("setSave").addEventListener("click", () => {
  const id = $("setId").value.trim().toLowerCase().replace(/[^0-9a-f]/g, "");
  const broker = $("setBroker").value.trim() || DEFAULT_BROKER;
  if (!/^[0-9a-f]{12}$/.test(id)) { $("setErr").textContent = "The device ID is 12 characters, 0-9 and a-f."; return; }
  if (!/^wss?:\/\//.test(broker)) { $("setErr").textContent = "The broker URL must start with wss:// (or ws://)."; return; }
  $("setErr").textContent = "";
  const changed = id !== settings.deviceId || broker !== settings.broker;
  Object.assign(settings, { deviceId: id, broker, wake: $("setWake").checked });
  saveSettings(); updateWake();
  if (changed) { log(`device set to ${id}`); connect(); }
  fillSettingsForm();
  show("live");
});

// ------------------------------------------------------------------ start
async function start() {
  buildTiles();
  drawGauge("rpm", null); drawGauge("speed", null);
  renderTrip();
  const dev = await detectDevice();
  if (dev) {
    MODE = "local";
    settings.deviceId = dev.id; saveSettings();
    $("deviceCard").hidden = true; $("wifiCard").hidden = false;
    log(`opened from the device ${dev.ap} (no internet needed)`);
  } else {
    try { await loadScript("vendor/mqtt-5.17.0.min.js"); } catch (e) { log("MQTT library failed to load"); }
  }
  fillSettingsForm();
  connect();
  show(settings.deviceId ? "live" : "settings");
  updateWake();
}
start();

setInterval(() => {
  renderConn(); renderAlerts();
  if (currentView === "live") renderLive();
  if (currentView === "trip") renderTrip();
  if (currentView === "settings") renderDiag();
}, 500);
setInterval(() => { if (currentView === "trends") charts.forEach(drawChart); }, 1000);

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(e => log("offline cache unavailable: " + e.message));
