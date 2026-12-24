// A handler that shapes the request or answers failures supplies these; every other handler has them too.
function contributeNoBootstrapRequest() {
  return {};
}

function ignoreBootstrapError() {}

// A handler that cannot run is refused as it registers, so bootstrap never applies part of a payload and then stops.
function optionalHandlerFunction(entry, handlerId, name, fallback) {
  if (entry[name] === undefined || entry[name] === null) {
    return fallback;
  }
  // readable-check: allow method-probe - input validation: an application registers the handler, and an optional hook it supplies must be a function
  if (typeof entry[name] !== "function") {
    throw new TypeError(`Bootstrap payload handler "${handlerId}": ${name} must be a function.`);
  }
  return entry[name];
}

function normalizeBootstrapPayloadHandler(entry) {
  if (typeof entry === "function") {
    const handlerId = String(entry.name || "").trim();
    if (!handlerId) {
      throw new TypeError(
        "Bootstrap payload handler functions are named by their function name, and this one is unnamed: " +
          "pass { handlerId, applyBootstrapPayload } instead."
      );
    }
    return Object.freeze({
      handlerId,
      order: 0,
      applyBootstrapPayload: entry,
      resolveBootstrapRequest: contributeNoBootstrapRequest,
      handleBootstrapError: ignoreBootstrapError
    });
  }

  const handlerId = String(entry?.handlerId || "").trim();
  if (!handlerId) {
    throw new TypeError("Bootstrap payload handlers require handlerId.");
  }
  // readable-check: allow method-probe - input validation: an application registers the handler, which must offer applyBootstrapPayload
  if (typeof entry.applyBootstrapPayload !== "function") {
    throw new TypeError(`Bootstrap payload handler "${handlerId}" needs an applyBootstrapPayload function.`);
  }

  return Object.freeze({
    ...entry,
    handlerId,
    order: Number.isFinite(entry.order) ? Number(entry.order) : 0,
    resolveBootstrapRequest: optionalHandlerFunction(entry, handlerId, "resolveBootstrapRequest", contributeNoBootstrapRequest),
    handleBootstrapError: optionalHandlerFunction(entry, handlerId, "handleBootstrapError", ignoreBootstrapError)
  });
}

function createBootstrapPayloadHandlerRegistry() {
  const handlers = new Map();

  function register(entry) {
    const handler = normalizeBootstrapPayloadHandler(entry);
    if (handlers.has(handler.handlerId)) {
      throw new Error(`Bootstrap payload handler "${handler.handlerId}" is duplicated.`);
    }
    handlers.set(handler.handlerId, handler);
    return api;
  }

  function list() {
    return Object.freeze(
      [...handlers.values()].sort((left, right) => {
        if (left.order !== right.order) {
          return left.order - right.order;
        }
        return left.handlerId.localeCompare(right.handlerId);
      })
    );
  }

  const api = Object.freeze({ register, list });
  return api;
}

export {
  createBootstrapPayloadHandlerRegistry,
  normalizeBootstrapPayloadHandler
};
