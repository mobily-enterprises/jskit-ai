import { createSchema } from "json-rest-schema";
import { deepFreeze } from "@jskit-ai/kernel/shared/support/deepFreeze";
import { APNS_ENVIRONMENTS, PUSH_DEVICE_KINDS, PUSH_KIND_PATTERN } from "../shared/pushKinds.js";

const TIME_OF_DAY = "^(?:[01][0-9]|2[0-3]):[0-5][0-9]$";
// One line, no control characters.
const ONE_LINE = "^[^\\u0000-\\u001f\\u007f]*$";

const overviewInput = deepFreeze({ schema: createSchema({}), mode: "replace" });

const registerDeviceInput = deepFreeze({
  schema: createSchema({
    kind: { type: "string", required: true, enum: [...PUSH_DEVICE_KINDS] },
    token: { type: "string", required: true, minLength: 1, maxLength: 4096 },
    p256dh: { type: "string", required: false, minLength: 1, maxLength: 255 },
    auth: { type: "string", required: false, minLength: 1, maxLength: 255 },
    appId: { type: "string", required: false, minLength: 1, maxLength: 255 },
    environment: { type: "string", required: false, enum: [...APNS_ENVIRONMENTS] },
    label: { type: "string", required: false, maxLength: 120, pattern: ONE_LINE }
  }),
  mode: "create"
});

const forgetDeviceInput = deepFreeze({
  schema: createSchema({
    kind: { type: "string", required: true, enum: [...PUSH_DEVICE_KINDS] },
    token: { type: "string", required: true, minLength: 1, maxLength: 4096 }
  }),
  mode: "create"
});

const removeDeviceInput = deepFreeze({
  schema: createSchema({
    id: { type: "id", required: true }
  }),
  mode: "create"
});

const updateSettingsInput = deepFreeze({
  schema: createSchema({
    kindsOff: { type: "array", required: true, maxItems: 50, items: { type: "string", pattern: PUSH_KIND_PATTERN } },
    showText: { type: "boolean", required: true, strictBoolean: true },
    quietFrom: { type: "string", required: false, nullable: true, pattern: TIME_OF_DAY },
    quietTo: { type: "string", required: false, nullable: true, pattern: TIME_OF_DAY },
    timeZone: { type: "string", required: false, nullable: true, maxLength: 64 }
  }),
  mode: "create"
});

export { forgetDeviceInput, overviewInput, registerDeviceInput, removeDeviceInput, updateSettingsInput };
