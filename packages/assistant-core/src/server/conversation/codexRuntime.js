import { fileURLToPath } from "node:url";
import path from "node:path";
import WebSocket from "ws";
import { setTimeout as delay } from "node:timers/promises";
import { normalizePositiveInteger } from "@jskit-ai/kernel/shared/support/normalize";
import { CodexAppServerJsonRpcClient, socketPathFromCodexAppServerEndpoint } from "./codexClient.js";
import { normalizeNullableText } from "./normalize.js";
import {
  CODEX_APP_SERVER_DEFAULT_ENVIRONMENT, CODEX_APP_SERVER_ENDPOINT_STATUS, CODEX_APP_SERVER_EXECUTION_MODES,
  CODEX_APP_SERVER_LIVENESS_TIMEOUT_MS, CODEX_APP_SERVER_METADATA_SCHEMA_VERSION, CODEX_APP_SERVER_PROCESS_IDENTITY_STATUS,
  CODEX_APP_SERVER_PROCESS_STATE, CODEX_APP_SERVER_PROVIDER_ID, CODEX_APP_SERVER_READY_TIMEOUT_MS,
  CODEX_APP_SERVER_RUNTIME_STATUS, CODEX_APP_SERVER_TRANSPORT, codexAppServerExecutionMode, codexAppServerSocketPath,
  codexAppServerUnixEndpoint,
  codexAppServerHelperWorkspaceDir, codexAppServerIsHelper, codexAppServerLivenessTimeoutMs,
  codexAppServerTerminalEnvHash, codexHistoryAdapterUrlIsValid, ensureWritablePrivateDirectory, fileExists,
  normalizeCodexAppServerMetadata, readCodexAppServerMetadata, writeCodexAppServerMetadata
} from "./codexProcess.js";
import { createCodexAppServerRuntimeStop } from "./codexRuntimeStop.js";
import { createCodexAppServerProcessStart } from "./codexRuntimeStart.js";
import { createConversationProcessIdentity } from "./processIdentity.js";

/**
 * The host's process facility. Managed hosts add prepare, stopOwned and authoritative to the local one.
 * @typedef {object} CodexRuntimeExecution
 * @property {(request: object) => Promise<object>} run
 * @property {(executionId: string, options: object) => Promise<object>} stop
 * @property {(owner: object, options: object) => Promise<object>} [stopOwned]
 * @property {() => Promise<void>} [prepare]
 * @property {boolean} [authoritative]
 */

/** @typedef {ReturnType<typeof createConversationProcessIdentity>} CodexProcessIdentity */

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
 * @property {string} commandHashEnvironmentName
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

/** Whether this process started the app-server `metadata` records in `runtimeDir`. */
function codexAppServerStartedHere(metadata, runtimeDir) {
  const runtimeToken = startedCodexAppServerRuntimes.get(path.resolve(runtimeDir || metadata?.runtimeDir || ""));
  return Boolean(runtimeToken) && metadata?.processIdentity?.runtimeToken === runtimeToken;
}

