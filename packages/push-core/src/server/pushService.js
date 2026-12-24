import { resolveActorId } from "@jskit-ai/kernel/server/actions/actionContributorHelpers";
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { logSideEffect } from "@jskit-ai/kernel/server/runtime/appEnvironment";
import { PUSH_DEVICES_PER_USER, PUSH_KIND_PATTERN } from "../shared/pushKinds.js";
import { PUSH_KINDS_OFF_LENGTH, inQuietHours } from "./pushSettings.js";
import { isPushServiceEndpoint } from "./senders/pushServiceEndpoint.js";

// Devices sent to at once, and the consecutive failures after which a device is forgotten.
const SEND_CONCURRENCY = 10;
const MAX_FAILURES = 5;
const KIND = new RegExp(PUSH_KIND_PATTERN, "u");

/**
 * Notifications to people's devices: the devices they register, their settings, and one `send` that reaches every
 * device of the people it names through the sender of its kind. Outside production a send is logged, never sent.
 * @param {object} dependencies
 * @param {ReturnType<typeof import("./deviceRegistry.js").createDeviceRegistry>} dependencies.devices
 * @param {ReturnType<typeof import("./pushSettings.js").createPushSettings>} dependencies.settings
 * @param {ReturnType<typeof import("./pushPauses.js").createPushPauses>} dependencies.pauses
 * @param {import("./types.js").PushSenders} dependencies.senders Each kind's sender, null when not configured.
 * @param {string} dependencies.vapidPublicKey The key a browser subscribes with; "" without web push.
 * @param {"development" | "test" | "staging" | "production"} dependencies.environment
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 * @param {object} dependencies.systemOptions The handle options of the system context sends and device moves use.
 * @param {() => number} dependencies.now
 * @param {() => void} dependencies.close Closes the senders' connections.
 */
