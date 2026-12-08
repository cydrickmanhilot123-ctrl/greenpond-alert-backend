
"use strict";

const {GoogleAuth} = require("google-auth-library");

// ==========================================
// GREENPOND PROJECT SETTINGS
// ==========================================

const PROJECT_ID = "greenpond-8bc17";

const DATABASE_URL =
  "https://greenpond-8bc17-default-rtdb.firebaseio.com";

// Actual GreenPond database location
const POND_PATH = "GreenPond/pond1";

// Existing phone registration location
const SUBSCRIBERS_PATH =
  "ponds/greenpond01/subscribers";

// Backend alert status storage
const STATE_PATH =
  "ponds/greenpond01/alertState";

// Default thresholds if settings are absent.
// These are for testing, not species-specific advice.
const DEFAULTS = {
  temperatureMin: 24,
  temperatureMax: 30,
  phMin: 6.5,
  phMax: 8.5,
};

// ESP32 considered offline after 10 minutes
const OFFLINE_MS = 10 * 60 * 1000;

// ==========================================
// GOOGLE CLOUD AUTHENTICATION
// ==========================================

const auth = new GoogleAuth({
  scopes: [
    "https://www.googleapis.com/auth/cloud-platform",
    "https://www.googleapis.com/auth/firebase.database",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/firebase.messaging",
  ],
});

let client = null;

async function accessToken() {
  if (!client) {
    client = await auth.getClient();
  }

  const result = await client.getAccessToken();

  if (!result.token) {
    throw new Error("Unable to get Google access token");
  }

  return result.token;
}

// ==========================================
// FIREBASE DATABASE REST API
// ==========================================

async function requestDatabase(
  path,
  method = "GET",
  data = undefined,
  extraHeaders = {}
) {
  const token = await accessToken();

  const options = {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  };

  if (data !== undefined) {
    options.body = JSON.stringify(data);
  }

  const response = await fetch(
    `${DATABASE_URL}/${path}.json`,
    options
  );

  const text = await response.text();

  let value = null;

  if (text) {
    try {
      value = JSON.parse(text);
    } catch {
      value = text;
    }
  }

  if (response.status === 412) {
    return {
      conflict: true,
      value,
    };
  }

  if (!response.ok) {
    throw new Error(
      `Firebase Database HTTP ${response.status}: ${text}`
    );
  }

  return {
    value,
    conflict: false,
    etag: response.headers.get("etag"),
  };
}

async function readDatabase(path) {
  const result = await requestDatabase(path);
  return result.value;
}

// ==========================================
// HELPER FUNCTIONS
// ==========================================

function validNumber(value) {
  return typeof value === "number" &&
    Number.isFinite(value);
}

function classify(value, min, max) {
  if (!validNumber(value)) {
    return "unknown";
  }

  if (value < min) return "low";
  if (value > max) return "high";

  return "normal";
}

function abnormal(status) {
  return status === "low" || status === "high";
}

function getThresholds(data) {
  const result = {};

  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    result[key] = validNumber(data?.[key])
      ? data[key]
      : fallback;
  }

  if (
    result.temperatureMin >= result.temperatureMax ||
    result.phMin >= result.phMax
  ) {
    throw new Error("Invalid Firebase thresholds");
  }

  return result;
}

// ==========================================
// SEND FIREBASE CLOUD MESSAGING
// ==========================================

async function sendNotification(alert) {
  const subscribers = await readDatabase(
    SUBSCRIBERS_PATH
  );

  if (!subscribers || typeof subscribers !== "object") {
    console.log("No registered GREENPOND phones.");
    return false;
  }

  const tokens = [
    ...new Set(
      Object.values(subscribers)
        .map((entry) => entry?.token)
        .filter((token) =>
          typeof token === "string" &&
          token.length > 0
        )
    ),
  ];

  if (tokens.length === 0) {
    console.log("No valid FCM tokens found.");
    return false;
  }

  const bearer = await accessToken();
  let successful = 0;

  for (const token of tokens) {
    const response = await fetch(
      `https://fcm.googleapis.com/v1/projects/${PROJECT_ID}/messages:send`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bearer}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          message: {
            token,
            notification: {
              title: alert.title,
              body: alert.body,
            },
            data: {
              type: alert.type,
              pondId: "pond1",
            },
            android: {
              priority: "HIGH",
              notification: {
                sound: "default",
              },
            },
          },
        }),
      }
    );

    if (response.ok) {
      successful++;
    } else {
      const error = await response.text();
      console.error(
        `FCM send failed (${response.status}):`,
        error
      );
    }
  }

  console.log(
    `Notification ${alert.type}: ` +
    `${successful}/${tokens.length} accepted by FCM`
  );

  return successful > 0;
}

// ==========================================
// CREATE SENSOR NOTIFICATIONS
// ==========================================

function sensorNotifications(
  previous,
  next,
  values,
  simulation
) {
  const alerts = [];

  const prefix = simulation
    ? "GREENPOND TEST"
    : "GREENPOND";

  function check(key, name, value, unit) {
    if (!validNumber(value)) return;

    const before = previous[key] || "unknown";
    const after = next[key] || "unknown";

    if (after === "unknown") return;

    if (abnormal(after) && before !== after) {
      alerts.push({
        type: key,
        title: `${prefix}: ${name} Alert!`,
        body:
          `${name} is ${after}: ${value}${unit}. ` +
          (simulation
            ? "Simulated reading for testing."
            : "Check your fishpond."),
      });
    }

    if (abnormal(before) && after === "normal") {
      alerts.push({
        type: "recovery",
        title: `${prefix}: Back to Normal`,
        body:
          `${name} returned to normal: ${value}${unit}.` +
          (simulation ? " Simulated test." : ""),
      });
    }
  }

  check(
    "temperature",
    "Temperature",
    values.temperature,
    "°C"
  );

  check("ph", "pH", values.ph, "");

  return alerts;
}

