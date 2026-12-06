
"use strict";

const { GoogleAuth } = require("google-auth-library");

// ============================================
// GREENPOND CONFIGURATION
// ============================================

const PROJECT_ID = "greenpond-8bc17";
const POND_ID = "greenpond01";

const DATABASE_URL =
  "https://greenpond-8bc17-default-rtdb.firebaseio.com";

// TEST THRESHOLDS ONLY
// Adjust based on the actual fish species.
const TEMP_MIN = 25;
const TEMP_MAX = 32;

const PH_MIN = 6.5;
const PH_MAX = 8.5;

// ESP32 connection timeout: 10 minutes
const OFFLINE_MS = 10 * 60 * 1000;

// ============================================
// GOOGLE CLOUD AUTHENTICATION
// ============================================

// Uses GitHub Actions Workload Identity Federation.
// No private service-account JSON key required.

const auth = new GoogleAuth({
  scopes: [
    "https://www.googleapis.com/auth/cloud-platform",
    "https://www.googleapis.com/auth/firebase.database",
    "https://www.googleapis.com/auth/userinfo.email",
  ],
});

let authClient = null;

async function getAccessToken() {
  if (!authClient) {
    authClient = await auth.getClient();
  }

  const result = await authClient.getAccessToken();

  if (!result.token) {
    throw new Error(
      "Google Cloud authentication failed."
    );
  }

  return result.token;
}

// ============================================
// FIREBASE REALTIME DATABASE REQUESTS
// ============================================

async function databaseRequest(
  path,
  method = "GET",
  data = undefined,
  extraHeaders = {}
) {
  const token = await getAccessToken();

  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    ...extraHeaders,
  };

  const options = {
    method,
    headers,
  };

  if (data !== undefined) {
    options.body = JSON.stringify(data);
  }

  const response = await fetch(
    `${DATABASE_URL}/${path}.json`,
    options
  );

  const body = await response.text();

  let value = null;

  if (body) {
    try {
      value = JSON.parse(body);
    } catch {
      value = body;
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
      `Database HTTP ${response.status}: ${body}`
    );
  }

  return {
    value,
    etag: response.headers.get("etag"),
    conflict: false,
  };
}

async function readDatabase(path) {
  const result = await databaseRequest(path);
  return result.value;
}

// ============================================
// CLASSIFY WATER QUALITY
// ============================================

function classify(value, minimum, maximum) {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value)
  ) {
    return "unknown";
  }

  if (value < minimum) {
    return "low";
  }

  if (value > maximum) {
    return "high";
  }

  return "normal";
}

function isAbnormal(status) {
  return status === "low" ||
    status === "high";
}

// ============================================
// SEND FIREBASE CLOUD MESSAGING ALERTS
// ============================================

