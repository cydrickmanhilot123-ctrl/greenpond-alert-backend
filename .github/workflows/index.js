
"use strict";

const admin = require("firebase-admin");

// ============================================
// GREENPOND CONFIGURATION
// ============================================

const PROJECT_ID = "greenpond-8bc17";

const DATABASE_URL =
  "https://greenpond-8bc17-default-rtdb.firebaseio.com";

const POND_ID = "greenpond01";

// TEST VALUES ONLY.
// Confirm suitable ranges for your fish species.
const TEMP_MIN = 25;
const TEMP_MAX = 32;
const PH_MIN = 6.5;
const PH_MAX = 8.5;

// Connection timeout: 10 minutes
const OFFLINE_TIMEOUT = 10 * 60 * 1000;

// ============================================
// INITIALIZE FIREBASE WITHOUT PRIVATE KEY
// ============================================

admin.initializeApp({
  credential: admin.credential.applicationDefault(),
  projectId: PROJECT_ID,
  databaseURL: DATABASE_URL,
});

const db = admin.database();
const messaging = admin.messaging();

const pondPath = `ponds/${POND_ID}`;

const readingRef = db.ref(
  `${pondPath}/readings/current`
);

const stateRef = db.ref(
  `${pondPath}/alertState`
);

const subscribersRef = db.ref(
  `${pondPath}/subscribers`
);

// ============================================
// CLASSIFY SENSOR READINGS
// ============================================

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
  return status === "low" || status === "high";
}

// ============================================
// SEND PHONE NOTIFICATION
// ============================================

async function sendNotification(type, title, body) {
  const snapshot = await subscribersRef.get();

  if (!snapshot.exists()) {
    console.log("No phone registered in Firebase.");
    return;
  }

  const subscribers = snapshot.val();

  const tokens = [
    ...new Set(
      Object.values(subscribers)
        .map((item) => item && item.token)
        .filter((token) =>
          typeof token === "string" &&
          token.length > 0
        )
    ),
  ];

  if (tokens.length === 0) {
    console.log("No valid FCM tokens.");
    return;
  }

  for (let i = 0; i < tokens.length; i += 500) {
    const batch = tokens.slice(i, i + 500);

    const response =
      await messaging.sendEachForMulticast({
        tokens: batch,

        notification: {
          title: title,
          body: body,
        },

        data: {
          type: type,
          pondId: POND_ID,
        },

        android: {
          priority: "high",
          notification: {
            sound: "default",
          },
        },
      });

    console.log(
      `${type}: ${response.successCount} accepted, ` +
      `${response.failureCount} failed`
    );

    response.responses.forEach((result, index) => {
      if (!result.success) {
        console.error(
          `FCM recipient ${i + index + 1}:`,
          result.error?.code
        );
      }
    });
  }
}

// ============================================
// GENERATE ALERTS FOR STATE CHANGES
// ============================================

function createAlerts(previous, next, reading) {
  const alerts = [];

  function checkSensor(key, label, unit) {
    const oldStatus = previous[key] || "unknown";
    const newStatus = next[key] || "unknown";

    if (newStatus === "unknown") return;

    if (abnormal(newStatus) && oldStatus !== newStatus) {
      alerts.push({
        type: key,
        title: `GREENPOND: ${label} Alert!`,
        body:
          `${label} is ${newStatus}: ` +
          `${reading[key]}${unit}. ` +
          "Please check your fishpond.",
      });
    }

    if (abnormal(oldStatus) &&
        newStatus === "normal") {
      alerts.push({
        type: "recovery",
        title: "GREENPOND: Back to Normal",
        body:
          `${label} has returned to normal: ` +
          `${reading[key]}${unit}.`,
      });
    }
  }

  checkSensor("temperature", "Temperature", "°C");
  checkSensor("ph", "pH", "");

  if (previous.connection === "online" &&
      next.connection === "offline") {
    alerts.push({
      type: "connection",
      title: "GREENPOND: Connection Lost!",
      body:
        "ESP32 stopped sending water readings. " +
        "Check Wi-Fi and power.",
    });
  }

  if (previous.connection === "offline" &&
      next.connection === "online") {
    alerts.push({
      type: "connection",
      title: "GREENPOND: Connection Restored",
      body: "The ESP32 is sending readings again.",
    });
  }

  return alerts;
}

// ============================================
// CHECK GREENPOND WATER QUALITY
// ============================================

async function monitorGreenPond() {
  console.log("Starting GREENPOND monitoring...");

  const snapshot = await readingRef.get();

  if (!snapshot.exists()) {
    console.log("No sensor readings found.");
    return;
  }

  const reading = snapshot.val();

  if (!reading || typeof reading !== "object") {
    throw new Error("Invalid sensor reading.");
  }

  const timestamp = reading.timestamp;
  const now = Date.now();

  if (
    typeof timestamp !== "number" ||
    !Number.isFinite(timestamp) ||
    timestamp <= 0 ||
    timestamp > now + 60000
  ) {
    throw new Error("Invalid reading timestamp.");
  }

  const online = now - timestamp <= OFFLINE_TIMEOUT;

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

  let previousState = {};
  let nextState = {};

  const transaction = await stateRef.transaction(
    (current) => {
      const previous = current || {};
      const lastTimestamp =
        previous.lastProcessedTimestamp || 0;

      // Ignore readings older than those processed.
      if (lastTimestamp > timestamp) return;

      const hasNewReading =
        timestamp > lastTimestamp;

      const next = {
        ...previous,
        connection: online ? "online" : "offline",
        lastProcessedTimestamp: Math.max(
          lastTimestamp,
          timestamp
        ),
      };

      if (online && hasNewReading) {
        if (temperatureStatus !== "unknown") {
          next.temperature = temperatureStatus;
        }

        if (phStatus !== "unknown") {
          next.ph = phStatus;
        }
      }

      const unchanged =
        next.connection === previous.connection &&
        next.temperature === previous.temperature &&
        next.ph === previous.ph &&
        next.lastProcessedTimestamp === lastTimestamp;

      if (unchanged) return;

      previousState = {...previous};
      nextState = next;

      return next;
    },
    undefined,
    false
  );

  if (!transaction.committed) {
    console.log("No status changes detected.");
    return;
  }

  const alerts = [];

  if (online &&
      nextState.lastProcessedTimestamp === timestamp &&
      (previousState.lastProcessedTimestamp || 0) <
        timestamp) {
    const sensorAlerts = createAlerts(
      {
        ...previousState,
        connection: nextState.connection,
      },
      nextState,
      reading
    );

    alerts.push(...sensorAlerts);
  }

  if (previousState.connection === "online" &&
      nextState.connection === "offline") {
    alerts.push({
      type: "connection",
      title: "GREENPOND: Connection Lost!",
      body:
        "ESP32 stopped sending readings. " +
        "Check Wi-Fi and power.",
    });
  }

  if (previousState.connection === "offline" &&
      nextState.connection === "online") {
    alerts.push({
      type: "connection",
      title: "GREENPOND: Connection Restored",
      body: "ESP32 is sending water readings again.",
    });
  }

  for (const alert of alerts) {
    await sendNotification(
      alert.type,
      alert.title,
      alert.body
    );
  }

  console.log("GREENPOND check completed.");
  console.log("Connection:", nextState.connection);
  console.log("Temperature:", nextState.temperature);
  console.log("pH:", nextState.ph);
}

// ============================================
// START BACKEND
// ============================================

monitorGreenPond()
  .then(() => {
    console.log("Monitoring finished.");
    process.exitCode = 0;
  })
  .catch((error) => {
    console.error("Monitoring error:", error);
    process.exitCode = 1;
  });
