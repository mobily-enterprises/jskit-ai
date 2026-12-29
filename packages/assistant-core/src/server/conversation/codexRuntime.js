import { fileURLToPath } from "node:url";
import path from "node:path";
import WebSocket from "ws";
import { setTimeout as delay } from "node:timers/promises";
import { normalizePositiveInteger } from "@jskit-ai/kernel/shared/support/normalize";
import { CodexAppServerJsonRpcClient, socketPathFromCodexAppServerEndpoint } from "./codexClient.js";
import { normalizeNullableText } from "./normalize.js";
import {
  CODEX_APP_SERVER_DEFAULT_ENVIRONMENT, CODEX_APP_SERVER_ENDPOINT_STATUS,
  CODEX_APP_SERVER_LIVENESS_TIMEOUT_MS, CODEX_APP_SERVER_METADATA_SCHEMA_VERSION, CODEX_APP_SERVER_PROCESS_STATE, CODEX_APP_SERVER_PROVIDER_ID, CODEX_APP_SERVER_READY_TIMEOUT_MS,
  CODEX_APP_SERVER_RUNTIME_STATUS, CODEX_APP_SERVER_TRANSPORT, codexAppServerLivenessTimeoutMs,
  codexAppServerTerminalEnvHash, codexHistoryAdapterUrlIsValid, ensureWritablePrivateDirectory, fileExists,
  normalizeCodexAppServerMetadata, readCodexAppServerMetadata, writeCodexAppServerMetadata
} from "./codexProcess.js";
import { createCodexAppServerRuntimeStop } from "./codexRuntimeStop.js";
import { createCodexAppServerProcessStart } from "./codexRuntimeStart.js";

/**
 * The host's process facility. Managed hosts add prepare to the local one.
 * @typedef {object} CodexRuntimeExecution
 * @property {(request: object) => Promise<object>} run
 * @property {(executionId: string, options: object) => Promise<object>} stop
 * @property {() => Promise<void>} [prepare]
 */

// Removed options, each with why: those of the cross-process proof, which a Codex app-server that lives and ends with
// the server that started it never needs, and the Helper execution mode, whose separate helper runtime scoped turns
// replaced. By where a host passed them: the runtime's execution and configuration, the provider's options and
// parameters (which reach every runtime call), the options of each runtime call, and the started runtime a failed
// start's cleanup gets. Each throws instead of being ignored.
const CROSS_PROCESS_REMOVED = "a Codex app-server ends with its server";
const HELPER_MODE_REMOVED = "Codex helpers run as scoped turns (`runScopedTurn`) on the interactive app-server";
const REMOVED_CODEX_RUNTIME_CALL_OPTIONS = Object.freeze({
  processIdentityInspector: CROSS_PROCESS_REMOVED,
  signalProcessGroup: CROSS_PROCESS_REMOVED,
  verifyOwnerScope: CROSS_PROCESS_REMOVED,
  processGroupIsAlive: CROSS_PROCESS_REMOVED,
  executionMode: HELPER_MODE_REMOVED
});
const REMOVED_CODEX_RUNTIME_OPTIONS = Object.freeze({
  execution: Object.freeze({
    stopOwned: CROSS_PROCESS_REMOVED, authoritative: CROSS_PROCESS_REMOVED, processGroupIsAlive: CROSS_PROCESS_REMOVED
  }),
  configuration: Object.freeze({ commandHashEnvironmentName: CROSS_PROCESS_REMOVED }),
  provider: Object.freeze({ executionMode: HELPER_MODE_REMOVED }),
  parameters: REMOVED_CODEX_RUNTIME_CALL_OPTIONS,
  ensure: REMOVED_CODEX_RUNTIME_CALL_OPTIONS,
  start: REMOVED_CODEX_RUNTIME_CALL_OPTIONS,
  stop: REMOVED_CODEX_RUNTIME_CALL_OPTIONS,
  isLive: REMOVED_CODEX_RUNTIME_CALL_OPTIONS,
  cleanupFailedStart: REMOVED_CODEX_RUNTIME_CALL_OPTIONS,
  started: Object.freeze({ helper: HELPER_MODE_REMOVED })
});
const CODEX_RUNTIME_OPTION_PLACES = Object.freeze({
  execution: "runtime execution",
  configuration: "runtime configuration",
  provider: "Codex provider options",
  parameters: "runtime parameters",
  started: "started runtime given to `cleanupFailedStart`"
});