async function sendNotification(alert) {
  const subscribers = await readDatabase(
    `ponds/${POND_ID}/subscribers`
  );

  if (!subscribers) {
    console.log(
      "GREENPOND: No registered phones found."
    );
    return;
  }

  const tokens = [
    ...new Set(
      Object.values(subscribers)
        .map((item) => item?.token)
        .filter(
          (token) =>
            typeof token === "string" &&
            token.length > 0
        )
    ),
  ];

  if (tokens.length === 0) {
    console.log(
      "GREENPOND: No valid FCM tokens."
    );
    return;
  }

  for (const token of tokens) {
    const accessToken = await getAccessToken();

    const response = await fetch(
      `https://fcm.googleapis.com/v1/projects/${PROJECT_ID}/messages:send`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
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
              pondId: POND_ID,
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

    if (!response.ok) {
      const error = await response.text();

      console.error(
        `FCM send failed (${response.status}):`,
        error
      );

      continue;
    }

    console.log(
      `GREENPOND: ${alert.type} alert sent.`
    );
  }
}

// ============================================
// GENERATE TEMPERATURE AND PH ALERTS
// ============================================

function createSensorAlerts(
  previous,
  next,
  reading
) {
  const alerts = [];

  function checkSensor(key, label, unit) {
    const before =
      previous[key] || "unknown";

    const after =
      next[key] || "unknown";

    if (after === "unknown") {
      return;
    }

    // UNSAFE WATER QUALITY
    if (
      isAbnormal(after) &&
      after !== before
    ) {
      alerts.push({
        type: key,
        title: `GREENPOND: ${label} Alert!`,
        body:
          `${label} is ${after}: ` +
          `${reading[key]}${unit}. ` +
          "Please check your fishpond.",
      });
    }

    // BACK TO NORMAL
    if (
      isAbnormal(before) &&
      after === "normal"
    ) {
      alerts.push({
        type: "recovery",
        title: "GREENPOND: Back to Normal",
        body:
          `${label} has returned to normal: ` +
          `${reading[key]}${unit}.`,
      });
    }
  }

  checkSensor(
    "temperature",
    "Temperature",
    "°C"
  );

  checkSensor(
    "ph",
    "pH",
    ""
  );

  return alerts;
}

// ============================================
// MAIN GREENPOND MONITORING FUNCTION
// ============================================

async function monitorGreenPond() {
  console.log(
    "GREENPOND: Checking water quality..."
  );

  const pondPath = `ponds/${POND_ID}`;

  const reading = await readDatabase(
    `${pondPath}/readings/current`
  );

  if (
    !reading ||
    typeof reading !== "object"
  ) {
    console.log(
      "GREENPOND: No sensor readings available."
    );
    return;
  }

  const now = Date.now();

  const timestamp = reading.timestamp;

  if (
    typeof timestamp !== "number" ||
    !Number.isFinite(timestamp) ||
    timestamp <= 0 ||
    timestamp > now + 60000
  ) {
    throw new Error(
      "Invalid reading timestamp. " +
      "Expected Unix milliseconds."
    );
  }

  // Check if ESP32 is still sending data.
  const online =
    now - timestamp <= OFFLINE_MS;

  const temperatureStatus = classify(
    reading.temperature,
    TEMP_MIN,
    TEMP_MAX
  );

  const phStatus = classify(
    reading.ph,
    PH_MIN,
    PH_MAX
  );

  const statePath =
    `${pondPath}/alertState`;

  // Read the previous alert state.
  const stateResponse = await databaseRequest(
    statePath,
    "GET",
    undefined,
    {
      "X-Firebase-ETag": "true",
    }
  );

  const previous =
    stateResponse.value || {};

  const lastTimestamp =
    previous.lastProcessedTimestamp || 0;

  if (timestamp < lastTimestamp) {
    console.log(
      "GREENPOND: Older reading ignored."
    );
    return;
  }

  const hasNewReading =
    timestamp > lastTimestamp;

  // Prepare updated monitoring state.
  const next = {
    ...previous,

    connection:
      online ? "online" : "offline",

    lastProcessedTimestamp:
      Math.max(timestamp, lastTimestamp),
  };

  // Only update sensor status for fresh readings.
  if (online && hasNewReading) {
    if (temperatureStatus !== "unknown") {
      next.temperature = temperatureStatus;
    }

    if (phStatus !== "unknown") {
      next.ph = phStatus;
    }
  }

  // Check whether anything changed.
  if (
    JSON.stringify(previous) ===
    JSON.stringify(next)
  ) {
    console.log(
      "GREENPOND: No new changes detected."
    );
    return;
  }

  // Atomically save the new status.
  const result = await databaseRequest(
    statePath,
    "PUT",
    next,
    {
      "if-match":
        stateResponse.etag || "null_etag",
    }
  );

  if (result.conflict) {
    console.log(
      "GREENPOND: Another monitor updated the state."
    );
    return;
  }

  const alerts = [];

  // TEMPERATURE, PH, AND RECOVERY
  if (online && hasNewReading) {
    alerts.push(
      ...createSensorAlerts(
        previous,
        next,
        reading
      )
    );
  }

  // CONNECTION LOST
  if (
    previous.connection === "online" &&
    next.connection === "offline"
  ) {
    alerts.push({
      type: "connection",

      title:
        "GREENPOND: Connection Lost!",

      body:
        "ESP32 stopped sending water readings. " +
        "Check its Wi-Fi and power supply.",
    });
  }

  // CONNECTION RESTORED
  if (
    previous.connection === "offline" &&
    next.connection === "online"
  ) {
    alerts.push({
      type: "connection",

      title:
        "GREENPOND: Connection Restored",

      body:
        "The ESP32 is sending water " +
        "quality readings again.",
    });
  }

  // Send all detected notifications.
  for (const alert of alerts) {
    await sendNotification(alert);
  }

  console.log(
    "GREENPOND: Monitoring completed."
  );

  console.log(
    "Connection:",
    next.connection
  );

  console.log(
    "Temperature:",
    next.temperature
  );

  console.log(
    "pH:",
    next.ph
  );
}

// ============================================
// START GREENPOND BACKEND
// ============================================

monitorGreenPond()
  .then(() => {
    console.log(
      "GREENPOND: Check finished successfully."
    );
  })
  .catch((error) => {
    console.error(
      "GREENPOND MONITORING ERROR:",
      error.message
    );

    process.exitCode = 1;
  });
