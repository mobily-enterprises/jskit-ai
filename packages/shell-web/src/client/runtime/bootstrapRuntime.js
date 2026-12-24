import { appFetch } from "@jskit-ai/http-runtime/client";
import { normalizeObject } from "@jskit-ai/kernel/shared/support/normalize";
import { BOOTSTRAP_PATH } from "@jskit-ai/kernel/shared/surface/paths";
import { useJskitText } from "../i18n.js";

const { t } = useJskitText();

function buildBootstrapUrl({ path = BOOTSTRAP_PATH, query = {} } = {}) {
  const normalizedPath = String(path || BOOTSTRAP_PATH).trim() || BOOTSTRAP_PATH;
  const params = new URLSearchParams();

  for (const [key, value] of Object.entries(normalizeObject(query))) {
    const normalizedKey = String(key || "").trim();
    const normalizedValue = String(value || "").trim();
    if (!normalizedKey || !normalizedValue) {
      continue;
    }
    params.set(normalizedKey, normalizedValue);
  }

  const queryString = params.toString();
  return queryString ? `${normalizedPath}?${queryString}` : normalizedPath;
}

function normalizeBootstrapResponseError(response, url) {
  const error = new Error(`Bootstrap payload request failed with status ${response.status}.`);
  error.statusCode = Number(response.status || 0);
  error.url = url;
  return error;
}

/**
 * @param {object} options
 * @param {import("../types.js").BootstrapPayloadHandlerRegistry} options.handlers
 * @param {import("../types.js").WebPlacementRuntime} options.placementRuntime
 * @param {import("../types.js").ShellRequestRecoveryRuntime} options.requestRecoveryRuntime
 * @param {import("@jskit-ai/kernel/client/types").ClientRouter} options.router
 * @param {import("@jskit-ai/kernel/client/types").ClientLogger} options.logger
 * @param {typeof fetch} [options.fetchImplementation]
 * @param {string} [options.bootstrapPath]
 */
function createShellBootstrapRuntime({
  handlers,
  placementRuntime,
  requestRecoveryRuntime,
  router,
  logger,
  fetchImplementation = appFetch,
  bootstrapPath = BOOTSTRAP_PATH
}) {
  let initialized = false;
  let runningRefresh = null;
  let pendingRefresh = null;

  async function resolveBootstrapRequest(reason = "manual") {
    const payloadHandlers = handlers.list();
    let request = {
      path: bootstrapPath,
      query: {},
      meta: {}
    };

    for (const handler of payloadHandlers) {
      const contribution = normalizeObject(
        await handler.resolveBootstrapRequest({
          router,
          placementRuntime,
          reason,
          request: Object.freeze({
            path: request.path,
            query: Object.freeze({ ...request.query }),
            meta: Object.freeze({ ...request.meta })
          })
        })
      );

      request = {
        path: String(contribution.path || request.path || bootstrapPath).trim() || bootstrapPath,
        query: {
          ...request.query,
          ...normalizeObject(contribution.query)
        },
        meta: {
          ...request.meta,
          ...normalizeObject(contribution.meta)
        }
      };
    }

    return Object.freeze({
      path: request.path,
      query: Object.freeze({ ...request.query }),
      meta: Object.freeze({ ...request.meta })
    });
  }

  async function applyBootstrapPayload(payload, reason = "manual", request = Object.freeze({})) {
    const payloadHandlers = handlers.list();
    const source = `shell-web.bootstrap.${String(reason || "manual").trim() || "manual"}`;

    for (const handler of payloadHandlers) {
      await handler.applyBootstrapPayload({
        router,
        placementRuntime,
        payload,
        request,
        reason,
        source
      });
    }

    return payload;
  }

  async function applyBootstrapError(error, reason = "manual", request = Object.freeze({})) {
    const payloadHandlers = handlers.list();
    const source = `shell-web.bootstrap.${String(reason || "manual").trim() || "manual"}`;

    for (const handler of payloadHandlers) {
      await handler.handleBootstrapError({
        router,
        placementRuntime,
        error,
        request,
        reason,
        source
      });
    }
  }

  async function performRefresh(reason = "manual") {
    let request = Object.freeze({ path: bootstrapPath, query: Object.freeze({}), meta: Object.freeze({}) });

    try {
      request = await resolveBootstrapRequest(reason);
      const url = buildBootstrapUrl(request);
      const response = await fetchImplementation(url, {
        method: "GET",
        credentials: "include",
        headers: {
          accept: "application/json"
        }
      });

      if (!response.ok) {
        throw normalizeBootstrapResponseError(response, url);
      }

      const payload = await response.json();
      return Object.freeze({
        ok: true,
        payload: await applyBootstrapPayload(payload, reason, request)
      });
    } catch (error) {
      await applyBootstrapError(error, reason, request);
      const presented = requestRecoveryRuntime.report(error, {
        label: t("jskit.shell.recovery.appDataLabel"),
        retry: () => refresh(reason),
        source: "shell-web.bootstrap",
        dedupeKey: `shell-web.bootstrap.${String(reason || "manual").trim() || "manual"}.request-failed`
      });
      logger.warn(
        {
          reason,
          error: String(error?.message || error || "unknown error")
        },
        "shell-web bootstrap refresh failed."
      );
      return Object.freeze({
        ok: false,
        payload: null,
        error,
        presented: Boolean(presented)
      });
    }
  }

  function startRefresh(reason) {
    runningRefresh = performRefresh(reason).finally(() => {
      runningRefresh = null;
    });
    return runningRefresh;
  }

  // One refresh runs and at most one waits: everyone asking while one waits
  // shares it, since it resolves its request only when it starts. It resolves
  // { ok: true, payload } once the payload is applied, or { ok: false, error,
  // presented } when the read failed, `presented` saying whether request
  // recovery already showed the person the failure.
  function refreshWithOutcome(reason = "manual") {
    if (pendingRefresh) {
      return pendingRefresh;
    }
    if (!runningRefresh) {
      return startRefresh(reason);
    }
    pendingRefresh = runningRefresh.catch(() => null).then(() => {
      pendingRefresh = null;
      return startRefresh(reason);
    });
    return pendingRefresh;
  }

  // The applied payload, or null when the read failed.
  async function refresh(reason = "manual") {
    const outcome = await refreshWithOutcome(reason);
    return outcome.ok ? outcome.payload : null;
  }

  async function initialize() {
    if (initialized) {
      return null;
    }
    initialized = true;
    return refresh("init");
  }

  return Object.freeze({
    initialize,
    refresh,
    refreshWithOutcome
  });
}

export { createShellBootstrapRuntime };
