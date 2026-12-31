import {
  isRecord,
  normalizeAction,
  normalizeAdditionalActions,
  normalizeChannel,
  normalizeErrorIntent,
  normalizeNonNegativeInteger,
  normalizeSeverity,
  normalizeText
} from "./normalize.js";
import { createListenerSubscription } from "@jskit-ai/kernel/shared/support/listenerSet";
import { createDefaultErrorPolicy } from "./policy.js";
import { showsOnFields } from "./presentation.js";
import { useJskitText } from "../i18n.js";

const { t } = useJskitText();

function freezeParams(params) {
  return Object.freeze(isRecord(params) ? { ...params } : {});
}

// The server code and the client messageCode travel with the message, each
// from the event when it names one and otherwise from its cause, so the error
// host can show the message in the user's language.
function messageCodeFields(source = {}, fallback = {}) {
  const codeSource = source.code ? source : fallback;
  const messageCodeSource = source.messageCode ? source : fallback;
  return {
    code: normalizeText(codeSource?.code),
    params: freezeParams(codeSource?.params),
    messageCode: normalizeText(messageCodeSource?.messageCode),
    messageParams: freezeParams(messageCodeSource?.messageParams)
  };
}

function normalizeErrorEvent(rawEvent = {}) {
  const source = isRecord(rawEvent) ? rawEvent : { message: rawEvent };
  const cause = source.cause !== undefined ? source.cause : source.error;

  const statusCandidate = Number(
    source.status || source.statusCode || cause?.status || cause?.statusCode || 0
  );
  const status = Number.isFinite(statusCandidate) ? Math.trunc(statusCandidate) : 0;

  // The event's own field errors, otherwise its cause's: a server refusal's details.fieldErrors, or a client check's.
  const fieldErrorsSource = [source, source.details, cause, cause?.details]
    .find((candidate) => isRecord(candidate?.fieldErrors));
  const fieldErrors = fieldErrorsSource ? Object.freeze({ ...fieldErrorsSource.fieldErrors }) : null;
  // The fields whose error the screen shows beside them.
  const fieldsShown = Array.isArray(source.fieldsShown)
    ? Object.freeze(source.fieldsShown.map((field) => normalizeText(field)).filter(Boolean))
    : null;

  const details = isRecord(source.details) ? Object.freeze({ ...source.details }) : null;

  const userMessage = normalizeText(source.userMessage);
  const runtimeMessage = normalizeText(source.message || cause?.message);

  return Object.freeze({
    ...messageCodeFields(source, isRecord(cause) ? cause : {}),
    status,
    source: normalizeText(source.source, "app"),
    message: normalizeText(userMessage || runtimeMessage, t("jskit.shell.error.requestFailed")),
    userMessage,
    intent: normalizeErrorIntent(source.intent || source.kind),
    severity: normalizeSeverity(source.severity, "error"),
    channel: normalizeChannel(source.channel),
    presenterId: normalizeText(source.presenterId),
    action: normalizeAction(source.action),
    additionalActions: normalizeAdditionalActions(source.additionalActions),
    persist: typeof source.persist === "boolean" ? source.persist : null,
    blocking: source.blocking === true,
    dedupeKey: normalizeText(source.dedupeKey),
    dedupeWindowMs: normalizeNonNegativeInteger(source.dedupeWindowMs, 0),
    traceId: normalizeText(source.traceId),
    fieldErrors,
    fieldsShown,
    details,
    cause: cause || null,
    timestamp: Number(Date.now())
  });
}

function normalizePolicyDecision(policyDecision = {}, event = {}) {
  const source = isRecord(policyDecision) ? policyDecision : {};
  const channel = normalizeChannel(source.channel || event.channel, "snackbar") || "snackbar";

  return Object.freeze({
    channel,
    presenterId: normalizeText(source.presenterId || event.presenterId),
    message: normalizeText(source.message || event.userMessage || event.message, t("jskit.shell.error.requestFailed")),
    ...messageCodeFields(source, event),
    severity: normalizeSeverity(source.severity || event.severity, "error"),
    action: normalizeAction(source.action || event.action),
    additionalActions: normalizeAdditionalActions(source.additionalActions ?? event.additionalActions),
    persist:
      typeof source.persist === "boolean"
        ? source.persist
        : typeof event.persist === "boolean"
          ? event.persist
          : channel !== "snackbar",
    dedupeKey: normalizeText(source.dedupeKey || event.dedupeKey),
    dedupeWindowMs: normalizeNonNegativeInteger(source.dedupeWindowMs, event.dedupeWindowMs || 0)
  });
}

// A presenter that is limited to some channels, or can take back what it showed, supplies these.
function supportsEveryChannel() {
  return true;
}

function dismissNothing() {
  return 0;
}

