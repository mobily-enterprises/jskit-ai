import { rm } from "node:fs/promises";
import path from "node:path";
import { normalizeNullableText } from "./normalize.js";
import { codexModelCatalogPaths } from "./codexConfiguration.js";
import {
  CODEX_APP_SERVER_ENDPOINT_STATUS, CODEX_APP_SERVER_METADATA_SCHEMA_VERSION, CODEX_APP_SERVER_PROCESS_STATE,
  CODEX_APP_SERVER_PROVIDER_ID, codexAppServerHelperHomeDir, codexAppServerHelperWorkspaceDir, codexAppServerLivenessTimeoutMs,
  codexAppServerLogPath, codexAppServerMetadataPath, codexAppServerRuntimeCleanupCanSkip, codexAppServerRuntimeDirIsManaged,
  codexAppServerRuntimeIdentity, codexAppServerSocketPath, codexAppServerUnixEndpoint, readCodexAppServerMetadata,
  removeCodexAppServerMetadataTemps, removeCodexAppServerRuntimeDir, writeCodexAppServerMetadata
} from "./codexProcess.js";

/** @typedef {ReturnType<typeof createCodexAppServerRuntimeStop>} CodexRuntimeStop */

/**
 * Stops a native runtime's owned process and removes what it left behind.
 * @param {object} dependencies
 * @param {import("./codexRuntime.js").CodexRuntimeExecution} dependencies.execution
 * @param {<T>(runtimeDir: string, operation: () => Promise<T>) => Promise<T>} dependencies.runtimeQueue runs each
 *   operation on one runtime directory after the one before it, shared with the runtime's ensure
 * @param {Map<string, string>} dependencies.startedRuntimes each runtime directory's runtime token, of the app-servers
 *   this process started; every stop that proves one gone forgets its directory's
 * @param {(endpoint: string, options: { timeoutMs: number, WebSocketImpl?: unknown }) => Promise<{ status: string }>}
 *   dependencies.endpointStatus whether an app-server answers on an endpoint
 * @param {string} [dependencies.errorPrefix]
 */
