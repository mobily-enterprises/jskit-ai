import { defineTableResource } from "@jskit-ai/resource-core/shared/tableResource";

const dateTime = Object.freeze({ type: "dateTime", storage: { writeSerializer: "datetime-utc" } });

/**
 * The live bundles published for the app: one row per version and channel, with its signed manifest, where its zip is
 * stored, whether it is still offered (`active`) or was withdrawn, and what devices reported after applying it. The
 * version and native range are also kept as keys that sort like versions (bundleManifest.js's versionKey), which the
 * "what is current" query compares. Only this package's system context reaches it.
 */
const mobileBundleResource = defineTableResource({
  name: "mobileBundles",
  tableName: "mobile_bundles",
  ownership: "system",
  schema: {
    channel: { type: "string", required: true, maxLength: 32, search: true },
    version: { type: "string", required: true, maxLength: 64, search: true },
    versionKey: { type: "string", required: true, maxLength: 64, search: true, sortable: true },
    minNativeVersion: { type: "string", required: true, maxLength: 64 },
    minNativeKey: { type: "string", required: true, maxLength: 64, search: true },
    maxNativeVersion: { type: "string", maxLength: 64, defaultTo: "" },
    maxNativeKey: { type: "string", required: true, maxLength: 64, search: true },
    sha256: { type: "string", required: true, maxLength: 64 },
    size: { type: "integer", required: true },
    nativeFingerprint: { type: "string", required: true, maxLength: 4000 },
    manifest: { type: "string", required: true, maxLength: 8000 },
    signature: { type: "string", required: true, maxLength: 200 },
    storageKey: { type: "string", required: true, maxLength: 255 },
    status: { type: "string", required: true, maxLength: 16, search: true },
    applied: { type: "integer", defaultTo: 0 },
    failures: { type: "integer", defaultTo: 0 },
    createdAt: { ...dateTime, search: true, sortable: true },
    updatedAt: dateTime
  },
  searchSchema: {
    ids: { type: "array", oneOf: ["id"], filterOperator: "in" },
    versionAtMost: { type: "string", oneOf: ["versionKey"], filterOperator: "<=" },
    minNativeAtMost: { type: "string", oneOf: ["minNativeKey"], filterOperator: "<=" },
    maxNativeAtLeast: { type: "string", oneOf: ["maxNativeKey"], filterOperator: ">=" }
  }
});

/** A channel's settings, one row for each channel an operator pinned or paused: the version it offers, or new ones held. */
const mobileBundleChannelResource = defineTableResource({
  name: "mobileBundleChannels",
  tableName: "mobile_bundle_channels",
  ownership: "system",
  schema: {
    channel: { type: "string", required: true, maxLength: 32, search: true },
    pinnedVersion: { type: "string", maxLength: 64, defaultTo: "" },
    paused: { type: "boolean", defaultTo: false },
    createdAt: dateTime,
    updatedAt: dateTime
  }
});

export { mobileBundleChannelResource, mobileBundleResource };