/**
 * Throws a TypeError naming the first removed option `options` still has, why it was removed and where to remove it.
 * @param {"execution" | "configuration" | "provider" | "parameters" | "ensure" | "start" | "stop" | "isLive" |
 *   "cleanupFailedStart" | "started"} where what of the runtime's `options` are: its execution or configuration, the
 *   provider's options or parameters, the options of one call, or the started runtime `cleanupFailedStart` gets
 * @param {object} [options]
 */
export function assertNoRemovedCodexRuntimeOptions(where, options) {
  const removed = REMOVED_CODEX_RUNTIME_OPTIONS[where];
  const key = Object.keys(removed).find((name) => Object.hasOwn(options ?? {}, name));
  if (key) {
    const place = CODEX_RUNTIME_OPTION_PLACES[where] || `runtime \`${where}\` options`;
    throw new TypeError(`\`${key}\` was removed: ${removed[key]}; remove it from the ${place} (see the assistant-core CHANGELOG).`);
  }
}

/**
 * The host's account facility for one native runtime.
 * @typedef {object} CodexRuntimeCredentials
 * @property {(options: object) => Promise<string>} identity
 * @property {(options: object) => Promise<string>} generation
 * @property {(captured: string) => Promise<void>} assertCurrent
 * @property {(output: string) => void} observeFailure
 */

/**
 * What the process start reads from the runtime configuration.
 * @typedef {object} CodexRuntimeSettings
 * @property {string | undefined} commandHookCommand
 * @property {string | undefined} readHookCommand the host's PostToolUse hook command, given every shell command's output
 * @property {string} errorPrefix
 * @property {string} modelCatalogEnvironmentName
 * @property {string} processLabel
 * @property {string} processPath
 * @property {string} runtimeTokenEnvironmentName
 * @property {string} socketPathHelp
 * @property {string | null} umask
 */

// One ensure or stop at a time per runtime directory, across every runtime in this process, in the order they were
// asked for: a second would race the first for the same socket and runtime.json.
// readable-check: allow no-process-state - per-process: one operation at a time per runtime directory's socket on this machine
const codexAppServerRuntimeQueues = new Map();

// The runtime token of each app-server this process started, by runtime directory: only these are ever reused. Any
// other runtime.json is an earlier server's, whose app-server is stopped before a new one starts.
// readable-check: allow no-process-state - per-process: an app-server lives and ends with the server process that started it
const startedCodexAppServerRuntimes = new Map();

/** Runs `operation` once every operation queued before it on `runtimeDir` has settled, whatever their outcome. */
function inCodexAppServerRuntimeQueue(runtimeDir, operation) {
  const previous = codexAppServerRuntimeQueues.get(runtimeDir) ?? Promise.resolve();
  const current = previous.then(operation);
  const settled = current.then(() => {}, () => {});
  codexAppServerRuntimeQueues.set(runtimeDir, settled);
  settled.then(() => {
    if (codexAppServerRuntimeQueues.get(runtimeDir) === settled) codexAppServerRuntimeQueues.delete(runtimeDir);
  });
  return current;
}

// The pause between a starting app-server's checks: its socket file, then a probe of a socket not yet answering.
const CODEX_APP_SERVER_READY_POLL_MS = 100;

/**
 * Whether a starting Codex app-server answers before the deadline: its socket file appears, then `probe(remainingMs)`
 * finds it responsive. A socket that exists but refuses or drops a connection (bound and not yet listening, a window a
 * busy host stretches) is probed again after a short pause, until the server answers or the deadline passes.
 * @param {string} socketPath
 * @param {{ timeoutMs: number, probe: (remainingMs: number) => Promise<string>, pollMs?: number }} options `pollMs`,
 *   the pause between checks (100 ms), is shorter only in tests that start many app-servers.
 * @returns {Promise<boolean>}
 */
export async function waitForCodexAppServerEndpoint(socketPath, { timeoutMs, probe, pollMs }) {
  const pauseMs = normalizePositiveInteger(pollMs, { fallback: CODEX_APP_SERVER_READY_POLL_MS });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fileExists(socketPath) &&
      await probe(Math.max(1, deadline - Date.now())) === CODEX_APP_SERVER_ENDPOINT_STATUS.RESPONSIVE) {
      return true;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return false;
    }
    await delay(Math.min(pauseMs, remainingMs));
  }
}

/**
 * The production shared runtime: one process owner per stable runtime directory.
 * Execution and credential facilities retain host policy; threads do not own this process.
 * @param {object} dependencies
 * @param {CodexRuntimeExecution} dependencies.execution
 * @param {CodexRuntimeCredentials} dependencies.credentials
 * @param {object} [dependencies.configuration]
 */
