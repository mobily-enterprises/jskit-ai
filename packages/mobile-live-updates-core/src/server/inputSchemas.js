import { createSchema } from "json-rest-schema";
import { deepFreeze } from "@jskit-ai/kernel/shared/support/deepFreeze";

const VERSION = "^\\d+(?:\\.\\d+){0,3}$";
// A channel's name: production, beta, or another short lowercase name.
const CHANNEL = "^[a-z][a-z0-9-]{0,31}$";
// A bundle zip of up to 40 MB, as base64.
const MAX_ZIP_BASE64 = Math.ceil((40 * 1024 * 1024) / 3) * 4;

const channelField = { type: "string", required: true, pattern: CHANNEL };
const versionField = { type: "string", required: true, pattern: VERSION, maxLength: 64 };

const currentInput = deepFreeze({
  schema: createSchema({
    platform: { type: "string", required: true, enum: ["ios", "android"] },
    nativeVersion: versionField,
    bundleVersion: { type: "string", required: false, pattern: `(?:${VERSION})|^$`, maxLength: 64 },
    channel: channelField
  }),
  mode: "create"
});

const publishInput = deepFreeze({
  schema: createSchema({
    channel: channelField,
    manifest: { type: "object", required: true },
    signature: { type: "string", required: true, minLength: 1, maxLength: 200 },
    zip: { type: "string", required: true, minLength: 1, maxLength: MAX_ZIP_BASE64 }
  }),
  mode: "create"
});

const versionInput = deepFreeze({ schema: createSchema({ channel: channelField, version: versionField }), mode: "create" });
const channelInput = deepFreeze({ schema: createSchema({ channel: channelField }), mode: "create" });
const pauseInput = deepFreeze({
  schema: createSchema({ channel: channelField, paused: { type: "boolean", required: true, strictBoolean: true } }),
  mode: "create"
});
const statusInput = deepFreeze({
  schema: createSchema({ channel: channelField, after: { type: "string", required: false, maxLength: 500 } }),
  mode: "create"
});
const reportInput = deepFreeze({
  schema: createSchema({
    id: { type: "id", required: true },
    outcome: { type: "string", required: true, enum: ["applied", "failed"] }
  }),
  mode: "create"
});

export { channelInput, currentInput, pauseInput, publishInput, reportInput, statusInput, versionInput };
