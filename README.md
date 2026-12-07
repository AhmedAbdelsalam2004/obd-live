# OBD Live

Phone app (installable web app) for an OBD-II IoT device built on an ESP32: live engine data
(RPM, speed, temperatures, fuel, voltage…), trends, trip statistics and alerts.

- **Cloud mode** (this site): reads the device's data from MQTT (`obdiot/<device-id>/…`).
  Open the page on your phone, enter the device ID, then "Install app" / "Add to Home screen".
- **Local mode**: connect the phone to the device's own Wi-Fi (`OBD-XXXXXX`) and open
  `http://192.168.4.1`. The device serves this same app itself; no internet needed.

Read-only by design: the device only sends standard OBD-II diagnostic requests.
IoT course project, Faculty of Engineering, Cairo University.