export function createCodexAppServerRuntime({ execution, credentials, configuration = {} }) {
  assertNoRemovedCodexRuntimeOptions("execution", execution);
  assertNoRemovedCodexRuntimeOptions("configuration", configuration);
  const {
    clientInfo = { name: "jskit", title: "JSKIT", version: "0.1.0" },
    commandHookCommand,
    readHookCommand,
    errorPrefix = "",
    modelCatalogEnvironmentName = CODEX_APP_SERVER_DEFAULT_ENVIRONMENT.modelCatalogSource,
    processLabel = "jskit-codex-app-server",
    processPath = fileURLToPath(new URL("./codexProcessLeader.js", import.meta.url)),
    runtimeTokenEnvironmentName = CODEX_APP_SERVER_DEFAULT_ENVIRONMENT.runtimeToken,
    socketPathHelp = "Configure a shorter host runtime directory.",
    umask = "0007"
  } = configuration;
  const runtimeStop = createCodexAppServerRuntimeStop({
    execution,
    runtimeQueue: inCodexAppServerRuntimeQueue,
    startedRuntimes: startedCodexAppServerRuntimes,
    endpointStatus: codexAppServerEndpointStatus,
    errorPrefix
  });
  const processStart = createCodexAppServerProcessStart({
    execution,
    credentials,
    runtimeStop,
    codexAppServerEndpointStatus,
    waitForCodexAppServer,
    settings: {
      commandHookCommand,
      readHookCommand,
      errorPrefix,
      modelCatalogEnvironmentName,
      processLabel,
      processPath,
      runtimeTokenEnvironmentName,
      socketPathHelp,
      umask
    }
  });

  function codexAppServerMetadataIsWellFormed(metadata = {}, options = {}) {
    const expectedAttachmentHostRoot = options.compatibility.attachmentHostRoot;
    const expectedAccountIdentitySignature = normalizeNullableText(options.accountIdentitySignature);
    const expectedToolHomeSource = normalizeNullableText(options.toolHomeSource);
    const expectedTerminalEnvHash = codexAppServerTerminalEnvHash(options.terminalEnv);
    const expectedRuntimesHash = options.compatibility.runtimesHash;
    const expectedExecutionContextHash = options.compatibility.executionContextHash;
    return Boolean(
      metadata.schemaVersion === CODEX_APP_SERVER_METADATA_SCHEMA_VERSION &&
      metadata.accountIdentitySignature === expectedAccountIdentitySignature &&
      metadata.attachmentHostRoot === expectedAttachmentHostRoot &&
      metadata.authStateSignature &&
      metadata.executionId &&
      metadata.executionContextHash === expectedExecutionContextHash &&
      metadata.processCwd &&
      runtimeStop.processMetadataIsIdentifiable(metadata) &&
      metadata.processState === CODEX_APP_SERVER_PROCESS_STATE.RUNNING &&
      codexHistoryAdapterUrlIsValid(metadata.historyAdapterBaseUrl, metadata.runtimeToken) &&
      metadata.provider === CODEX_APP_SERVER_PROVIDER_ID &&
      metadata.runtimesHash === expectedRuntimesHash &&
      metadata.terminalEnvHash === expectedTerminalEnvHash &&
      metadata.toolHomeSource === expectedToolHomeSource &&
      metadata.transport === CODEX_APP_SERVER_TRANSPORT.UNIX &&
      metadata.endpoint &&
      metadata.socketPath
    );
  }

  async function codexAppServerEndpointStatus(endpoint = "", {
    timeoutMs = CODEX_APP_SERVER_LIVENESS_TIMEOUT_MS,
    WebSocketImpl = WebSocket
  } = {}) {
    const normalizedEndpoint = normalizeNullableText(endpoint);
    const socketPath = socketPathFromCodexAppServerEndpoint(normalizedEndpoint);
    if (!socketPath || !await fileExists(socketPath)) {
      return {
        status: CODEX_APP_SERVER_ENDPOINT_STATUS.MISSING
      };
    }
    const normalizedTimeoutMs = normalizePositiveInteger(timeoutMs, { fallback: CODEX_APP_SERVER_LIVENESS_TIMEOUT_MS });
    return {
      status: await probeCodexAppServer(normalizedEndpoint, normalizedTimeoutMs, WebSocketImpl)
    };
  }

  // One bounded connect-and-initialize handshake: responsive, timeout or unreachable.
  async function probeCodexAppServer(endpoint, timeoutMs, WebSocketImpl) {
    const client = new CodexAppServerJsonRpcClient({
      endpoint,
      requestTimeoutMs: timeoutMs,
      WebSocketImpl
    });
    let timeout = null;
    const probe = (async () => {
      await client.connect();
      await client.initialize({ clientInfo });
      return CODEX_APP_SERVER_ENDPOINT_STATUS.RESPONSIVE;
    })();
    probe.catch(() => null);
    try {
      return await Promise.race([
        probe,
        new Promise((resolve) => {
          timeout = setTimeout(() => resolve(CODEX_APP_SERVER_ENDPOINT_STATUS.TIMEOUT), timeoutMs);
          timeout.unref();
        })
      ]);
    } catch {
      return CODEX_APP_SERVER_ENDPOINT_STATUS.UNREACHABLE;
    } finally {
      clearTimeout(timeout);
      client.close();
    }
  }

  async function codexAppServerMetadataIsLive(metadata = {}, options = {}) {
    assertNoRemovedCodexRuntimeOptions("isLive", options);
    return (await codexAppServerRuntimeStatus(metadata, options)).status === CODEX_APP_SERVER_RUNTIME_STATUS.LIVE;
  }

  async function codexAppServerRuntimeStatus(metadata = {}, options = {}) {
    const normalized = normalizeCodexAppServerMetadata(metadata);
    if (
      runtimeStop.processMetadataIsIdentifiable(normalized) &&
      normalized.processState === CODEX_APP_SERVER_PROCESS_STATE.STOPPED &&
      normalized.processExitVerifiedAt
    ) {
      return {
        metadata: normalized,
        reusable: false,
        status: CODEX_APP_SERVER_RUNTIME_STATUS.EXITED
      };
    }
    if (!runtimeStop.startedHere(normalized, options.runtimeDir) || !codexAppServerMetadataIsWellFormed(normalized, options)) {
      return {
        metadata: normalized,
        reusable: false,
        status: CODEX_APP_SERVER_RUNTIME_STATUS.INCOMPATIBLE
      };
    }
    const authStateSignature = await credentials.generation(options);
    if (normalized.authStateSignature !== authStateSignature) {
      return {
        metadata: normalized,
        reusable: false,
        status: CODEX_APP_SERVER_RUNTIME_STATUS.INCOMPATIBLE
      };
    }
    const endpoint = await codexAppServerEndpointStatus(normalized.endpoint, {
      timeoutMs: codexAppServerLivenessTimeoutMs(options),
      WebSocketImpl: options.WebSocketImpl
    });
    if (endpoint.status === CODEX_APP_SERVER_ENDPOINT_STATUS.RESPONSIVE) {
      return {
        metadata: normalized,
        reusable: true,
        status: CODEX_APP_SERVER_RUNTIME_STATUS.LIVE
      };
    }
    if (endpoint.status === CODEX_APP_SERVER_ENDPOINT_STATUS.MISSING) {
      return {
        metadata: normalized,
        reusable: false,
        status: CODEX_APP_SERVER_RUNTIME_STATUS.MISSING
      };
    }
    if (endpoint.status === CODEX_APP_SERVER_ENDPOINT_STATUS.TIMEOUT) {
      return {
        metadata: normalized,
        reusable: true,
        status: CODEX_APP_SERVER_RUNTIME_STATUS.SUSPECT
      };
    }
    return {
      metadata: normalized,
      reusable: false,
      status: CODEX_APP_SERVER_RUNTIME_STATUS.MISSING
    };
  }

  async function waitForCodexAppServer(endpoint = "", {
    timeoutMs = CODEX_APP_SERVER_READY_TIMEOUT_MS,
    pollMs,
    WebSocketImpl = WebSocket
  } = {}) {
    const socketPath = socketPathFromCodexAppServerEndpoint(endpoint);
    if (!socketPath) {
      return false;
    }
    return await waitForCodexAppServerEndpoint(socketPath, {
      timeoutMs,
      pollMs,
      probe: (remainingMs) => probeCodexAppServer(endpoint, remainingMs, WebSocketImpl)
    });
  }

  async function ensureCodexAppServerRuntime(options = {}) {
    assertNoRemovedCodexRuntimeOptions("ensure", options);
    const runtimeDir = path.resolve(options.runtimeDir);
    // Another caller's failure is its own (its credentials, its options): each queued caller rechecks its own auth and
    // runtime configuration after the one before it.
    return inCodexAppServerRuntimeQueue(runtimeDir, () => prepareCodexAppServerRuntime({ ...options, runtimeDir }));
  }

  // An earlier server's app-server is never reused: the runtime stop retires it (the busy refusal is its own) before
  // one new launch, and a retirement whose stop is not proved refuses the launch.
  async function retireEarlierServerRuntime(runtimeDir, metadata, runtimeOptions) {
    const stopped = await runtimeStop.retireEarlierServer(runtimeDir, metadata, runtimeOptions);
    if (stopped.processExitVerified !== true) {
      const error = new Error(
        `${clientInfo.title} found a Codex app-server an earlier server started and could not prove that its execution was stopped. It refused to start a replacement because two assistant processes could damage the session or worsen resource pressure.`
      );
      error.code = `${errorPrefix}codex_app_server_cleanup_required`;
      error.cleanupRequired = true;
      error.retryable = false;
      throw error;
    }
  }

  async function prepareCodexAppServerRuntime(options) {
    const { runtimeDir } = options;
    const [accountIdentitySignature, authStateSignature] = await Promise.all([
      credentials.identity(options),
      credentials.generation(options)
    ]);
    const runtimeOptions = {
      ...options,
      accountIdentitySignature,
      authStateSignature
    };
    const { runtimeMetadataWriter = writeCodexAppServerMetadata } = options;
    await ensureWritablePrivateDirectory(runtimeDir);

    // The runtime queue keeps every other ensure and stop on this directory out until this one settles.
    const existing = await readCodexAppServerMetadata(runtimeDir);
    const earlierServer = existing && !runtimeStop.startedHere(existing, runtimeDir);
    const existingStatus = existing && !earlierServer ? await codexAppServerRuntimeStatus(existing, runtimeOptions) : null;
    if (existingStatus?.reusable) {
      return {
        ...existingStatus.metadata,
        reused: true,
        runtimeStatus: existingStatus.status
      };
    }

    // readable-check: allow optional-call - optional operation: managed execution hosts add prepare; the local one has none
    await execution.prepare?.();
    let socketOwnerDrained = false;
    if (earlierServer) {
      await retireEarlierServerRuntime(runtimeDir, existing, runtimeOptions);
      socketOwnerDrained = true;
    } else if (existing) {
      const stopped = await runtimeStop.stopProcess(runtimeDir, runtimeOptions);
      if (stopped.processExitVerified !== true) {
        const error = new Error(
          `${clientInfo.title} found an earlier Codex app-server but could not prove that its owned execution was stopped. It refused to start a replacement because two assistant processes could damage the session or worsen resource pressure.`
        );
        error.code = `${errorPrefix}codex_app_server_process_identity_unverified`;
        error.cleanupRequired = true;
        error.retryable = false;
        throw error;
      }
      socketOwnerDrained = true;
    }

    const started = await processStart.start({
      ...runtimeOptions,
      runtimeDir,
      socketOwnerDrained
    });
    try {
      await credentials.assertCurrent(started.authStateSignature, runtimeOptions);
      await runtimeMetadataWriter(runtimeDir, started);
      await credentials.assertCurrent(started.authStateSignature, runtimeOptions);
    } catch (error) {
      const cleanup = await runtimeStop.cleanupFailedStart(runtimeDir, {
        executionId: started.executionId,
        pid: started.pid,
        runtimeToken: started.runtimeToken
      }, runtimeOptions);
      const failure = new Error("Codex app-server runtime could not be published safely.", { cause: error });
      failure.code = cleanup.cleanupFailed
        ? `${errorPrefix}codex_app_server_cleanup_required`
        : (error?.code || `${errorPrefix}codex_app_server_metadata_failed`);
      failure.cleanupRequired = cleanup.cleanupFailed;
      failure.retryable = false;
      throw failure;
    }
    startedCodexAppServerRuntimes.set(runtimeDir, started.runtimeToken);
    return {
      ...started,
      reused: false
    };
  }

  // The public start, stop and failed-start cleanup; the runtime's own ensure passes options it has already checked.
  async function startCodexAppServerRuntime(options) {
    assertNoRemovedCodexRuntimeOptions("start", options);
    return processStart.start(options);
  }

  async function stopCodexAppServerRuntime(options) {
    assertNoRemovedCodexRuntimeOptions("stop", options);
    return runtimeStop.stopRuntime(options);
  }

  async function cleanupFailedCodexAppServerStart(runtimeDir, started, options) {
    assertNoRemovedCodexRuntimeOptions("cleanupFailedStart", options);
    assertNoRemovedCodexRuntimeOptions("started", started);
    return runtimeStop.cleanupFailedStart(runtimeDir, started, options);
  }

  return Object.freeze({
    ensure: ensureCodexAppServerRuntime,
    start: startCodexAppServerRuntime,
    stop: stopCodexAppServerRuntime,
    isLive: codexAppServerMetadataIsLive,
    cleanupFailedStart: cleanupFailedCodexAppServerStart
  });
}
