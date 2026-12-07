/*
 * Trouble-code descriptions for OBD Live.
 * Generic (SAE) codes mean the same on every car; descriptions here are short plain-language
 * summaries written for this app. Codes not in the list are still explained by their structure
 * (letter = system, digit 2 = generic/manufacturer, digit 3 = subsystem group).
 */
"use strict";

const DTC_TEXT = {
  P0011: "Intake camshaft timing too advanced or slow to respond (bank 1)",
  P0016: "Crankshaft and camshaft positions don't agree (bank 1): timing chain/belt or sensor",
  P0030: "Oxygen sensor heater circuit (bank 1, sensor 1)",
  P0100: "Air-flow (MAF) sensor circuit fault",
  P0101: "Air-flow (MAF) sensor reading out of expected range",
  P0102: "Air-flow (MAF) sensor signal too low",
  P0103: "Air-flow (MAF) sensor signal too high",
  P0106: "Manifold pressure (MAP) sensor reading out of expected range",
  P0107: "Manifold pressure (MAP) sensor signal too low",
  P0108: "Manifold pressure (MAP) sensor signal too high",
  P0110: "Intake air temperature sensor circuit",
  P0112: "Intake air temperature sensor signal too low",
  P0113: "Intake air temperature sensor signal too high",
  P0115: "Coolant temperature sensor circuit",
  P0116: "Coolant temperature sensor reading out of expected range",
  P0117: "Coolant temperature sensor signal too low",
  P0118: "Coolant temperature sensor signal too high",
  P0120: "Throttle position sensor circuit",
  P0121: "Throttle position sensor reading out of expected range",
  P0122: "Throttle position sensor signal too low",
  P0123: "Throttle position sensor signal too high",
  P0125: "Engine takes too long to warm up enough for normal fuel control",
  P0128: "Coolant stays below thermostat temperature (thermostat likely stuck open)",
  P0130: "Oxygen sensor circuit (bank 1, sensor 1)",
  P0131: "Oxygen sensor voltage too low (bank 1, sensor 1)",
  P0132: "Oxygen sensor voltage too high (bank 1, sensor 1)",
  P0133: "Oxygen sensor responds slowly (bank 1, sensor 1)",
  P0134: "Oxygen sensor shows no activity (bank 1, sensor 1)",
  P0135: "Oxygen sensor heater circuit (bank 1, sensor 1)",
  P0136: "Oxygen sensor circuit (bank 1, sensor 2)",
  P0137: "Oxygen sensor voltage too low (bank 1, sensor 2)",
  P0138: "Oxygen sensor voltage too high (bank 1, sensor 2)",
  P0141: "Oxygen sensor heater circuit (bank 1, sensor 2)",
  P0171: "Engine running too lean (bank 1): too much air or too little fuel",
  P0172: "Engine running too rich (bank 1): too much fuel or too little air",
  P0174: "Engine running too lean (bank 2): too much air or too little fuel",
  P0175: "Engine running too rich (bank 2): too much fuel or too little air",
  P0190: "Fuel rail pressure sensor circuit",
  P0201: "Injector circuit, cylinder 1",
  P0202: "Injector circuit, cylinder 2",
  P0203: "Injector circuit, cylinder 3",
  P0204: "Injector circuit, cylinder 4",
  P0217: "Engine overheat condition detected",
  P0230: "Fuel pump circuit",
  P0300: "Random or multiple cylinder misfire",
  P0301: "Misfire in cylinder 1",
  P0302: "Misfire in cylinder 2",
  P0303: "Misfire in cylinder 3",
  P0304: "Misfire in cylinder 4",
  P0305: "Misfire in cylinder 5",
  P0306: "Misfire in cylinder 6",
  P0325: "Knock sensor circuit (bank 1)",
  P0335: "Crankshaft position sensor circuit",
  P0340: "Camshaft position sensor circuit (bank 1)",
  P0351: "Ignition coil circuit, cylinder 1",
  P0352: "Ignition coil circuit, cylinder 2",
  P0353: "Ignition coil circuit, cylinder 3",
  P0354: "Ignition coil circuit, cylinder 4",
  P0400: "Exhaust gas recirculation (EGR) flow problem",
  P0401: "Exhaust gas recirculation (EGR) flow too low",
  P0402: "Exhaust gas recirculation (EGR) flow too high",
  P0420: "Catalytic converter efficiency below threshold (bank 1)",
  P0430: "Catalytic converter efficiency below threshold (bank 2)",
  P0440: "Fuel vapour (EVAP) system fault",
  P0441: "Fuel vapour (EVAP) purge flow incorrect",
  P0442: "Fuel vapour (EVAP) system small leak",
  P0443: "Fuel vapour (EVAP) purge valve circuit",
  P0446: "Fuel vapour (EVAP) vent control circuit",
  P0455: "Fuel vapour (EVAP) system large leak (often the fuel cap)",
  P0456: "Fuel vapour (EVAP) system very small leak",
  P0480: "Radiator cooling fan control circuit",
  P0500: "Vehicle speed sensor",
  P0505: "Idle speed control system",
  P0506: "Idle speed lower than expected",
  P0507: "Idle speed higher than expected",
  P0560: "System (battery) voltage problem",
  P0562: "System (battery) voltage low",
  P0563: "System (battery) voltage high",
  P0600: "Engine computer communication link",
  P0601: "Engine computer memory error",
  P0603: "Engine computer keep-alive memory error (often after battery disconnect)",
  P0606: "Engine computer processor fault",
  P0620: "Alternator control circuit",
  P0622: "Alternator field circuit",
  P0700: "Transmission computer reports a fault (it has its own codes)",
  P0705: "Transmission range (gear selector) sensor circuit",
  P0715: "Transmission input speed sensor circuit",
  P0730: "Incorrect gear ratio",
  P0740: "Torque converter clutch circuit",
  P0750: "Shift solenoid A",
  P2096: "Fuel trim after the catalytic converter too lean (bank 1)",
  P2097: "Fuel trim after the catalytic converter too rich (bank 1)",
  P2135: "Throttle position sensors A and B disagree",
  P2187: "Engine too lean at idle (bank 1)",
  P2188: "Engine too rich at idle (bank 1)",
  P2195: "Oxygen sensor stuck reading lean (bank 1, sensor 1)",
  P2196: "Oxygen sensor stuck reading rich (bank 1, sensor 1)",
  U0100: "Lost communication with the engine computer",
  U0101: "Lost communication with the transmission computer",
  U0121: "Lost communication with the ABS module",
  U0140: "Lost communication with the body control module",
  U0155: "Lost communication with the instrument cluster",
};

