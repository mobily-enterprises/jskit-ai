// The types of the `push.core` capability.

/** @typedef {ReturnType<typeof import("./pushService.js").createPush>} Push */

/**
 * One notification for `push.send` (or one of `push.sendEach`'s): the people it is for and what it says. `kind` is one the application declares
 * (`config.push.kinds`), which people turn on or off; `url` is the app's own page a tap opens; `actions` are the
 * buttons a browser shows; `category` names an action set the app's iOS and Android projects declare; `group` threads
 * notifications together (iOS thread id, Android tag, web push topic); `channel` is the Android channel; `badge` is the
 * count the app's icon shows; `hiddenBody` is sent in place of `body` to a person who hides message text ("New
 * message"), who otherwise gets the title alone.
 * @typedef {object} PushNotification
 * @property {ReadonlyArray<string>} userIds
 * @property {string} kind
 * @property {string} title
 * @property {string} [body]
 * @property {string} [hiddenBody]
 * @property {string} [url]
 * @property {Record<string, unknown>} [data]
 * @property {ReadonlyArray<{ action: string, title: string }>} [actions]
 * @property {number} [badge]
 * @property {string} [group]
 * @property {string} [category]
 * @property {string} [channel]
 */

/** @typedef {Omit<PushNotification, "userIds" | "hiddenBody">} PushMessage What one device is sent. */

/**
 * @typedef {object} PushSender
 * @property {(device: Record<string, any>, message: PushMessage) => Promise<{ status: string, retryAfterMs?: number }>} send
 */

/** @typedef {{ webpush: PushSender | null, apns: PushSender | null, fcm: PushSender | null }} PushSenders */

/**
 * @typedef {object} PushDeviceInput
 * @property {"webpush" | "apns" | "fcm"} kind
 * @property {string} token A browser's endpoint, or an app's APNs or FCM token.
 * @property {string} [p256dh]
 * @property {string} [auth]
 * @property {string} [appId]
 * @property {"sandbox" | "production"} [environment]
 * @property {string} [label]
 */

/**
 * @typedef {object} PushSettingsInput
 * @property {string[]} kindsOff
 * @property {boolean} showText
 * @property {string | null} [quietFrom]
 * @property {string | null} [quietTo]
 * @property {string | null} [timeZone]
 */

export {};
