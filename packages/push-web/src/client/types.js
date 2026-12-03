// The types of push-web's `client.push` capability.

/** @typedef {ReturnType<typeof import("./PushClientProvider.js").createPushClient>} PushClient */

/**
 * What the server registers for this device.
 * @typedef {{ kind: "webpush" | "apns" | "fcm", token: string, p256dh?: string, auth?: string, appId?: string, environment?: "sandbox" | "production" }} PushDeviceRegistration
 */

/**
 * A tapped notification: the app's page it names (`url`), the button tapped (`action`, "" for the notification
 * itself), the text a reply typed (`input`) and the notification's data.
 * @typedef {{ url: string, action: string, input: string, data: Record<string, unknown> }} PushTap
 */

/**
 * The part of @capacitor/push-notifications push-web calls.
 * @typedef {object} PushNotificationsPlugin
 * @property {() => Promise<{ receive: string }>} checkPermissions
 * @property {() => Promise<{ receive: string }>} requestPermissions
 * @property {() => Promise<void>} register
 * @property {() => Promise<void>} unregister
 * @property {(channel: object) => Promise<void>} createChannel
 * @property {(event: string, listener: (value: any) => void) => Promise<{ remove: () => Promise<void> }>} addListener
 */

/**
 * The part of the optional `client.mobile` capability push-web uses.
 * @typedef {object} PushMobile
 * @property {{ native: boolean, platform: "web" | "ios" | "android" }} appShell
 * @property {<T>(name: string) => T | null} nativePlugin A device plugin the app installed, by its native name.
 * @property {{ appId: string }} config The app's config.mobile.
 */

export {};