// ==========================================
// AUTOMATIC GREENPOND MONITOR
// ==========================================

async function monitorGreenPond() {
  console.log("GREENPOND: Starting monitoring...");

  const [latest, rawThresholds, deviceOnline] =
    await Promise.all([
      readDatabase(`${POND_PATH}/latest`),
      readDatabase(`${POND_PATH}/thresholds`),
      readDatabase(`${POND_PATH}/deviceOnline`),
    ]);

  if (!latest || typeof latest !== "object") {
    console.log(
      "GREENPOND: No latest water-quality reading."
    );
    return;
  }

  const limits = getThresholds(rawThresholds);

  const simulation =
    latest.simulated === true ||
    latest.source === "simulated";

  const temperature = latest.temperature;

  // Support the existing simulated "ph" field
  // and the ESP32's "phEstimated" field.
  const ph = simulation
    ? (latest.ph ?? latest.phEstimated)
    : latest.phEstimated;

  const timestamp = latest.timestamp;
  const now = Date.now();

  const hasTimestamp =
    validNumber(timestamp) &&
    timestamp > 0 &&
    timestamp <= now + 60000;

  const fresh =
    hasTimestamp &&
    now - timestamp <= OFFLINE_MS;

  // Only real, fresh ESP32 readings are treated
  // as physical monitoring measurements.
  const usable =
    simulation || (
      latest.source === "esp32" &&
      latest.simulated === false &&
      fresh
    );

  const tempStatus = usable
    ? classify(
        temperature,
        limits.temperatureMin,
        limits.temperatureMax
      )
    : "unknown";

  // Real pH is not verified until calibrated.
  // Simulation is allowed for testing.
  const phUsable =
    usable &&
    (simulation || latest.phCalibrated === true);

  const phStatus = phUsable
    ? classify(ph, limits.phMin, limits.phMax)
    : "unknown";

  // Connection status must come from genuine
  // ESP32 timestamps, never simulated readings.
  let connection = "unknown";

  if (!simulation &&
      latest.source === "esp32" &&
      hasTimestamp) {
    connection =
      fresh && deviceOnline !== false
        ? "online"
        : "offline";
  }

  if (!simulation && !hasTimestamp) {
    console.log(
      "Connection monitoring requires an " +
      "ESP32 timestamp in Unix milliseconds."
    );
  }

  const fingerprint = JSON.stringify({
    timestamp: hasTimestamp ? timestamp : null,
    temperature,
    ph,
    phCalibrated: latest.phCalibrated,
    source: latest.source,
    simulation,
    limits,
    connection,
  });

  // Read the previous state with ETag to prevent
  // concurrent runs from overwriting one another.
  const stateResponse = await requestDatabase(
    STATE_PATH,
    "GET",
    undefined,
    {"X-Firebase-ETag": "true"}
  );

  const previous = stateResponse.value || {};

  if (previous.fingerprint === fingerprint) {
    console.log("GREENPOND: No new changes.");
    return;
  }

  if (
    !simulation &&
    hasTimestamp &&
    validNumber(previous.lastRealTimestamp) &&
    timestamp < previous.lastRealTimestamp
  ) {
    console.log("Ignoring older ESP32 reading.");
    return;
  }

  const next = {
    ...previous,
    fingerprint,
    updatedAt: now,
  };

  if (tempStatus !== "unknown") {
    next.temperature = tempStatus;
  }

  if (phStatus !== "unknown") {
    next.ph = phStatus;
  }

  if (connection !== "unknown") {
    next.connection = connection;
    next.lastRealTimestamp = timestamp;
  }

  const alerts = [];

  if (usable) {
    // Don't compare simulated conditions against
    // previously verified physical conditions.
    const previousSensorState =
      previous.simulation === simulation
        ? previous
        : {temperature: "unknown", ph: "unknown"};

    alerts.push(
      ...sensorNotifications(
        previousSensorState,
        next,
        {temperature, ph},
        simulation
      )
    );
  }

  if (connection === "offline" &&
      previous.connection !== "offline") {
    alerts.push({
      type: "connection",
      title: "GREENPOND: Connection Lost!",
      body:
        "The ESP32 has stopped reporting. " +
        "Check Wi-Fi, power, and the device.",
    });
  }

  if (connection === "online" &&
      previous.connection === "offline") {
    alerts.push({
      type: "connection",
      title: "GREENPOND: Connection Restored",
      body: "The ESP32 is sending readings again.",
    });
  }

  next.simulation = simulation;

  const saved = await requestDatabase(
    STATE_PATH,
    "PUT",
    next,
    {
      "if-match": stateResponse.etag || "null_etag",
    }
  );

  if (saved.conflict) {
    console.log(
      "Another workflow updated the alert state."
    );
    return;
  }

  for (const alert of alerts) {
    await sendNotification(alert);
  }

  console.log("GREENPOND: Monitoring complete.");
  console.log("Simulation:", simulation);
  console.log("Temperature:", tempStatus);
  console.log("pH:", phStatus);
  console.log("Connection:", connection);
  console.log("Alerts detected:", alerts.length);
}

// ==========================================
// START MONITOR
// ==========================================

monitorGreenPond()
  .then(() => {
    console.log("GREENPOND: Finished successfully.");
  })
  .catch((error) => {
    console.error(
      "GREENPOND MONITORING ERROR:",
      error.message
    );
    process.exitCode = 1;
  });