export function createCodexAppServerRuntimeStop({ execution, runtimeQueue, startedRuntimes, endpointStatus, errorPrefix = "" }) {

  /** Whether this process started the app-server `metadata` records in `runtimeDir`. */
  function codexAppServerStartedHere(metadata, runtimeDir) {
    const runtimeToken = startedRuntimes.get(path.resolve(runtimeDir || metadata?.runtimeDir || ""));
    return Boolean(runtimeToken) && metadata?.runtimeToken === runtimeToken;
  }

  // A runtime this process started, once proved stopped, is no longer one it may reuse or a stop waits for.
  function forgetStartedRuntime(runtimeDir, runtimeToken, processStop) {
    const key = path.resolve(runtimeDir);
    if (processStop.processExitVerified === true && runtimeToken && startedRuntimes.get(key) === runtimeToken) {
      startedRuntimes.delete(key);
    }
    return processStop;
  }

  function codexAppServerProcessMetadataIsIdentifiable(metadata = {}, runtimeDir = "") {
    const normalizedRuntimeDir = normalizeNullableText(runtimeDir);
    return Boolean(
      Number(metadata.schemaVersion) === CODEX_APP_SERVER_METADATA_SCHEMA_VERSION &&
      metadata.provider === CODEX_APP_SERVER_PROVIDER_ID &&
      Number.isSafeInteger(Number(metadata.pid)) && Number(metadata.pid) > 0 &&
      (!normalizedRuntimeDir || metadata.runtimeDir === normalizedRuntimeDir) &&
      [
        CODEX_APP_SERVER_PROCESS_STATE.RUNNING,
        CODEX_APP_SERVER_PROCESS_STATE.STOPPED
      ].includes(metadata.processState)
    );
  }

  async function stopOwnedCodexAppServerExecution(metadata = {}, options = {}) {
    // Its exit was already verified when it was recorded as stopped: nothing is checked a second time.
    if (
      metadata.processState === CODEX_APP_SERVER_PROCESS_STATE.STOPPED &&
      metadata.processExitVerifiedAt
    ) {
      return { processExitVerified: true, stopped: false };
    }
    const executionId = normalizeNullableText(metadata.executionId);
    // Only its execution's stop proves an app-server gone: one with no execution is never proved stopped.
    if (!executionId) {
      return { processExitVerified: false, scopeEmpty: false, stopped: false };
    }
    const { stopExecution = execution.stop } = options;
    let executionStop;
    try {
      executionStop = await stopExecution(executionId, {
        allowMissingRecordScopeRecovery: true,
        killTimeoutMs: options.killTimeoutMs,
        reason: options.reason || "codex-app-server-stop",
        termTimeoutMs: options.termTimeoutMs
      });
    } catch (error) {
      return {
        error: String(error?.message || error || "The owned execution could not be stopped."),
        executionId,
        processExitVerified: false,
        scopeEmpty: false,
        stopped: false
      };
    }
    if (executionStop?.scopeEmpty === true) {
      return {
        ...executionStop,
        executionId,
        processExitVerified: true,
        stopped: executionStop.stopped === true
      };
    }
    // Any other answer leaves the execution unproven gone.
    return {
      ...(executionStop && typeof executionStop === "object" ? executionStop : {}),
      executionId,
      processExitVerified: false,
      scopeEmpty: false,
      stopped: false
    };
  }

  // What an app-server proved stopped leaves for a new launch to replace: its socket, metadata and temporary files.
  function removeCodexAppServerProcessFiles(runtimeDir) {
    return [
      rm(codexAppServerSocketPath(runtimeDir), { force: true }),
      rm(codexAppServerMetadataPath(runtimeDir), { force: true }),
      removeCodexAppServerMetadataTemps(runtimeDir)
    ];
  }

  /**
   * Retires the app-server an earlier server started in `runtimeDir`, which `metadata` records, whatever its schema:
   * an ensure before it launches a replacement, and a stop. Only its execution's stop, with the record's scope recovered
   * when the host has no record of it, proves it gone; then, unless its socket still answers, its socket, metadata and
   * temporary files are removed.
   * @returns {Promise<object>} its execution's stop; unless `processExitVerified`, nothing was removed
   * @throws a retryable busy error, with nothing removed, when its socket still answers after its execution's stop
   */
  async function retireEarlierServerRuntime(runtimeDir, metadata, options = {}) {
    const processStop = await stopOwnedCodexAppServerExecution(metadata, options);
    if (processStop.processExitVerified !== true) return processStop;
    const endpoint = await endpointStatus(codexAppServerUnixEndpoint(codexAppServerSocketPath(runtimeDir)), {
      timeoutMs: codexAppServerLivenessTimeoutMs(options),
      WebSocketImpl: options.WebSocketImpl
    });
    if (endpoint.status === CODEX_APP_SERVER_ENDPOINT_STATUS.RESPONSIVE || endpoint.status === CODEX_APP_SERVER_ENDPOINT_STATUS.TIMEOUT) {
      const error = Object.assign(new Error(
        "Codex is still reconnecting: an earlier server's app-server still answers on its socket. Please try again shortly."
      ), { messageCode: "assistant.codex.stillReconnecting", messageParams: {} });
      error.code = `${errorPrefix}codex_app_server_runtime_busy`;
      error.retryable = true;
      throw error;
    }
    await Promise.all(removeCodexAppServerProcessFiles(runtimeDir));
    return processStop;
  }

  async function stopCodexAppServerProcess(runtimeDir = "", options = {}) {
    const normalizedRuntimeDir = normalizeNullableText(runtimeDir);
    if (!normalizedRuntimeDir) {
      return {
        processExitVerified: false,
        stopped: false
      };
    }
    const metadata = await readCodexAppServerMetadata(normalizedRuntimeDir);
    if (!codexAppServerProcessMetadataIsIdentifiable(metadata, normalizedRuntimeDir)) {
      return {
        processExitVerified: false,
        stopped: false
      };
    }
    return forgetStartedRuntime(normalizedRuntimeDir, metadata.runtimeToken, await stopOwnedCodexAppServerExecution(metadata, options));
  }

  // What a helper start makes in its runtime directory beside its process's socket and metadata: its home (with the
  // copied provider home, which can hold the provider's sign-in), workspace, log and exported catalogue. Its stop
  // removes them with the whole runtime directory; a failed or refused start removes them too.
  function removeCodexAppServerHelperFiles(runtimeDir) {
    const catalogue = codexModelCatalogPaths(runtimeDir);
    return [
      rm(codexAppServerHelperHomeDir(runtimeDir), { force: true, recursive: true }),
      rm(codexAppServerHelperWorkspaceDir(runtimeDir), { force: true, recursive: true }),
      rm(codexAppServerLogPath(runtimeDir), { force: true }),
      rm(catalogue.catalogPath, { force: true }),
      rm(catalogue.revisionPath, { force: true })
    ];
  }

  // A helper start refused before its launch started no process: it removes the helper's files and never the socket
  // or metadata, whose owner it has not proved gone.
  async function cleanupRefusedHelperStart(runtimeDir = "") {
    const removals = await Promise.allSettled(removeCodexAppServerHelperFiles(runtimeDir));
    return { cleanupFailed: removals.some(({ status }) => status === "rejected") };
  }

  async function cleanupFailedCodexAppServerStart(runtimeDir = "", {
    helper = false,
    executionId = "",
    neverStarted = false,
    pid = null,
    runtimeToken = ""
  } = {}, options = {}) {
    let processStop = {
      processExitVerified: neverStarted === true,
      scopeEmpty: neverStarted === true,
      stopped: false
    };
    let processCleanupFailed = false;
    if (!neverStarted) {
      try {
        processStop = await stopOwnedCodexAppServerExecution({
          executionId: normalizeNullableText(executionId),
          pid: Number(pid),
          processState: CODEX_APP_SERVER_PROCESS_STATE.RUNNING,
          provider: CODEX_APP_SERVER_PROVIDER_ID,
          runtimeDir: normalizeNullableText(runtimeDir),
          schemaVersion: CODEX_APP_SERVER_METADATA_SCHEMA_VERSION
        }, options);
      } catch {
        processCleanupFailed = true;
      }
    }
    if (processCleanupFailed || processStop.processExitVerified !== true) {
      return {
        ...processStop,
        cleanupFailed: true
      };
    }
    forgetStartedRuntime(runtimeDir, normalizeNullableText(runtimeToken), processStop);
    // A managed runtime keeps its catalogue, which its next start reuses until the revision changes.
    const removals = await Promise.allSettled([
      ...(helper ? removeCodexAppServerHelperFiles(runtimeDir) : []),
      ...removeCodexAppServerProcessFiles(runtimeDir)
    ]);
    return {
      ...processStop,
      cleanupFailed: removals.some(({ status }) => status === "rejected")
    };
  }

  async function stopCodexAppServerRuntime(options = {}) {
    const runtimeDir = normalizeNullableText(options.runtimeDir);
    if (!runtimeDir || !codexAppServerRuntimeDirIsManaged(runtimeDir)) {
      return {
        processExitVerified: false,
        runtimeDirPreserved: false,
        runtimeDirRemoved: false,
        stopped: false
      };
    }
    return runtimeQueue(path.resolve(runtimeDir), () => stopQueuedCodexAppServerRuntime(runtimeDir, options));
  }

  async function stopQueuedCodexAppServerRuntime(runtimeDir, options) {
    const preserveProcessExitProof = options.preserveProcessExitProof === true;
    // readable-check: allow optional-call - optional operation: managed execution hosts add prepare; the local one has none
    await execution.prepare?.();
    let runtimeDirRemoved = false;
    let runtimeDirCleanupSkipped = false;
    let runtimeDirCleanupError = "";
    let runtimeDirPreserved = false;
    let processStop = {
      processExitVerified: false,
      stopped: false
    };
    const existing = await readCodexAppServerMetadata(runtimeDir);
    const expectedAccount = normalizeNullableText(options.expectedAccountIdentitySignature);
    const ownedRuntime = options.ownedRuntime;
    if (
      ownedRuntime &&
      codexAppServerProcessMetadataIsIdentifiable(ownedRuntime, runtimeDir) &&
      (!expectedAccount || ownedRuntime.accountIdentitySignature === expectedAccount) &&
      (!existing || codexAppServerRuntimeIdentity(existing) !== codexAppServerRuntimeIdentity(ownedRuntime))
    ) {
      // Another owner may already have removed or replaced the shared runtime.
      // Prove this provider's exact execution stopped without touching its successor.
      return {
        ...forgetStartedRuntime(runtimeDir, ownedRuntime.runtimeToken, await stopOwnedCodexAppServerExecution(ownedRuntime, options)),
        runtimeDirPreserved: Boolean(existing),
        runtimeDirRemoved: false
      };
    }
    if (!existing) {
      // With no runtime.json, an app-server this process started in the directory is not proved gone; with none
      // started, any earlier server's app-server ended with that server.
      return {
        processExitVerified: !startedRuntimes.has(path.resolve(runtimeDir)),
        runtimeDirPreserved: false,
        runtimeDirRemoved: false,
        stopped: false
      };
    }
    if (expectedAccount) {
      // A replacement runtime is installed only after the previous process has
      // drained in this same runtime queue. Never stop that replacement for stale
      // ephemeral-thread cleanup.
      if (!codexAppServerProcessMetadataIsIdentifiable(existing, runtimeDir) ||
          !/^sha256:[a-f0-9]{64}$/u.test(existing.accountIdentitySignature)) {
        return { processExitVerified: false, runtimeDirRemoved: false, stopped: false };
      }
      if (existing.accountIdentitySignature !== expectedAccount) {
        return { ownershipSuperseded: true, processExitVerified: false, runtimeDirRemoved: false, stopped: false };
      }
    }
    // An earlier server's app-server is retired as an ensure retires it; its files are then gone, so no proof is kept.
    const startedHere = codexAppServerStartedHere(existing, runtimeDir);
    processStop = startedHere
      ? await stopCodexAppServerProcess(runtimeDir, options)
      : await retireEarlierServerRuntime(runtimeDir, existing, options);
    if (processStop.processExitVerified === true && preserveProcessExitProof && startedHere) {
      const metadata = await readCodexAppServerMetadata(runtimeDir);
      if (!codexAppServerProcessMetadataIsIdentifiable(metadata, runtimeDir)) {
        return {
          ...processStop,
          processExitVerified: false,
          runtimeDirPreserved: false,
          runtimeDirRemoved: false
        };
      }
      await writeCodexAppServerMetadata(runtimeDir, {
        ...metadata,
        processExitVerifiedAt: metadata.processExitVerifiedAt || new Date().toISOString(),
        processState: CODEX_APP_SERVER_PROCESS_STATE.STOPPED
      });
      runtimeDirPreserved = true;
    } else if (processStop.processExitVerified === true) {
      try {
        runtimeDirRemoved = await removeCodexAppServerRuntimeDir(runtimeDir);
      } catch (error) {
        if (!codexAppServerRuntimeCleanupCanSkip(error)) {
          throw error;
        }
        runtimeDirCleanupSkipped = true;
        runtimeDirCleanupError = String(error?.message || error || "");
      }
    }
    return {
      ...processStop,
      runtimeDirCleanupError,
      runtimeDirCleanupSkipped,
      runtimeDirPreserved,
      runtimeDirRemoved
    };
  }

  return Object.freeze({
    processMetadataIsIdentifiable: codexAppServerProcessMetadataIsIdentifiable,
    startedHere: codexAppServerStartedHere,
    retireEarlierServer: retireEarlierServerRuntime,
    stopProcess: stopCodexAppServerProcess,
    cleanupFailedStart: cleanupFailedCodexAppServerStart,
    cleanupRefusedHelperStart,
    stopRuntime: stopCodexAppServerRuntime
  });
}