// The process identity a runtime caller's own liveness check reports for the process group.
function codexAppServerLivenessIdentity(pid, alive) {
  return {
    processGroupIds: alive ? [pid] : [],
    status: alive ? CODEX_APP_SERVER_PROCESS_IDENTITY_STATUS.EXACT : CODEX_APP_SERVER_PROCESS_IDENTITY_STATUS.ABSENT
  };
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
  const {
    clientInfo = { name: "jskit", title: "JSKIT", version: "0.1.0" },
    commandHookCommand,
    readHookCommand,
    errorPrefix = "",
    modelCatalogEnvironmentName = CODEX_APP_SERVER_DEFAULT_ENVIRONMENT.modelCatalogSource,
    processLabel = "jskit-codex-app-server",
    processPath = fileURLToPath(new URL("./codexProcessLeader.js", import.meta.url)),
    runtimeTokenEnvironmentName = CODEX_APP_SERVER_DEFAULT_ENVIRONMENT.runtimeToken,
    commandHashEnvironmentName = CODEX_APP_SERVER_DEFAULT_ENVIRONMENT.commandHash,
    socketPathHelp = "Configure a shorter host runtime directory.",
    umask = "0007"
  } = configuration;
  const codexProcessIdentity = createConversationProcessIdentity({
    runtimeTokenEnvironmentName, commandHashEnvironmentName,
    label: "Codex app-server",
    unavailableCode: `${errorPrefix}codex_app_server_process_identity_unavailable`
  });
  const runtimeStop = createCodexAppServerRuntimeStop({
    execution, codexProcessIdentity, errorPrefix,
    runtimeQueue: inCodexAppServerRuntimeQueue,
    startedRuntimes: startedCodexAppServerRuntimes
  });
  const processStart = createCodexAppServerProcessStart({
    execution,
    credentials,
    codexProcessIdentity,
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
      commandHashEnvironmentName,
      socketPathHelp,
      umask
    }
  });

  function codexAppServerMetadataIsWellFormed(metadata = {}, options = {}) {
    const expectedAttachmentHostRoot = options.compatibility.attachmentHostRoot;
    const expectedAccountIdentitySignature = normalizeNullableText(options.accountIdentitySignature);
    const expectedExecutionMode = codexAppServerExecutionMode(options);
    const expectedToolHomeSource = codexAppServerIsHelper(options) ? "" : normalizeNullableText(options.toolHomeSource);
    const expectedTerminalEnvHash = codexAppServerTerminalEnvHash(codexAppServerIsHelper(options) ? {} : options.terminalEnv);
    const expectedRuntimesHash = options.compatibility.runtimesHash;
    const expectedExecutionContextHash = options.compatibility.executionContextHash;
    const expectedHelperProcessCwd = expectedExecutionMode === CODEX_APP_SERVER_EXECUTION_MODES.HELPER
      ? codexAppServerHelperWorkspaceDir(metadata.runtimeDir)
      : "";
    return Boolean(
      metadata.schemaVersion === CODEX_APP_SERVER_METADATA_SCHEMA_VERSION &&
      metadata.accountIdentitySignature === expectedAccountIdentitySignature &&
      metadata.attachmentHostRoot === expectedAttachmentHostRoot &&
      metadata.authStateSignature &&
      metadata.executionId &&
      metadata.executionContextHash === expectedExecutionContextHash &&
      metadata.executionMode === expectedExecutionMode &&
      metadata.processCwd &&
      runtimeStop.processMetadataIsIdentifiable(metadata) &&
      metadata.processState === CODEX_APP_SERVER_PROCESS_STATE.RUNNING &&
      (expectedExecutionMode === CODEX_APP_SERVER_EXECUTION_MODES.HELPER ||
        codexHistoryAdapterUrlIsValid(metadata.historyAdapterBaseUrl, metadata.processIdentity.runtimeToken)) &&
      (!expectedHelperProcessCwd || metadata.processCwd === expectedHelperProcessCwd) &&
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
        replace: true,
        reusable: false,
        status: CODEX_APP_SERVER_RUNTIME_STATUS.EXITED
      };
    }
    if (!codexAppServerStartedHere(normalized, options.runtimeDir) || !codexAppServerMetadataIsWellFormed(normalized, options)) {
      return {
        metadata: normalized,
        replace: true,
        reusable: false,
        status: CODEX_APP_SERVER_RUNTIME_STATUS.INCOMPATIBLE
      };
    }
    const authStateSignature = await credentials.generation(options);
    if (normalized.authStateSignature !== authStateSignature) {
      return {
        metadata: normalized,
        replace: true,
        reusable: false,
        status: CODEX_APP_SERVER_RUNTIME_STATUS.INCOMPATIBLE
      };
    }
    // A runtime caller may check its process group's liveness itself; otherwise the process identity is inspected.
    const processIdentity = options.processGroupIsAlive
      ? codexAppServerLivenessIdentity(normalized.pid, options.processGroupIsAlive(normalized.pid))
      : await runtimeStop.inspectProcessIdentity(normalized, options);
    if (
      processIdentity.status === CODEX_APP_SERVER_PROCESS_IDENTITY_STATUS.ABSENT ||
      processIdentity.status === CODEX_APP_SERVER_PROCESS_IDENTITY_STATUS.MISMATCH
    ) {
      return {
        metadata: normalized,
        replace: true,
        reusable: false,
        status: CODEX_APP_SERVER_RUNTIME_STATUS.EXITED
      };
    }
    // A process table that could not be read leaves the runtime unchecked: reusing it would trust a process no check
    // has seen, and replacing it needs the exit proof the same table gives.
    if (processIdentity.processTableError) {
      return {
        metadata: normalized,
        processTableError: processIdentity.processTableError,
        replace: false,
        reusable: false,
        status: CODEX_APP_SERVER_RUNTIME_STATUS.UNVERIFIED
      };
    }
    // An ambiguous group whose table was read, such as one whose members are still settling, stays in use.
    if (processIdentity.status !== CODEX_APP_SERVER_PROCESS_IDENTITY_STATUS.EXACT) {
      return {
        metadata: normalized,
        replace: false,
        reusable: true,
        status: CODEX_APP_SERVER_RUNTIME_STATUS.SUSPECT
      };
    }
    const endpoint = await codexAppServerEndpointStatus(normalized.endpoint, {
      timeoutMs: codexAppServerLivenessTimeoutMs(options),
      WebSocketImpl: options.WebSocketImpl
    });
    if (endpoint.status === CODEX_APP_SERVER_ENDPOINT_STATUS.RESPONSIVE) {
      return {
        metadata: normalized,
        replace: false,
        reusable: true,
        status: CODEX_APP_SERVER_RUNTIME_STATUS.LIVE
      };
    }
    if (endpoint.status === CODEX_APP_SERVER_ENDPOINT_STATUS.MISSING) {
      return {
        metadata: normalized,
        replace: true,
        reusable: false,
        status: CODEX_APP_SERVER_RUNTIME_STATUS.MISSING
      };
    }
    if (endpoint.status === CODEX_APP_SERVER_ENDPOINT_STATUS.TIMEOUT) {
      return {
        metadata: normalized,
        replace: false,
        reusable: true,
        status: CODEX_APP_SERVER_RUNTIME_STATUS.SUSPECT
      };
    }
    return {
      metadata: normalized,
      replace: true,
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
    const runtimeDir = path.resolve(options.runtimeDir);
    // Another caller's failure is its own (its credentials, its options): each queued caller rechecks its own auth and
    // runtime configuration after the one before it.
    return inCodexAppServerRuntimeQueue(runtimeDir, () => prepareCodexAppServerRuntime({ ...options, runtimeDir }));
  }

  // An earlier server's app-server is never reused: its execution's stop must prove it gone, and its socket must no
  // longer answer, before its files are removed for one new launch.
  async function retireEarlierServerRuntime(runtimeDir, metadata, runtimeOptions) {
    const stopped = await runtimeStop.stopEarlierServer(metadata, runtimeOptions);
    if (stopped.processExitVerified !== true) {
      const error = new Error(
        `${clientInfo.title} found a Codex app-server an earlier server started and could not prove that its execution was stopped. It refused to start a replacement because two assistant processes could damage the session or worsen resource pressure.`
      );
      error.code = `${errorPrefix}codex_app_server_cleanup_required`;
      error.cleanupRequired = true;
      error.retryable = false;
      throw error;
    }
    const endpoint = await codexAppServerEndpointStatus(codexAppServerUnixEndpoint(codexAppServerSocketPath(runtimeDir)), {
      timeoutMs: codexAppServerLivenessTimeoutMs(runtimeOptions),
      WebSocketImpl: runtimeOptions.WebSocketImpl
    });
    if (endpoint.status === CODEX_APP_SERVER_ENDPOINT_STATUS.RESPONSIVE || endpoint.status === CODEX_APP_SERVER_ENDPOINT_STATUS.TIMEOUT) {
      const error = Object.assign(new Error(
        "Codex is still reconnecting: an earlier server's app-server still answers on its socket. Please try again shortly."
      ), { messageCode: "assistant.codex.stillReconnecting", messageParams: {} });
      error.code = `${errorPrefix}codex_app_server_runtime_busy`;
      error.retryable = true;
      throw error;
    }
    await runtimeStop.removeEarlierServerFiles(runtimeDir);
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

    const existing = await readCodexAppServerMetadata(runtimeDir);
    const existingStatus = existing ? await codexAppServerRuntimeStatus(existing, runtimeOptions) : null;
    if (existingStatus?.reusable) {
      return {
        ...existingStatus.metadata,
        reused: true,
        runtimeStatus: existingStatus.status
      };
    }

    const releaseLock = await runtimeStop.acquireRuntimeLock(runtimeDir, runtimeOptions);
    try {
      let socketOwnerDrained = false;
      const afterLock = await readCodexAppServerMetadata(runtimeDir);
      const earlierServer = afterLock && !codexAppServerStartedHere(afterLock, runtimeDir);
      const afterLockStatus = afterLock && !earlierServer ? await codexAppServerRuntimeStatus(afterLock, runtimeOptions) : null;
      if (afterLockStatus?.reusable) {
        return {
          ...afterLockStatus.metadata,
          reused: true,
          runtimeStatus: afterLockStatus.status
        };
      }
      if (afterLockStatus?.status === CODEX_APP_SERVER_RUNTIME_STATUS.UNVERIFIED) {
        const error = new Error(
          `${clientInfo.title} found an earlier Codex app-server but could not check that it is its own: the host's process table could not be read (${afterLockStatus.processTableError}). It neither reused nor replaced it; try again once the host can list its processes.`
        );
        error.code = `${errorPrefix}codex_app_server_process_identity_unreadable`;
        error.retryable = true;
        throw error;
      }

      if (earlierServer) {
        await retireEarlierServerRuntime(runtimeDir, afterLock, runtimeOptions);
        socketOwnerDrained = true;
      } else if (afterLock && afterLockStatus.replace !== false) {
        const stopped = await runtimeStop.stopProcess(runtimeDir, runtimeOptions);
        if (stopped.processExitVerified !== true) {
          const unreadable = stopped.processTableError
            ? ` The host's process table could not be read (${stopped.processTableError}).`
            : "";
          const error = new Error(
            `${clientInfo.title} found an earlier Codex app-server but could not prove that its owned execution was stopped.${unreadable} It refused to start a replacement because two assistant processes could damage the session or worsen resource pressure.`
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
        const helper = codexAppServerIsHelper(runtimeOptions);
        const cleanup = await runtimeStop.cleanupFailedStart(runtimeDir, {
          helper,
          executionId: started.executionId,
          pid: started.pid,
          processIdentity: started.processIdentity
        }, runtimeOptions);
        const failure = new Error(
          helper
            ? "Codex isolated helper runtime metadata could not be recorded."
            : "Codex app-server runtime could not be published safely.",
          { cause: error }
        );
        failure.code = cleanup.cleanupFailed
          ? (helper
              ? `${errorPrefix}codex_helper_runtime_cleanup_required`
              : `${errorPrefix}codex_app_server_cleanup_required`)
          : (error?.code || (helper
              ? `${errorPrefix}codex_helper_runtime_metadata_failed`
              : `${errorPrefix}codex_app_server_metadata_failed`));
        failure.cleanupRequired = cleanup.cleanupFailed;
        failure.retryable = false;
        throw failure;
      }
      startedCodexAppServerRuntimes.set(runtimeDir, started.processIdentity?.runtimeToken);
      return {
        ...started,
        reused: false
      };
    } finally {
      await releaseLock();
    }
  }

  return Object.freeze({
    ensure: ensureCodexAppServerRuntime,
    start: processStart.start,
    stop: runtimeStop.stopRuntime,
    isLive: codexAppServerMetadataIsLive,
    cleanupFailedStart: runtimeStop.cleanupFailedStart
  });
}
