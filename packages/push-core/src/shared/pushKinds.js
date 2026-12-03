// What a device is reached through, and what the application's notifications are about.

/** The services a device registers with: a browser's web push, Apple's APNs, Google's FCM. */
const PUSH_DEVICE_KINDS = Object.freeze(["webpush", "apns", "fcm"]);

/** An APNs token belongs to Apple's sandbox (an app built by Xcode for development) or to production. */
const APNS_ENVIRONMENTS = Object.freeze(["sandbox", "production"]);

/** A notification kind the application declares, such as "message" or "mention": what a person turns on or off. */
const PUSH_KIND_PATTERN = "^[a-z][a-z0-9-]{0,39}$";

/** How many devices one person keeps; registering one more forgets the oldest. */
const PUSH_DEVICES_PER_USER = 20;

export { APNS_ENVIRONMENTS, PUSH_DEVICES_PER_USER, PUSH_DEVICE_KINDS, PUSH_KIND_PATTERN };
