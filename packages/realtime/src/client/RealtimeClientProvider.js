import { defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { normalizeObject, normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { createProviderLogger } from "@jskit-ai/kernel/shared/support/providerLogger";
import { getClientAppConfig, resolveClientBootstrapDebugEnabled, resolveMobileConfig } from "@jskit-ai/kernel/client";
import RealtimeConnectionIndicator from "./components/RealtimeConnectionIndicator.js";
import { REALTIME_SOCKET_KEY } from "./composables/useRealtimeEvent.js";
import { createSocketIoClient, disconnectSocketIoClient } from "./runtime.js";
import { attachSocketConnectionRecovery } from "./connectionRecovery.js";
import { SERVED_CLIENT_BUILD_EVENT } from "../shared/servedClientBuild.js";

function skipReconnectPreparation() {}

function noHandshakeAuth() {
  return {};
}

/**
 * @param {object} [capabilities]
 * @param {import("@jskit-ai/kernel/client/types").ClientEnv} [capabilities.env]
 * @param {import("./types.js").RealtimeMobile | null} [capabilities.mobile]
 */
function resolveRealtimeClientConfig({ env = {}, mobile = null } = {}) {
  const appConfig = normalizeObject(getClientAppConfig());
  const realtime = normalizeObject(appConfig.realtime);
  const realtimeClient = normalizeObject(appConfig.realtimeClient);
  const mobileConfig = resolveMobileConfig({ mobile: normalizeObject(appConfig.mobile) });
  const url = normalizeText(
    realtimeClient.url || (mobileConfig.enabled === true && mobile?.adapter?.available === true ? mobileConfig.apiBaseUrl : "")
  );
  const options = normalizeObject(realtimeClient.options);
  const explicitDebugEnabled =
    typeof realtimeClient.debug === "boolean"
      ? realtimeClient.debug
      : typeof realtime.debug === "boolean"
        ? realtime.debug
        : undefined;
  const hasRealtimeDebugEnvOverride = Object.hasOwn(normalizeObject(env), "VITE_REALTIME_DEBUG");
  const debugEnabled = hasRealtimeDebugEnvOverride
    ? resolveClientBootstrapDebugEnabled({
        env,
        debugEnabled: undefined,
        debugEnvKey: "VITE_REALTIME_DEBUG"
      })
    : resolveClientBootstrapDebugEnabled({
        env,
        debugEnabled: explicitDebugEnabled,
        debugEnvKey: "VITE_REALTIME_DEBUG"
      });

  return Object.freeze({
    url,
    options,
    debugEnabled
  });
}

/**
 * @param {object} options
 * @param {import("./types.js").RealtimeClientConfig} options.config
 * @param {import("@jskit-ai/kernel/client/types").ClientLogger} options.logger
 * @returns {import("./types.js").RealtimeClient}
 */
function createRealtimeClient({ config, logger: appLogger }) {
  const logger = createProviderLogger(appLogger, {
    debugEnabled: config.debugEnabled
  });
  let handshakeAuth = noHandshakeAuth;
  const socket = createSocketIoClient({
    url: config.url,
    // Socket.IO asks for the handshake's auth on every connection and reconnection, so each gets a fresh ticket.
    options: {
      ...config.options,
      auth: (send) => {
        Promise.resolve()
          .then(() => handshakeAuth())
          .then((auth) => send(auth || {}), () => send({}));
      }
    }
  });
  const servedClientBuild = trackServedClientBuild(socket, logger);
  const detach = [];
  let initialized = false;
  let beforeReconnect = skipReconnectPreparation;

  /** @param {import("@jskit-ai/kernel/client/types").ClientVueApp} vueApp */
  function initialize(vueApp) {
    if (initialized) {
      return;
    }
    initialized = true;

    detach.push(attachSocketConnectionRecovery(socket, { prepareReconnect: () => beforeReconnect() }));
    const onConnect = () => logger.debug({ socketConnected: true }, "Realtime client socket connected.");
    const onDisconnect = (reason) =>
      logger.debug(
        { socketConnected: false, reason: String(reason || "") },
        "Realtime client socket disconnected."
      );
    const onConnectError = (error) =>
      logger.warn(
        { error: String(error?.message || error || "unknown error") },
        "Realtime client socket connect error."
      );

    socket.on("connect", onConnect);
    socket.on("disconnect", onDisconnect);
    socket.on("connect_error", onConnectError);
    detach.push(() => {
      socket.off("connect", onConnect);
      socket.off("disconnect", onDisconnect);
      socket.off("connect_error", onConnectError);
    });

    if (config.debugEnabled === true) {
      const onAny = (eventName, payload) =>
        logger.debug(
          {
            event: String(eventName || ""),
            payloadScope: payload?.scope || null,
            payloadEntityId: payload?.entityId || null
          },
          "Realtime client received socket event."
        );
      socket.onAny(onAny);
      detach.push(() => socket.offAny(onAny));
    }

    vueApp.provide(REALTIME_SOCKET_KEY, socket);
  }

  function dispose() {
    for (const release of detach.splice(0, detach.length)) {
      try {
        release();
      } catch {}
    }
    servedClientBuild.dispose();
    disconnectSocketIoClient(socket);
    initialized = false;
  }

  /**
   * The step to run before recovery reconnects after the server refused or dropped the socket, such as auth refreshing
   * the session.
   * @param {() => unknown} prepare
   */
  function setBeforeReconnect(prepare) {
    beforeReconnect = prepare;
    return () => {
      if (beforeReconnect === prepare) beforeReconnect = skipReconnectPreparation;
    };
  }

  /**
   * What each handshake sends as its auth, asked for on every connection, such as auth's ticket inside an app, whose
   * socket carries no cookies; returns the function that removes it.
   * @param {() => object | Promise<object>} provide
   */
  function setHandshakeAuth(provide) {
    handshakeAuth = provide;
    return () => {
      if (handshakeAuth === provide) handshakeAuth = noHandshakeAuth;
    };
  }

  return Object.freeze({
    config,
    dispose,
    initialize,
    onServedClientBuild: servedClientBuild.subscribe,
    setBeforeReconnect,
    setHandshakeAuth,
    socket
  });
}

/**
 * The server names the client build it serves on every connection. Listening from the socket's creation keeps the first
 * announcement even when it arrives before anything subscribes; a subscriber receives the latest one at once.
 * @param {import("./types.js").RealtimeSocket} socket
 * @param {ReturnType<typeof createProviderLogger>} logger
 */
function trackServedClientBuild(socket, logger) {
  const listeners = new Set();
  let buildId = "";

  function notify(listener) {
    try {
      listener(buildId);
    } catch (error) {
      logger.warn({ error: String(error?.message || error) }, "Served client build listener failed.");
    }
  }

  function onServedClientBuild(payload) {
    buildId = normalizeText(payload?.buildId);
    if (buildId) {
      for (const listener of [...listeners]) notify(listener);
    }
  }

  socket.on(SERVED_CLIENT_BUILD_EVENT, onServedClientBuild);
  return Object.freeze({
    /** @param {(buildId: string) => void} listener */
    subscribe(listener) {
      listeners.add(listener);
      if (buildId) notify(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      socket.off(SERVED_CLIENT_BUILD_EVENT, onServedClientBuild);
      listeners.clear();
    }
  });
}

const RealtimeClientProvider = defineProvider({
  id: "runtime.realtime.client",
  requires: {
    components: "client.components",
    env: "client.env",
    logger: "client.logger",
    vueApp: "client.vue"
  },
  optional: {
    mobile: "client.mobile"
  },
  provides: {
    realtime: "client.realtime"
  },
  /**
   * @param {object} capabilities
   * @param {import("@jskit-ai/kernel/client/types").ClientComponents} capabilities.components
   * @param {import("@jskit-ai/kernel/client/types").ClientEnv} capabilities.env
   * @param {import("@jskit-ai/kernel/client/types").ClientLogger} capabilities.logger
   * @param {import("./types.js").RealtimeMobile | null} capabilities.mobile
   */
  setup({ components, env, logger, mobile }) {
    components.register("realtime.web.connection.indicator", RealtimeConnectionIndicator);
    return {
      realtime: createRealtimeClient({
        config: resolveRealtimeClientConfig({ env, mobile }),
        logger
      })
    };
  },
  /**
   * @param {{ vueApp: import("@jskit-ai/kernel/client/types").ClientVueApp }} capabilities
   * @param {{ outputs: { realtime: import("./types.js").RealtimeClient } }} lifecycle
   */
  boot({ vueApp }, { outputs }) {
    outputs.realtime.initialize(vueApp);
  },
  /**
   * @param {unknown} _dependencies
   * @param {{ outputs: { realtime: import("./types.js").RealtimeClient } }} lifecycle
   */
  shutdown(_dependencies, { outputs }) {
    outputs.realtime.dispose();
  }
});

export { RealtimeClientProvider, resolveRealtimeClientConfig };