function createPush({ devices, settings, pauses, senders, vapidPublicKey, environment, logger, systemOptions, now, close }) {

  /** What the account settings show: the public key, the kinds the server sends to, the devices and the settings. */
  async function readOverview(options) {
    const [mine, own] = await Promise.all([devices.listMine(options), settings.readMine(options)]);
    return Object.freeze({
      publicKey: vapidPublicKey,
      configured: Object.freeze({ webpush: Boolean(senders.webpush), apns: Boolean(senders.apns), fcm: Boolean(senders.fcm) }),
      devices: Object.freeze(mine.map((device) => Object.freeze({
        id: device.id,
        kind: device.kind,
        label: device.label || "",
        environment: device.environment || "",
        // The same hash push_devices keys a device by, so a page can tell which listed device is its own
        // (push-web's isCurrent); the token itself never leaves the server.
        tokenHash: device.tokenHash,
        createdAt: device.createdAt,
        lastSeenAt: device.lastSeenAt || null
      }))),
      settings: own
    });
  }

  /**
   * Registers the caller's device, again or for the first time. A token another person registered moves to the caller,
   * as when someone else signs in on that phone; a browser subscription moves only with its own keys, or it is 409.
   * @param {import("./types.js").PushDeviceInput} input
   */
  async function registerDevice(input, options) {
    const userId = resolveActorId(options.context);
    if (input.kind === "webpush") {
      if (!isPushServiceEndpoint(input.token)) {
        throw new AppError(400, "This browser's notification service isn't one this app sends to. Try another browser.", { code: "push.device.endpointRefused" });
      }
      if (!input.p256dh || !input.auth) {
        throw new AppError(400, "This browser's notification subscription is incomplete. Turn notifications off and on again.", { code: "push.device.keysRequired" });
      }
    }
    const seenAt = new Date(now()).toISOString();
    const fields = {
      p256dh: input.p256dh || null,
      auth: input.auth || null,
      appId: input.appId || null,
      environment: input.kind === "apns" ? input.environment || "production" : null,
      label: input.label || null,
      lastSeenAt: seenAt,
      failures: 0
    };
    const existing = await devices.findByToken(input.kind, input.token, systemOptions);
    if (existing) {
      const anotherPerson = String(existing.userId) !== String(userId);
      if (anotherPerson && input.kind === "webpush" && (existing.p256dh !== input.p256dh || existing.auth !== input.auth)) {
        throw new AppError(409, "Another account gets notifications in this browser. Sign in as that account and turn them off here, then try again.", { code: "push.device.taken" });
      }
      if (!anotherPerson) return deviceOf(await devices.update(existing.id, fields, systemOptions));
    }
    // A device new to the caller, created or moved from another person, makes room first: the caller keeps at most
    // PUSH_DEVICES_PER_USER, the oldest going.
    const mine = await devices.listMine(options);
    await devices.removeIds(mine.slice(PUSH_DEVICES_PER_USER - 1).map((device) => device.id), options);
    return deviceOf(existing
      ? await devices.update(existing.id, { ...fields, userId }, systemOptions)
      : await devices.create({ kind: input.kind, token: input.token, ...fields }, options));
  }

  /** Forgets the caller's device by its token, as sign-out does on that device. */
  async function forgetDevice({ kind, token }, options) {
    await devices.forgetMine(kind, token, options);
    return Object.freeze({ ok: true });
  }

  /** Removes one of the caller's devices, from the settings' list. */
  async function removeDevice({ id }, options) {
    await devices.remove(id, options);
    return Object.freeze({ ok: true });
  }

  /** @param {import("./types.js").PushSettingsInput} input */
  async function updateSettings(input, options) {
    if (Boolean(input.quietFrom) !== Boolean(input.quietTo)) {
      // The refusal names the empty end, so the person sees it beside that field.
      const details = input.quietFrom
        ? { fieldErrors: { quietTo: "Choose when quiet hours end." }, fieldErrorCodes: { quietTo: { code: "push.settings.quietToRequired", params: {} } } }
        : { fieldErrors: { quietFrom: "Choose when quiet hours start." }, fieldErrorCodes: { quietFrom: { code: "push.settings.quietFromRequired", params: {} } } };
      throw new AppError(400, "Quiet hours need both a start and an end.", { code: "push.settings.quietHoursIncomplete", details });
    }
    if (input.timeZone && !validTimeZone(input.timeZone)) {
      throw new AppError(400, "This device's time zone isn't one the server knows, so quiet hours can't be saved. Leave quiet hours empty, or change the device's time zone.", { code: "push.settings.timeZoneInvalid" });
    }
    const kindsOff = [...new Set(input.kindsOff)];
    if (kindsOff.join(",").length > PUSH_KINDS_OFF_LENGTH) {
      throw new AppError(400, "Too many notification kinds are turned off to save. Turn some back on.", {
        code: "push.settings.kindsOffTooLong",
        details: {
          fieldErrors: { kindsOff: "Too many notification kinds are turned off to save. Turn some back on." },
          fieldErrorCodes: { kindsOff: { code: "push.settings.kindsOffTooLong", params: {} } }
        }
      });
    }
    return settings.saveMine({
      kindsOff,
      showText: input.showText,
      quietFrom: input.quietFrom || null,
      quietTo: input.quietTo || null,
      timeZone: input.timeZone || null
    }, options);
  }

  /**
   * Sends one notification to every device of these people, except where they turned its kind off or are in quiet
   * hours; a person who hides text gets the title alone, or its `hiddenBody`. Statements stay a few whatever the number
   * of devices.
   * @param {import("./types.js").PushNotification} notification
   */
  async function send(notification) {
    return sendNotifications([notification], "push.send");
  }

  /**
   * Sends several notifications at once, each to its own people with its own title, url, group and badge, as `send`
   * does each: every person's devices and settings are read in one statement each, whatever the number of
   * notifications. It answers the summed outcome. A device several of them reach keeps one state: gone if any was
   * gone, else sent if any was sent, else one more failure.
   * @param {readonly import("./types.js").PushNotification[]} notifications
   */
  async function sendEach(notifications) {
    if (!Array.isArray(notifications)) throw new TypeError("push.sendEach needs an array of notifications, each as push.send takes one.");
    return sendNotifications(notifications, "push.sendEach");
  }

  async function sendNotifications(notifications, call) {
    for (const { userIds, kind, title } of notifications) {
      if (!Array.isArray(userIds) || !KIND.test(String(kind)) || !String(title || "").trim()) {
        throw new TypeError(`${call} needs userIds (an array), a kind such as "message" and a title.`);
      }
    }
    const people = notifications.map((notification) => [...new Set(notification.userIds.map(String))]);
    const ids = [...new Set(people.flat())];
    const [all, settingsFor] = await Promise.all([
      ids.length ? devices.listForUsers(ids, systemOptions) : [],
      settings.readForUsers(ids, systemOptions)
    ]);
    const devicesOf = Map.groupBy(all, (device) => String(device.userId));
    const at = new Date(now());
    const deliveries = [];
    let reached = 0;
    let skipped = 0;
    notifications.forEach((notification, index) => {
      for (const device of people[index].flatMap((userId) => devicesOf.get(userId) || [])) {
        reached += 1;
        const own = settingsFor(device.userId);
        if (own.kindsOff.includes(notification.kind) || inQuietHours(own, at)) skipped += 1;
        else deliveries.push({ device, message: messageFor(notification, own) });
      }
    });
    if (environment !== "production") {
      const [first] = notifications;
      logSideEffect(logger, environment, {
        kind: "push notification",
        summary: notifications.length === 1
          ? `the "${first.kind}" notification "${first.title}" to ${deliveries.length} device(s)`
          : `${notifications.length} notifications to ${deliveries.length} device(s)`,
        details: notifications.length === 1
          ? { notificationKind: first.kind, title: first.title, userIds: people[0], devices: deliveries.length }
          : { notifications: notifications.length, userIds: ids, devices: deliveries.length }
      });
      return Object.freeze({ devices: reached, sent: 0, gone: 0, failed: 0, skipped, logged: deliveries.length });
    }
    const outcomes = deliveries.length ? await sendAll(deliveries) : [];
    return recordOutcomes(deliveries, outcomes, reached, skipped);
  }

  // Sends every delivery, except of a kind whose service asked any server of the app to slow down and whose wait has
  // not ended (push_pauses); a wait heard here is written there for every server.
  async function sendAll(deliveries) {
    const pausedUntil = await pauses.read(systemOptions);
    const heard = new Map();
    const outcomes = new Array(deliveries.length);
    for (let start = 0; start < deliveries.length; start += SEND_CONCURRENCY) {
      const batch = deliveries.slice(start, start + SEND_CONCURRENCY);
      const answered = await Promise.all(batch.map(({ device, message }) => sendOne(device, message, pausedUntil, heard)));
      answered.forEach((outcome, index) => {
        outcomes[start + index] = outcome;
      });
    }
    await pauses.pause(heard, systemOptions);
    return outcomes;
  }

  async function sendOne(device, message, pausedUntil, heard) {
    const sender = senders[device.kind];
    if (!sender) return { status: "unconfigured" };
    if ((pausedUntil.get(device.kind) || 0) > now()) return { status: "throttled" };
    try {
      const outcome = await sender.send(device, message);
      if (outcome.status === "throttled") {
        const until = now() + outcome.retryAfterMs;
        pausedUntil.set(device.kind, until);
        heard.set(device.kind, Math.max(heard.get(device.kind) || 0, until));
      }
      return outcome;
    } catch (error) {
      logger.warn({ error: String(error?.message || error), kind: device.kind }, "A push notification could not be sent.");
      return { status: "failed" };
    }
  }

  // The state a device keeps after its deliveries: gone if any was gone, else sent if any was sent, else failed if any
  // failed; other outcomes (unconfigured, throttled) change nothing.
  const STATE_ORDER = Object.freeze(["gone", "sent", "failed"]);

  // Writes only to the devices whose state changed: gone, failing, or answering again after failing. `sent` counts
  // deliveries; `gone` and `failed` count devices, each once.
  async function recordOutcomes(deliveries, outcomes, total, skipped) {
    const stateOf = new Map();
    let sent = 0;
    deliveries.forEach(({ device }, index) => {
      const { status } = outcomes[index];
      if (status === "sent") sent += 1;
      const rank = STATE_ORDER.indexOf(status);
      const kept = stateOf.get(device.id);
      if (rank >= 0 && (!kept || rank < STATE_ORDER.indexOf(kept.status))) stateOf.set(device.id, { device, status });
    });
    const recovered = [];
    const gone = [];
    const failing = [];
    for (const { device, status } of stateOf.values()) {
      if (status === "sent" && Number(device.failures || 0) > 0) recovered.push(device.id);
      if (status === "gone") gone.push(device.id);
      if (status === "failed") failing.push(device.id);
    }
    await devices.clearFailures(recovered, systemOptions);
    await devices.removeIds(gone, systemOptions);
    const forgotten = await devices.countFailures(failing, MAX_FAILURES, systemOptions);
    return Object.freeze({ devices: total, sent, gone: gone.length + forgotten, failed: failing.length - forgotten, skipped, logged: 0 });
  }

  /**
   * Updates or ends one of the app's iOS Live Activities from the server, with the push token the app sent for it
   * (`mobile.liveActivities.pushTokens()`). Outside production it is logged, never sent.
   * @param {{ token: string, environment?: "sandbox" | "production", event: "update" | "end", data: Record<string, unknown>, alert?: { title: string, body: string }, staleAt?: number, dismissAt?: number }} change
   */
  async function updateLiveActivity({ token, environment: apnsEnvironment = "production", ...change }) {
    if (!String(token || "") || !["update", "end"].includes(change.event) || !change.data || typeof change.data !== "object") {
      throw new TypeError("push.updateLiveActivity needs the activity's token, an event (\"update\" or \"end\") and data.");
    }
    if (apnsEnvironment !== "production" && apnsEnvironment !== "sandbox") throw new TypeError("A Live Activity's environment is sandbox or production.");
    if (environment !== "production") {
      logSideEffect(logger, environment, { kind: "push notification", summary: `the Live Activity ${change.event}`, details: { event: change.event } });
      return Object.freeze({ status: "logged" });
    }
    if (!senders.apns) return Object.freeze({ status: "unconfigured" });
    return senders.apns.sendLiveActivity({ token, environment: apnsEnvironment }, change);
  }

  /**
   * Forgets one person's devices and settings, as users-core's `account.deleting` asks when their account is deleted.
   * @param {{ userId: string }} event
   */
  async function forgetAccount({ userId }) {
    await devices.removeForUser(userId, systemOptions);
    await settings.removeForUser(userId, systemOptions);
  }

  return Object.freeze({
    readOverview,
    registerDevice,
    forgetDevice,
    removeDevice,
    updateSettings,
    send,
    sendEach,
    updateLiveActivity,
    forgetAccount,
    close
  });
}

/** @param {Record<string, any>} device */
function deviceOf(device) {
  return Object.freeze({ id: device.id, kind: device.kind, label: device.label || "", environment: device.environment || "" });
}

/**
 * The message a device gets: the notification's fields, its text left out for a person who hides it, or its
 * `hiddenBody` (such as "New message") in its place.
 * @param {import("./types.js").PushNotification} notification
 * @param {{ showText: boolean }} own
 */
function messageFor({ kind, title, body, hiddenBody, url, data, actions, badge, group, category, channel }, own) {
  const message = { kind, title, body: own.showText ? body || "" : hiddenBody || "", url, data, actions, badge, group, category, channel };
  return Object.fromEntries(Object.entries(message).filter(([, value]) => value !== undefined && value !== ""));
}

function validTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export { createPush };
