
"use strict";

const {GoogleAuth} = require("google-auth-library");

// GREENPOND CONFIGURATION
const PROJECT_ID = "greenpond-8bc17";
const POND_ID = "greenpond01";

const DATABASE_URL =
  "https://greenpond-8bc17-default-rtdb.firebaseio.com";

// Testing thresholds only.
// Adjust for the fish species and pond.
const TEMP_MIN = 25;
const TEMP_MAX = 32;
const PH_MIN = 6.5;
const PH_MAX = 8.5;

const OFFLINE_MS = 10 * 60 * 1000;

// Authenticate using GitHub Workload Identity.
const auth = new GoogleAuth({
  scopes: [
    "https://www.googleapis.com/auth/cloud-platform",
  ],
});

const rootPath = `ponds/${POND_ID}`;

async function getToken() {
  const client = await auth.getClient();
  const token = await client.getAccessToken();

  if (!token.token) {
    throw new Error("Google authentication failed");
  }

  return token.token;
}

async function databaseRequest(
  path,
  method = "GET",
  data = undefined,
  extraHeaders = {}
) {
  const token = await getToken();

  const response = await fetch(
    `${DATABASE_URL}/${path}.json`,
    {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...extraHeaders,
      },
      ...(data !== undefined
        ? {body: JSON.stringify(data)}
        : {}),
    }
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

  if (!response.ok) {
    if (response.status === 412) {
      return {conflict: true};
    }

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

async function read(path) {
  return (await databaseRequest(path)).value;
}

function classify(value, minimum, maximum) {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value)
  ) {
    return "unknown";
  }

  if (value < minimum) return "low";
  if (value > maximum) return "high";

  return "normal";
}

function abnormal(status) {
  return status === "high" || status === "low";
}

async function sendNotification(alert) {
  const subscribers = await read(
    `${rootPath}/subscribers`
  );

  if (!subscribers) {
    console.log("No registered phones found");
    return;
  }

  const tokens = [
    ...new Set(
      Object.values(subscribers)
        .map((item) => item?.token)
        .filter((item) =>
          typeof item === "string" &&
          item.length > 0
        )
    ),
  ];

  if (tokens.length === 0) {
    console.log("No valid FCM tokens");
    return;
  }

  const accessToken = await getToken();

  for (const token of tokens) {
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
      `Sent ${alert.type} notification successfully`
    );
  }
}

function makeSensorAlerts(
  oldState,
  newState,
  reading
) {
  const alerts = [];

  function check(key, label, unit) {
    const before = oldState[key] || "unknown";
    const after = newState[key] || "unknown";

    if (after === "unknown") return;

    if (abnormal(after) && after !== before) {
      alerts.push({
        type: key,
        title: `GREENPOND: ${label} Alert!`,
        body:
          `${label} is ${after}: ` +
          `${reading[key]}${unit}. Check your fishpond.`,
      });
    }

    if (abnormal(before) && after === "normal") {
      alerts.push({
        type: "recovery",
        title: "GREENPOND: Back to Normal",
        body:
          `${label} has returned to normal: ` +
          `${reading[key]}${unit}.`,
      });
    }
  }

  check("temperature", "Temperature", "°C");
  check("ph", "pH", "");

  return alerts;
}

async function monitorGreenPond() {
  console.log("Checking GREENPOND readings...");

  const reading = await read(
    `${rootPath}/readings/current`
  );

  if (!reading || typeof reading !== "object") {
    console.log("No sensor readings available");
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
      "Invalid timestamp. Expected Unix milliseconds."
    );
  }

  const online = now - timestamp <= OFFLINE_MS;

  const temperature = classify(
    reading.temperature,
    TEMP_MIN,
    TEMP_MAX
  );

  const ph = classify(
    reading.ph,
    PH_MIN,
    PH_MAX
  );

  const statePath = `${rootPath}/alertState`;

  // Use an ETag to prevent two backend runs from
  // updating the same alert state simultaneously.
  const stateResponse = await databaseRequest(
    statePath,
    "GET",
    undefined,
    {"X-Firebase-ETag": "true"}
  );

  const previous = stateResponse.value || {};
  const lastTimestamp =
    previous.lastProcessedTimestamp || 0;

  if (timestamp < lastTimestamp) {
    console.log("Ignoring an older reading");
    return;
  }

  const hasNewReading = timestamp > lastTimestamp;

  const next = {
    ...previous,
    connection: online ? "online" : "offline",
    lastProcessedTimestamp: Math.max(
      timestamp,
      lastTimestamp
    ),
  };

  if (online && hasNewReading) {
    if (temperature !== "unknown") {
      next.temperature = temperature;
    }

    if (ph !== "unknown") {
      next.ph = ph;
    }
  }

  const sameState =
    JSON.stringify(previous) ===
    JSON.stringify(next);

  if (sameState) {
    console.log("No changes detected");
    return;
  }

  const saveResult = await databaseRequest(
    statePath,
    "PUT",
    next,
    {"if-match": stateResponse.etag || "null_etag"}
  );

  if (saveResult.conflict) {
    console.log(
      "Another run updated the state; skipping"
    );
    return;
  }

  const alerts = [];

  if (online && hasNewReading) {
    alerts.push(
      ...makeSensorAlerts(previous, next, reading)
    );
  }

  if (
    previous.connection === "online" &&
    next.connection === "offline"
  ) {
    alerts.push({
      type: "connection",
      title: "GREENPOND: Connection Lost!",
      body:
        "The ESP32 has stopped sending readings. " +
        "Check its Wi-Fi and power supply.",
    });
  }

  if (
    previous.connection === "offline" &&
    next.connection === "online"
  ) {
    alerts.push({
      type: "connection",
      title: "GREENPOND: Connection Restored",
      body: "The ESP32 is sending readings again.",
    });
  }

  for (const alert of alerts) {
    await sendNotification(alert);
  }

  console.log("GREENPOND monitoring complete");
  console.log("Connection:", next.connection);
  console.log("Temperature:", next.temperature);
  console.log("pH:", next.ph);
}

monitorGreenPond().catch((error) => {
  console.error("Monitoring failed:", error.message);
  process.exitCode = 1;
});
