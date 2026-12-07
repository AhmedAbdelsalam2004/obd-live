# OBD Live

App (installable web app) for an OBD-II IoT device built on an ESP32: car health score, alerts and
early warnings, trouble codes with plain-language explanations, live engine data, trends and trip
statistics. Health, alerts and the self-learning baseline are computed on the device; the app only
displays them.

- **Bluetooth** (this site, Chrome/Edge on Android, Windows, Linux): tap "Connect via Bluetooth"
  near the car. The phone keeps its normal Wi-Fi and mobile data. Then "Install app".
- **Cloud**: after the first Bluetooth connection (or by entering the device ID in Settings) the app
  also follows the device over the internet via MQTT (`obdiot/<device-id>/…`).
- **Local**: browsers without Web Bluetooth can join the device's own Wi-Fi (`OBD-XXXXXX`) and open
  `http://192.168.4.1`; the device serves this same app.

Read-only by design: the device only sends standard OBD-II diagnostic requests and never clears codes.
IoT course project, Faculty of Engineering, Cairo University.