function normalizePresenter(source) {
  const id = normalizeText(source.id);
  if (!id) {
    throw new Error("Error presenter requires id.");
  }

  const supports = source.supports || supportsEveryChannel;
  const dismiss = source.dismiss || dismissNothing;
  return Object.freeze({
    id,
    supports: supports.bind(source),
    present: source.present.bind(source),
    dismiss: dismiss.bind(source)
  });
}

/**
 * @param {object} options
 * @param {object[]} [options.presenters]
 * @param {Function} [options.policy]
 * @param {string} [options.defaultPresenterId]
 * @param {string} [options.moduleDefaultPresenterId]
 * @param {import("@jskit-ai/kernel/client/types").ClientLogger} options.logger
 */
function createErrorRuntime({
  presenters = [],
  policy = createDefaultErrorPolicy(),
  defaultPresenterId = "",
  moduleDefaultPresenterId = "",
  logger
}) {
  const byPresenterId = new Map();
  const listeners = new Set();
  const subscribe = createListenerSubscription(listeners);
  // When each dedupe key last presented, kept only while a window could still skip it: keys of errors that have passed
  // go, so the map follows the live errors rather than every error the tab has seen.
  const dedupeWindowByKey = new Map();
  let longestDedupeWindowMs = 0;
  let activePolicy = policy;
  let activeAppDefaultPresenterId = normalizeText(defaultPresenterId);
  const activeModuleDefaultPresenterId = normalizeText(moduleDefaultPresenterId);

  function getPresenterIds() {
    return Object.freeze([...byPresenterId.keys()].sort((left, right) => left.localeCompare(right)));
  }

  function assertPresenterExists(presenterId, label) {
    if (!byPresenterId.has(presenterId)) {
      throw new Error(`${label} presenter "${presenterId}" is not registered.`);
    }
  }

  function resolveDefaultPresenterId() {
    if (activeAppDefaultPresenterId) {
      assertPresenterExists(activeAppDefaultPresenterId, "App default error");
      return activeAppDefaultPresenterId;
    }

    if (activeModuleDefaultPresenterId) {
      assertPresenterExists(activeModuleDefaultPresenterId, "Module default error");
      return activeModuleDefaultPresenterId;
    }

    throw new Error("Error runtime requires app default presenter or module default presenter.");
  }

  function assertBootReady() {
    resolveDefaultPresenterId();
  }

  function registerPresenter(presenter) {
    const normalized = normalizePresenter(presenter);
    if (byPresenterId.has(normalized.id)) {
      throw new Error(`Error presenter "${normalized.id}" is already registered.`);
    }

    byPresenterId.set(normalized.id, normalized);
    return normalized.id;
  }

  function registerPresenters(nextPresenters = []) {
    const source = Array.isArray(nextPresenters) ? nextPresenters : [];
    const ids = [];
    for (const presenter of source) {
      ids.push(registerPresenter(presenter));
    }
    return Object.freeze(ids);
  }

  function setPolicy(nextPolicy) {
    if (typeof nextPolicy !== "function") {
      throw new TypeError("Error policy must be a function.");
    }
    activePolicy = nextPolicy;
  }

  function setAppDefaultPresenterId(nextDefaultPresenterId = "") {
    const normalized = normalizeText(nextDefaultPresenterId);
    if (normalized) {
      assertPresenterExists(normalized, "App default error");
    }

    activeAppDefaultPresenterId = normalized;
    return activeAppDefaultPresenterId;
  }

  function notify(event = {}) {
    const payload = Object.freeze({ ...event });
    for (const listener of listeners) {
      try {
        listener(payload);
      } catch (error) {
        logger.warn(
          {
            error: String(error?.message || error || "unknown error")
          },
          "Error runtime subscriber failed."
        );
      }
    }
  }

  function resolveChannelCompatiblePresenter(channel = "") {
    for (const presenter of byPresenterId.values()) {
      if (presenter.supports(channel)) {
        return presenter;
      }
    }

    return null;
  }

  function resolvePresenterForDecision(decision) {
    const explicitPresenterId = normalizeText(decision.presenterId);
    if (explicitPresenterId) {
      assertPresenterExists(explicitPresenterId, "Policy-selected error");
      return byPresenterId.get(explicitPresenterId);
    }

    const defaultPresenterId = resolveDefaultPresenterId();
    const defaultPresenter = byPresenterId.get(defaultPresenterId);
    if (defaultPresenter.supports(decision.channel)) {
      return defaultPresenter;
    }

    const compatiblePresenter = resolveChannelCompatiblePresenter(decision.channel);
    if (!compatiblePresenter) {
      throw new Error(`No error presenter supports channel "${decision.channel}".`);
    }

    return compatiblePresenter;
  }

  function shouldSkipByDedupe(decision) {
    if (!decision.dedupeKey || decision.dedupeWindowMs < 1) {
      return false;
    }

    const now = Number(Date.now());
    longestDedupeWindowMs = Math.max(longestDedupeWindowMs, decision.dedupeWindowMs);
    for (const [key, timestamp] of dedupeWindowByKey) {
      if (now - timestamp >= longestDedupeWindowMs) {
        dedupeWindowByKey.delete(key);
      }
    }
    const previousTimestamp = Number(dedupeWindowByKey.get(decision.dedupeKey) || 0);
    if (now - previousTimestamp < decision.dedupeWindowMs) {
      return true;
    }

    dedupeWindowByKey.set(decision.dedupeKey, now);
    return false;
  }

  function report(rawEvent = {}, rawContext = {}) {
    const event = normalizeErrorEvent(rawEvent);
    const context = isRecord(rawContext) ? Object.freeze({ ...rawContext }) : Object.freeze({});

    let policyDecision;
    try {
      policyDecision = activePolicy(
        event,
        Object.freeze({
          context,
          runtime: Object.freeze({
            presenterIds: getPresenterIds(),
            appDefaultPresenterId: activeAppDefaultPresenterId,
            moduleDefaultPresenterId: activeModuleDefaultPresenterId
          })
        })
      );
    } catch (error) {
      logger.error(
        {
          source: event.source,
          error: String(error?.message || error || "unknown error")
        },
        "Error policy threw while evaluating error event."
      );
      throw error;
    }

    const decision = normalizePolicyDecision(policyDecision, event);

    if (decision.channel === "silent") {
      const silentResult = Object.freeze({
        event,
        decision,
        skipped: true,
        reason: "silent"
      });
      notify({
        type: "reported.silent",
        result: silentResult
      });
      return silentResult;
    }

    // A refusal its form already shows on every field it refuses is not said again in a snackbar.
    if (decision.channel === "snackbar" && showsOnFields(event)) {
      const shownOnFieldsResult = Object.freeze({
        event,
        decision,
        skipped: true,
        reason: "shown-on-fields"
      });
      notify({
        type: "reported.shownOnFields",
        result: shownOnFieldsResult
      });
      return shownOnFieldsResult;
    }

    if (shouldSkipByDedupe(decision)) {
      const dedupedResult = Object.freeze({
        event,
        decision,
        skipped: true,
        reason: "dedupe"
      });
      notify({
        type: "reported.deduped",
        result: dedupedResult
      });
      return dedupedResult;
    }

    const presenter = resolvePresenterForDecision(decision);
    if (!presenter.supports(decision.channel)) {
      throw new Error(
        `Error presenter "${presenter.id}" does not support channel "${decision.channel}".`
      );
    }

    const payload = Object.freeze({
      ...decision,
      presenterId: presenter.id,
      event,
      context
    });

    const presentationId = normalizeText(presenter.present(payload));

    const result = Object.freeze({
      event,
      decision: Object.freeze({
        ...decision,
        presenterId: presenter.id
      }),
      presentationId,
      skipped: false
    });

    notify({
      type: "reported",
      result
    });

    return result;
  }

  function dismiss(presentationId = "", options = {}) {
    const normalizedPresentationId = normalizeText(presentationId);
    const source = isRecord(options) ? options : {};
    const presenterId = normalizeText(source.presenterId);

    if (presenterId) {
      const presenter = byPresenterId.get(presenterId);
      if (!presenter) {
        return 0;
      }
      return Number(presenter.dismiss(normalizedPresentationId) || 0);
    }

    let total = 0;
    for (const presenter of byPresenterId.values()) {
      total += Number(presenter.dismiss(normalizedPresentationId) || 0);
    }
    return total;
  }

  function configure(options = {}) {
    const source = isRecord(options) ? options : {};

    if (Array.isArray(source.presenters) && source.presenters.length > 0) {
      registerPresenters(source.presenters);
    }

    if (Object.prototype.hasOwnProperty.call(source, "policy")) {
      setPolicy(source.policy);
    }

    if (Object.prototype.hasOwnProperty.call(source, "defaultPresenterId")) {
      setAppDefaultPresenterId(source.defaultPresenterId);
    }

    assertBootReady();

    return getSnapshot();
  }

  function getSnapshot() {
    return Object.freeze({
      presenterIds: getPresenterIds(),
      appDefaultPresenterId: activeAppDefaultPresenterId,
      moduleDefaultPresenterId: activeModuleDefaultPresenterId,
      resolvedDefaultPresenterId: resolveDefaultPresenterId(),
      dedupeKeyCount: dedupeWindowByKey.size
    });
  }

  registerPresenters(presenters);
  assertBootReady();

  return Object.freeze({
    report,
    dismiss,
    configure,
    registerPresenter,
    registerPresenters,
    setPolicy,
    setAppDefaultPresenterId,
    assertBootReady,
    getSnapshot,
    subscribe,
    normalizeErrorEvent
  });
}

export {
  createErrorRuntime,
  normalizeErrorEvent
};