// Advice per group (what it usually means / how urgent).
const DTC_GROUP = {
  misfire: { name: "Ignition / misfire", advice: "Usually a spark plug, ignition coil or injector. If the check-engine light flashes, the misfire is severe: drive gently and get it fixed soon, it can damage the catalytic converter." },
  lean:    { name: "Fuel & air mixture", advice: "Common causes: an air (vacuum) leak, a dirty air-flow sensor, or weak fuel delivery (pump, filter)." },
  rich:    { name: "Fuel & air mixture", advice: "Common causes: a leaking injector, high fuel pressure, or a faulty sensor." },
  sensor:  { name: "Sensor", advice: "A sensor or its wiring. The engine computer may use a default value, which can affect economy and drivability." },
  o2:      { name: "Oxygen sensor", advice: "Affects fuel economy and emissions; the car normally drives fine. Replace the sensor if the fault returns." },
  cooling: { name: "Cooling", advice: "Check the coolant level (engine cold), thermostat and radiator fan. Don't ignore if the temperature climbs." },
  charging:{ name: "Charging / battery", advice: "Have the battery and alternator tested. A weak charging system can leave you unable to start." },
  evap:    { name: "Fuel vapour (EVAP)", advice: "Often a loose or worn fuel cap. Not urgent; check the cap first." },
  cat:     { name: "Catalytic converter", advice: "The converter (or the sensor after it) is working poorly. Drives normally; fix any misfire first, they cause this." },
  egr:     { name: "EGR", advice: "Exhaust gas recirculation valve or passages, often carbon build-up." },
  idle:    { name: "Idle / speed control", advice: "Idle control, throttle body (dirt) or speed sensor." },
  ecu:     { name: "Engine computer", advice: "Computer or its power/ground. Check battery and connections; may need a workshop." },
  trans:   { name: "Transmission", advice: "Have the gearbox checked; the transmission computer stores more detailed codes." },
  network: { name: "Network", advice: "Modules aren't talking: wiring, a low battery, or a failed module." },
  fuel:    { name: "Fuel & air", advice: "Fuel or air metering: sensor, wiring or the part it controls." },
  other:   { name: "Other", advice: "" },
};

function dtcGroup(code) {
  const L = code[0], g = code[2], n = parseInt(code.slice(1), 16);
  if (L === "U") return "network";
  if (L !== "P") return "other";
  if (code[1] === "1" || code[1] === "3") return "other";  // manufacturer-specific
  if (/^P03[0-9]/.test(code) && n >= 0x0300 && n <= 0x0312) return "misfire";
  if (["P0171", "P0174", "P2096", "P2187"].includes(code)) return "lean";
  if (["P0172", "P0175", "P2097", "P2188"].includes(code)) return "rich";
  if (/^P0(11[5-9]|12[58]|217|48[0-3])$/.test(code)) return "cooling";
  if (/^P0(56[0-3]|62[0-5])$/.test(code)) return "charging";
  if (/^P0(13|14|15|16)/.test(code) || /^P219/.test(code) || code === "P0030") return "o2";
  if (/^P04[4-5]/.test(code)) return "evap";
  if (/^P04[2-3]/.test(code)) return "cat";
  if (/^P040/.test(code)) return "egr";
  if (g === "1" || g === "2") return /^P01(0|1|2)/.test(code) || code === "P2135" ? "sensor" : "fuel";
  if (g === "3") return code >= "P0351" && code <= "P0362" ? "misfire" : "sensor";
  if (g === "5") return "idle";
  if (g === "6") return "ecu";
  if (g === "7" || g === "8" || g === "9") return "trans";
  return "other";
}

// {title, group, advice, generic}
function dtcInfo(code) {
  const grp = dtcGroup(code), G = DTC_GROUP[grp];
  const generic = code[1] === "0" || code[1] === "2";
  let title = DTC_TEXT[code];
  if (!title) {
    const sys = { P: "Engine/transmission", C: "Chassis", B: "Body", U: "Network" }[code[0]] || "Unknown";
    title = generic ? `${sys} code (${G.name.toLowerCase()})` : `${sys} code specific to this make (look up with the car's brand)`;
  }
  return { title, group: G.name, advice: G.advice, generic };
}
