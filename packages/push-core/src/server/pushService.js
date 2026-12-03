import { resolveActorId } from "@jskit-ai/kernel/server/actions/actionContributorHelpers";
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { logSideEffect } from "@jskit-ai/kernel/server/runtime/appEnvironment";
import { PUSH_DEVICES_PER_USER, PUSH_KIND_PATTERN } from "../shared/pushKinds.js";
import { inQuietHours } from "./pushSettings.js";
import { isPushServiceEndpoint } from "./senders/webPush.js";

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
 * @param {import("./types.js").PushSenders} dependencies.senders Each kind's sender, null when not configured.
 * @param {string} dependencies.vapidPublicKey The key a browser subscribes with; "" without web push.
 * @param {"development" | "test" | "staging" | "production"} dependencies.environment
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 * @param {object} dependencies.systemOptions The handle options of the system context sends and device moves use.
 * @param {() => number} dependencies.now
 * @param {() => void} dependencies.close Closes the senders' connections.
 */
function createPush({ devices, settings, senders, vapidPublicKey, environment, logger, systemOptions, now, close }) {
  const pausedUntil = new Map();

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
      return deviceOf(await devices.update(existing.id, anotherPerson ? { ...fields, userId } : fields, systemOptions));
    }
    const mine = await devices.listMine(options);
    await devices.removeIds(mine.slice(PUSH_DEVICES_PER_USER - 1).map((device) => device.id), options);
    return deviceOf(await devices.create({ kind: input.kind, token: input.token, ...fields }, options));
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
    return settings.saveMine({
      kindsOff: [...new Set(input.kindsOff)],
      showText: input.showText,
      quietFrom: input.quietFrom || null,
      quietTo: input.quietTo || null,
      timeZone: input.timeZone || null
    }, options);
  }

  /**
   * Sends one notification to every device of these people, except where they turned its kind off or are in quiet
   * hours; a person who hides text gets the title alone. Statements stay a few whatever the number of devices.
   * @param {import("./types.js").PushNotification} notification
   */
  async function send(notification) {
    const { userIds, kind, title } = notification;
    if (!Array.isArray(userIds) || !KIND.test(String(kind)) || !String(title || "").trim()) {
      throw new TypeError("push.send needs userIds (an array), a kind such as \"message\" and a title.");
    }
    const ids = [...new Set(userIds.map(String))];
    const [all, settingsFor] = await Promise.all([
      devices.listForUsers(ids, systemOptions),
      settings.readForUsers(ids, systemOptions)
    ]);
    const at = new Date(now());
    const targets = all.filter((device) => {
      const own = settingsFor(device.userId);
      return !own.kindsOff.includes(kind) && !inQuietHours(own, at);
    });
    const skipped = all.length - targets.length;
    if (environment !== "production") {
      logSideEffect(logger, environment, {
        kind: "push notification",
        summary: `the "${kind}" notification "${title}" to ${targets.length} device(s)`,
        details: { notificationKind: kind, title, userIds: ids, devices: targets.length }
      });
      return Object.freeze({ devices: all.length, sent: 0, gone: 0, failed: 0, skipped, logged: targets.length });
    }
    const outcomes = await sendAll(targets, (device) => messageFor(notification, settingsFor(device.userId)));
    return recordOutcomes(targets, outcomes, all.length, skipped);
  }

  async function sendAll(targets, messageOf) {
    const outcomes = new Array(targets.length);
    for (let start = 0; start < targets.length; start += SEND_CONCURRENCY) {
      const batch = targets.slice(start, start + SEND_CONCURRENCY);
      const answered = await Promise.all(batch.map((device) => sendOne(device, messageOf(device))));
      answered.forEach((outcome, index) => {
        outcomes[start + index] = outcome;
      });
    }
    return outcomes;
  }

  async function sendOne(device, message) {
    const sender = senders[device.kind];
    if (!sender) return { status: "unconfigured" };
    if ((pausedUntil.get(device.kind) || 0) > now()) return { status: "throttled" };
    try {
      const outcome = await sender.send(device, message);
      if (outcome.status === "throttled") pausedUntil.set(device.kind, now() + outcome.retryAfterMs);
      return outcome;
    } catch (error) {
      logger.warn({ error: String(error?.message || error), kind: device.kind }, "A push notification could not be sent.");
      return { status: "failed" };
    }
  }

  // Writes only to the devices whose state changed: gone, failing, or answering again after failing.
  async function recordOutcomes(targets, outcomes, total, skipped) {
    const sent = [];
    const recovered = [];
    const gone = [];
    const failuresByCount = new Map();
    targets.forEach((device, index) => {
      const { status } = outcomes[index];
      if (status === "sent") sent.push(device.id);
      if (status === "sent" && Number(device.failures || 0) > 0) recovered.push(device.id);
      if (status === "gone") gone.push(device.id);
      if (status === "failed") {
        const failures = Number(device.failures || 0) + 1;
        if (failures >= MAX_FAILURES) gone.push(device.id);
        else failuresByCount.set(failures, [...(failuresByCount.get(failures) || []), device.id]);
      }
    });
    await devices.clearFailures(recovered, systemOptions);
    await devices.removeIds(gone, systemOptions);
    await devices.setFailures(failuresByCount, systemOptions);
    const failed = [...failuresByCount.values()].reduce((count, ids) => count + ids.length, 0);
    return Object.freeze({ devices: total, sent: sent.length, gone: gone.length, failed, skipped, logged: 0 });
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

  return Object.freeze({ readOverview, registerDevice, forgetDevice, removeDevice, updateSettings, send, updateLiveActivity, forgetAccount, close });
}

/** @param {Record<string, any>} device */
function deviceOf(device) {
  return Object.freeze({ id: device.id, kind: device.kind, label: device.label || "", environment: device.environment || "" });
}

/**
 * The message a device gets: the notification's fields, its text left out for a person who hides it.
 * @param {import("./types.js").PushNotification} notification
 * @param {{ showText: boolean }} own
 */
function messageFor({ kind, title, body, url, data, actions, badge, group, category, channel }, own) {
  const message = { kind, title, body: own.showText ? body || "" : "", url, data, actions, badge, group, category, channel };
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
