import { defineTableResource } from "@jskit-ai/resource-core/shared/tableResource";

const dateTime = Object.freeze({ type: "dateTime", storage: { writeSerializer: "datetime-utc" } });

/**
 * A person's devices: a browser's web push subscription, or an app's APNs or FCM token. A token is one device's, so
 * `(kind, tokenHash)` is unique; the token itself can be longer than an index holds.
 */
const pushDeviceResource = defineTableResource({
  name: "pushDevices",
  tableName: "push_devices",
  ownership: "user",
  foreignKeys: [{ columns: ["userId"], referencedTableName: "users" }],
  schema: {
    userId: { type: "id", required: true, search: true },
    kind: { type: "string", required: true, maxLength: 16, search: true },
    token: { type: "string", required: true, maxLength: 4096 },
    tokenHash: { type: "string", required: true, maxLength: 64, search: true },
    p256dh: { type: "string", nullable: true, maxLength: 255 },
    auth: { type: "string", nullable: true, maxLength: 255 },
    appId: { type: "string", nullable: true, maxLength: 255 },
    environment: { type: "string", nullable: true, maxLength: 16 },
    label: { type: "string", nullable: true, maxLength: 120 },
    failures: { type: "integer", defaultTo: 0, search: true },
    lastSeenAt: { ...dateTime, nullable: true },
    createdAt: { ...dateTime, search: true, sortable: true },
    updatedAt: dateTime
  },
  searchSchema: {
    ids: { type: "array", oneOf: ["id"], filterOperator: "in" },
    userIds: { type: "array", oneOf: ["userId"], filterOperator: "in" },
    failuresAtLeast: { type: "integer", oneOf: ["failures"], filterOperator: ">=" }
  }
});

/**
 * A person's notification settings, one row for each person who changed theirs: the kinds they turned off
 * (comma-separated), whether a notification shows its text, and quiet hours ("HH:MM" to "HH:MM" in their time zone).
 */
const pushSettingsResource = defineTableResource({
  name: "pushSettings",
  tableName: "push_settings",
  ownership: "user",
  foreignKeys: [{ columns: ["userId"], referencedTableName: "users" }],
  schema: {
    userId: { type: "id", required: true, search: true },
    kindsOff: { type: "string", maxLength: 2000, defaultTo: "" },
    showText: { type: "boolean", defaultTo: true },
    quietFrom: { type: "string", nullable: true, maxLength: 5 },
    quietTo: { type: "string", nullable: true, maxLength: 5 },
    timeZone: { type: "string", nullable: true, maxLength: 64 },
    createdAt: dateTime,
    updatedAt: dateTime
  },
  searchSchema: {
    userIds: { type: "array", oneOf: ["userId"], filterOperator: "in" }
  }
});

/**
 * When each kind's sender may send again after its service answered "slow down": one row per kind (webpush, apns or
 * fcm), shared by every server of the app. Only this package's system context reaches it.
 */
const pushPauseResource = defineTableResource({
  name: "pushPauses",
  tableName: "push_pauses",
  ownership: "system",
  schema: {
    kind: { type: "string", required: true, maxLength: 16, search: true },
    pausedUntil: { ...dateTime, required: true },
    createdAt: dateTime,
    updatedAt: dateTime
  },
  searchSchema: {
    pausedBefore: { type: "dateTime", actualField: "pausedUntil", filterOperator: "<" }
  }
});

export { pushDeviceResource, pushPauseResource, pushSettingsResource };
