import WebSocket from "ws";
import { readFile, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { isRecord } from "@jskit-ai/kernel/shared/support/normalize";
import { normalizeNullableText } from "./normalize.js";
import { codexDisabledProcessFeatureArguments } from "./codexHomeStorage.js";
import {
  CODEX_APP_SERVER_DESKTOP_BUS_ENV_NAMES, CODEX_APP_SERVER_ENDPOINT_STATUS,
  CODEX_APP_SERVER_LIVENESS_TIMEOUT_MS, CODEX_APP_SERVER_METADATA_SCHEMA_VERSION, CODEX_APP_SERVER_PROCESS_STATE,
  CODEX_APP_SERVER_PROVIDER_ID, CODEX_APP_SERVER_READY_TIMEOUT_MS, CODEX_APP_SERVER_TRANSPORT,
  CODEX_APP_SERVER_UNIX_SOCKET_PATH_MAX_BYTES, assertExistingDirectory, codexAppServerCommandBaseEnv,
  codexAppServerCredentialHome, codexAppServerLogPath, codexAppServerProcessCwd,
  codexAppServerProjectTrustOverride, codexAppServerSocketPath, codexAppServerSocketPathBytes,
  codexAppServerSocketPathTooLong, codexAppServerTerminalEnvHash, codexAppServerUnixEndpoint, codexCommandHookDefinition, codexReadHookDefinition,
  codexHistoryAdapterUrlIsValid, ensureWritablePrivateDirectory, fileExists, normalizeCodexAppServerTerminalEnv,
  stableHash, tailTextFile
} from "./codexProcess.js";

// Inline TOML for `-c` overrides: bare keys, JSON-quoted strings.
function tomlInlineValue(value) {
  if (Array.isArray(value)) {
    return `[${value.map(tomlInlineValue).join(",")}]`;
  }
  if (isRecord(value)) {
    return `{${Object.entries(value).map(([key, item]) => `${key}=${tomlInlineValue(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Starts the native app-server process under the host's execution facility.
 * @param {object} dependencies
 * @param {import("./codexRuntime.js").CodexRuntimeExecution} dependencies.execution
 * @param {import("./codexRuntime.js").CodexRuntimeCredentials} dependencies.credentials
 * @param {import("./codexRuntimeStop.js").CodexRuntimeStop} dependencies.runtimeStop
 * @param {(endpoint: string, options: object) => Promise<{ status: string }>} dependencies.codexAppServerEndpointStatus
 * @param {(endpoint: string, options: object) => Promise<boolean>} dependencies.waitForCodexAppServer
 * @param {import("./codexRuntime.js").CodexRuntimeSettings} dependencies.settings
 */
export function createCodexAppServerProcessStart({
  execution,
  credentials,
  runtimeStop,
  codexAppServerEndpointStatus,
  waitForCodexAppServer,
  settings
}) {
  const {
    commandHookCommand,
    readHookCommand,
    errorPrefix,
    modelCatalogEnvironmentName,
    processLabel,
    processPath,
    runtimeTokenEnvironmentName,
    socketPathHelp,
    umask
  } = settings;

  function codexAppServerSessionCommandHookConfig() {
    return `hooks.PreToolUse=${tomlInlineValue(codexCommandHookDefinition(commandHookCommand))}`;
  }

  // An empty or null umask inherits the host's own; hosts that share files set one.
  const startupUmask = normalizeNullableText(umask);
  if (startupUmask && !/^[0-7]{3,4}$/u.test(startupUmask)) {
    throw new TypeError(`Codex app-server umask must be octal, not ${JSON.stringify(startupUmask)}.`);
  }
  const CODEX_APP_SERVER_UMASK_LINES = startupUmask ? [`umask ${startupUmask}`] : [];

  const CODEX_APP_SERVER_MANAGED_SHELL = "/bin/sh";

  const CODEX_APP_SERVER_MANAGED_STARTUP_SCRIPT = [
    ...CODEX_APP_SERVER_UMASK_LINES,
    `unset ${[...CODEX_APP_SERVER_DESKTOP_BUS_ENV_NAMES].join(" ")}`,
    'exec "$@"'
  ].join("\n");

  function assertCodexAppServerSocketPathSupported(socketPath = "") {
    if (!codexAppServerSocketPathTooLong(socketPath)) {
      return;
    }
    throw new Error(
      `Codex app-server Unix socket path is too long for this OS: ${socketPath} ` +
      `(${codexAppServerSocketPathBytes(socketPath)} bytes, max ${CODEX_APP_SERVER_UNIX_SOCKET_PATH_MAX_BYTES}). ` +
      socketPathHelp
    );
  }

  async function startCodexAppServerProcess({
    providerHome = false,
    accountIdentitySignature = "",
    authStateSignature = "",
    codexCommand = "codex",
    env,
    executionRoot = "",
    killTimeoutMs = 0,
    readyTimeoutMs = CODEX_APP_SERVER_READY_TIMEOUT_MS,
    // The pause between readiness checks; unset keeps waitForCodexAppServerEndpoint's 100 ms.
    readyPollMs,
    stopExecution,
    terminalEnv = {},
    termTimeoutMs = 0,
    toolHomeSource = "",
    WebSocketImpl = WebSocket,
    workdir = "",
    socketOwnerDrained = false,
    runtimeDir,
    ownerId = "",
    compatibility
  }) {
    if (!env) throw new TypeError("The Codex app-server runtime start requires the application's environment, such as process.env.");
    const processLifecycleOptions = {
      killTimeoutMs,
      stopExecution,
      termTimeoutMs
    };
    await ensureWritablePrivateDirectory(runtimeDir);
    const normalizedToolHomeSource = normalizeNullableText(toolHomeSource);
    if (normalizedToolHomeSource) {
      await assertExistingDirectory(normalizedToolHomeSource, "Codex credential home");
    }
    const resolvedAuthStateSignature = await credentials.generation({ authStateSignature });
    await credentials.assertCurrent(resolvedAuthStateSignature);
    const socketPath = codexAppServerSocketPath(runtimeDir);
    assertCodexAppServerSocketPathSupported(socketPath);
    const endpoint = codexAppServerUnixEndpoint(socketPath);
    // Before anything in the runtime directory changes: an owner this start has not proved gone (one whose runtime.json
    // is missing, say) keeps its socket, metadata, log and catalogue.
    if (await fileExists(socketPath) && !socketOwnerDrained) {
      const endpointStatus = await codexAppServerEndpointStatus(endpoint, {
        timeoutMs: CODEX_APP_SERVER_LIVENESS_TIMEOUT_MS,
        WebSocketImpl
      });
      if (![CODEX_APP_SERVER_ENDPOINT_STATUS.MISSING, CODEX_APP_SERVER_ENDPOINT_STATUS.UNREACHABLE]
        .includes(endpointStatus.status)) {
        const error = new Error("The existing Codex app-server socket still has an unretired owner.");
        error.code = `${errorPrefix}codex_app_server_socket_owner_unverified`;
        error.retryable = false;
        throw error;
      }
    }
    const logPath = codexAppServerLogPath(runtimeDir);
    const processCwd = codexAppServerProcessCwd({
      executionRoot,
      runtimeDir,
      workdir
    });
    const projectTrustOverride = codexAppServerProjectTrustOverride(workdir);
    const normalizedTerminalEnv = normalizeCodexAppServerTerminalEnv(terminalEnv);
    const commandBaseEnv = codexAppServerCommandBaseEnv({
      env,
      terminalEnv: normalizedTerminalEnv
    });
    await rm(socketPath, {
      force: true
    });
    const codexArgs = [
      // Keep every override after app-server: a trailing -c (including the model
      // catalogue) otherwise drops the earlier ones. See openai/codex#39012.
      "app-server",
      "--listen",
      endpoint,
      // App-server uses config overrides, not the top-level sandbox bypass flag.
      "-c",
      'approval_policy="never"',
      "-c",
      'sandbox_mode="danger-full-access"',
      "-c",
      `features.hooks=${Boolean(commandHookCommand || readHookCommand)}`,
      ...(commandHookCommand ? ["-c", codexAppServerSessionCommandHookConfig()] : []),
      // Trusted with the command hook: every enabled session-flags hook's hash (codexAppServerProjectHookTrustConfig).
      ...(readHookCommand ? ["-c", `hooks.PostToolUse=${tomlInlineValue(codexReadHookDefinition(readHookCommand))}`] : []),
      "-c",
      "check_for_update_on_startup=false",
      // Plugin and app startup syncs fill the home with unused catalogues.
      ...codexDisabledProcessFeatureArguments(),
      ...(projectTrustOverride
        ? [
            "-c",
            projectTrustOverride
          ]
        : [])
    ];
    const runtimeToken = randomUUID();
    const baseEnv = {
      ...commandBaseEnv,
      // A curated provider home contains a provider-only static catalogue. Use
      // the binary's native definitions as the base for its shared runtime.
      [modelCatalogEnvironmentName]: providerHome ? "bundled" : "native",
      [runtimeTokenEnvironmentName]: runtimeToken
    };
    const profileBinary = path.isAbsolute(codexCommand) ? await stat(codexCommand).catch(() => null) : null;
    const startResult = await execution.run({
      args: [
        "-c",
        CODEX_APP_SERVER_MANAGED_STARTUP_SCRIPT,
        processLabel,
        process.execPath,
        processPath,
        runtimeDir,
        codexCommand,
        ...codexArgs
      ],
      baseEnv,
      command: CODEX_APP_SERVER_MANAGED_SHELL,
      credentialHome: codexAppServerCredentialHome(normalizedToolHomeSource, baseEnv),
      cwd: processCwd || process.cwd(),
      execution: {
        kind: "assistant",
        label: "Codex assistant",
        lifecycle: "service",
        operationId: "codex-app-server",
        ownerId: normalizeNullableText(ownerId) || stableHash(runtimeDir)
      },
      processProfile: profileBinary?.isFile() ? {
        command: codexCommand,
        binary: [profileBinary.dev, profileBinary.ino, profileBinary.size, profileBinary.mtimeMs, profileBinary.ctimeMs],
        platform: process.platform, architecture: process.arch,
        startup: CODEX_APP_SERVER_MANAGED_STARTUP_SCRIPT
      } : null,
      logPath,
      inheritProcessEnv: false,
      mode: "detached",
      timeout: readyTimeoutMs
    });
    if (!startResult.ok) {
      const cleanup = await runtimeStop.cleanupFailedStart(runtimeDir, {
        executionId: startResult.execution?.id,
        neverStarted: !Number.isSafeInteger(Number(startResult.pid)),
        pid: startResult.pid
      }, processLifecycleOptions);
      const error = new Error(startResult.output || startResult.error || "Codex app-server failed to start.");
      error.code = cleanup.cleanupFailed
        ? `${errorPrefix}codex_app_server_cleanup_required`
        : (startResult.code || `${errorPrefix}codex_app_server_start_failed`);
      error.cleanupRequired = cleanup.cleanupFailed;
      error.execution = startResult.execution;
      error.retryable = cleanup.cleanupFailed ? false : startResult.retryable === true;
      throw error;
    }

    const ready = await waitForCodexAppServer(endpoint, {
      timeoutMs: readyTimeoutMs,
      pollMs: readyPollMs,
      WebSocketImpl
    });
    if (!ready) {
      const logTail = await tailTextFile(logPath);
      const cleanup = await runtimeStop.cleanupFailedStart(runtimeDir, {
        executionId: startResult.execution?.id,
        pid: startResult.pid
      }, processLifecycleOptions);
      if (!cleanup.cleanupFailed) {
        await credentials.observeFailure(logTail);
      }
      const error = new Error([
        `Codex app-server did not become ready at ${endpoint}.`,
        logTail ? `Recent log output:\n${logTail}` : ""
      ].filter(Boolean).join("\n"));
      error.code = cleanup.cleanupFailed
        ? `${errorPrefix}codex_app_server_cleanup_required`
        : `${errorPrefix}codex_app_server_ready_timeout`;
      error.cleanupRequired = cleanup.cleanupFailed;
      error.retryable = false;
      throw error;
    }

    let historyAdapterBaseUrl = "";
    try {
      const descriptor = JSON.parse(await readFile(path.join(runtimeDir, "history-adapter.json"), "utf8"));
      if (descriptor.runtimeToken !== runtimeToken || !codexHistoryAdapterUrlIsValid(descriptor.baseUrl, runtimeToken)) {
        throw new Error("Codex history adapter did not confirm the current runtime.");
      }
      historyAdapterBaseUrl = descriptor.baseUrl;
      await credentials.assertCurrent(resolvedAuthStateSignature);
    } catch (cause) {
      const cleanup = await runtimeStop.cleanupFailedStart(runtimeDir, {
        executionId: startResult.execution?.id,
        pid: startResult.pid
      }, processLifecycleOptions);
      if (cleanup.cleanupFailed) {
        const error = new Error("Codex app-server authentication changed and its execution could not be drained.", {
          cause
        });
        error.code = `${errorPrefix}codex_app_server_cleanup_required`;
        error.cleanupRequired = true;
        error.retryable = false;
        throw error;
      }
      throw cause;
    }

    return {
      accountIdentitySignature: normalizeNullableText(accountIdentitySignature),
      attachmentHostRoot: compatibility.attachmentHostRoot,
      authStateSignature: resolvedAuthStateSignature,
      endpoint,
      executionId: normalizeNullableText(startResult.execution?.id),
      executionContextHash: compatibility.executionContextHash,
      healthz: "",
      historyAdapterBaseUrl,
      logPath,
      pid: Number.isSafeInteger(Number(startResult.pid)) ? Number(startResult.pid) : null,
      processCwd,
      processState: CODEX_APP_SERVER_PROCESS_STATE.RUNNING,
      provider: CODEX_APP_SERVER_PROVIDER_ID,
      readyz: "",
      runtimeDir,
      runtimeToken,
      runtimesHash: compatibility.runtimesHash,
      schemaVersion: CODEX_APP_SERVER_METADATA_SCHEMA_VERSION,
      socketPath,
      startedAt: new Date().toISOString(),
      terminalEnvHash: codexAppServerTerminalEnvHash(normalizedTerminalEnv),
      toolHomeSource: normalizedToolHomeSource,
      transport: CODEX_APP_SERVER_TRANSPORT.UNIX
    };
  }

  return Object.freeze({ start: startCodexAppServerProcess });
}
