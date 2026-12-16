import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createOpenCodeServerClient, readBoundedResponse } from "./openCodeClient.js";
import { createLocalConversationExecution } from "./localExecution.js";
import { normalizeNullableText } from "./normalize.js";
import { DISCOVERY_TOOL_DESCRIPTORS } from "../lib/serviceToolCatalog.js";
export { createOpenCodeSharedRuntime, readOpenCodeEnvironments, openCodeEnvironmentForDirectory,
  openCodeEnvironmentForSession, assertOpenCodeModelProvider, limitOpenCodeModelOutput } from "./openCodeRuntime.js";
export { openCodeServerForDirectory, ensureOpenCodeSession, openCodeModel, sameOpenCodeSelection } from "./openCodeNativeSession.js";
export { default as createOpenCodeConversationPlugin } from "./openCodePlugin.js";

export const OPENCODE_EXPECTED_VERSION = "1.18.31";
export const OPENCODE_HOST = "127.0.0.1";
export const OPENCODE_READY_TIMEOUT_MS = 30_000;
export const OPENCODE_STOP_TIMEOUT_MS = 3_000;
// The pause between a starting server's health checks; `readinessPollMs` is shorter only in tests that start many.
const OPENCODE_READY_POLL_MS = 100;

const OPENCODE_VERIFY_LIMIT_BYTES = 256 * 1024;
const OPENCODE_VERIFY_OUTPUT_TOKEN_MAX = 16;
const OPENCODE_VERIFY_TIMEOUT_MS = 30_000;
const OPENCODE_ZEN_CATALOG_LIMIT_BYTES = 2 * 1024 * 1024;
const OPENCODE_ZEN_CATALOG_TIMEOUT_MS = 5_000;
// Zen's list is read for each OpenCode catalogue read and connection check, beside the catalogue's temporary server,
// which has 30 s to start (OPENCODE_READY_TIMEOUT_MS). An answer a moment may change (HTTP 408, 429 or 5xx, no answer
// in time, or none at all) is read again after 250 ms and then 750 ms; the read, its tries and pauses, ends within
// 10 s (or one try's limit, if longer), and a try starts only with 1 s left. Platform release 19's canary (1 Dec 2026)
// failed every catalogue read on one unanswered read.
const OPENCODE_ZEN_CATALOG_RETRY_DELAYS_MS = Object.freeze([250, 750]);
const OPENCODE_ZEN_CATALOG_DEADLINE_MS = 10_000;
const OPENCODE_ZEN_CATALOG_SHORTEST_TRY_MS = 1_000;
const OPENCODE_ZEN_MODELS_URL = "https://opencode.ai/zen/v1/models";
const OPENCODE_ZEN_PROVIDER_ID = "opencode";
const OPENCODE_ZEN_PUBLIC_API_KEY = "public";

/** A server start whose caller records no execution identity. */
function ignoreServerStart() {}

/** A server whose caller keeps no state after an unexpected exit. */
function ignoreServerFailure() {}

export function openCodeProcessEnvironment(baseEnv = {}, {
  cacheRoot = "", dbPath = "", inlineConfig = "", outputTokenMax = 0, packageInstalls = true, password = ""
} = {}) {
  return {
    // OpenCode installs plugin dependencies through npm, which ignores XDG_CACHE_HOME.
    ...(packageInstalls ? {
      npm_config_cache: path.join(cacheRoot, "npm"),
      npm_config_prefer_offline: "true"
    } : {
      // Each server that loads a fresh configuration directory starts installing
      // OpenCode's plugin package, and while that install runs the first SIGTERM
      // only aborts it, leaving the server alive. A short-lived server that needs
      // no packages fails the install at once from a cache nothing populates.
      npm_config_cache: path.join(cacheRoot, "npm-offline"),
      npm_config_offline: "true"
    }),
    NO_PROXY: [normalizeNullableText(baseEnv.NO_PROXY), OPENCODE_HOST, "localhost", "::1"]
      .filter(Boolean)
      .join(","),
    OPENCODE_DB: dbPath,
    OPENCODE_CONFIG_CONTENT: inlineConfig,
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
    OPENCODE_DISABLE_SHARE: "1",
    OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: "1",
    OPENCODE_PRINT_LOGS: "0",
    OPENCODE_SERVER_PASSWORD: password,
    OPENCODE_SERVER_USERNAME: "opencode",
    ...(Number.isSafeInteger(outputTokenMax) && outputTokenMax > 0
      ? { OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX: String(outputTokenMax) }
      : {})
  };
}

const OPENCODE_EXIT_REASON_MAX_CHARACTERS = 300;

// OpenCode's last stderr line, as one bounded line of plain text.
function openCodeExitReason(logs) {
  const line = String(logs?.stderr || "")
    // eslint-disable-next-line no-control-regex -- Strip terminal escape sequences from captured stderr.
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, "")
    .split(/\r?\n/u)
    // eslint-disable-next-line no-control-regex -- The reason becomes one line of plain text.
    .map((candidate) => candidate.replace(/[\u0000-\u001f\u007f]/gu, " ").trim())
    .filter(Boolean)
    .at(-1) || "";
  return line.length > OPENCODE_EXIT_REASON_MAX_CHARACTERS
    ? `${line.slice(0, OPENCODE_EXIT_REASON_MAX_CHARACTERS - 1)}…`
    : line;
}

// The line `opencode serve` prints once its server listens (OpenCode 1.18.31: `console.log`, to stdout). Given
// `--port 0`, OpenCode takes 4096, or the port the system gives it when 4096 is taken, and names it here.
const OPENCODE_LISTENING_LINE = new RegExp(`^opencode server listening on http://${OPENCODE_HOST.replaceAll(".", "\\.")}:(\\d+)\\s*$`, "mu");
const OPENCODE_STARTUP_OUTPUT_BYTES = 64 * 1024;

/** The server's output so far: the host's own logs when it keeps them, or else the log file it writes both streams to. */
async function readOpenCodeStartupOutput(processHandle, logPath) {
  const logs = processHandle.hostLogs();
  if (logs) return { text: `${logs.stdout || ""}\n${logs.stderr || ""}`, logs };
  let file;
  try { file = await open(logPath, "r"); }
  catch { return { text: "", logs: null }; }
  try {
    const bytes = Buffer.alloc(OPENCODE_STARTUP_OUTPUT_BYTES);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const text = bytes.subarray(0, bytesRead).toString("utf8");
    return { text, logs: { stdout: text, stderr: text } };
  } finally { await file.close(); }
}

/** Waits until the starting server names the port it listens on, which its output says once it listens. */
async function waitForOpenCodePort({ processHandle, logPath, deadline, pollMs, signal }) {
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    // Read the exit first, so output read after it is all the output there is.
    const exited = processHandle.exited;
    const { text, logs } = await readOpenCodeStartupOutput(processHandle, logPath);
    const port = Number(OPENCODE_LISTENING_LINE.exec(text)?.[1]);
    if (Number.isSafeInteger(port) && port > 0 && port < 65_536) return port;
    if (exited) {
      const reason = openCodeExitReason(logs);
      throw new Error(reason
        ? `OpenCode exited before reporting where its server listens: ${reason}`
        : "OpenCode exited before reporting where its server listens.");
    }
    await delay(Math.min(pollMs, Math.max(1, deadline - Date.now())), undefined, { signal });
  }
  signal?.throwIfAborted();
  const error = new Error(`OpenCode did not report where its server listens ("opencode server listening on http://${OPENCODE_HOST}:<port>") before the startup deadline.`);
  error.code = "assistant_opencode_start_timeout";
  throw error;
}

async function waitForOpenCodeReady({
  client,
  expectedVersion = OPENCODE_EXPECTED_VERSION,
  processHandle,
  timeoutMs = OPENCODE_READY_TIMEOUT_MS,
  pollMs = OPENCODE_READY_POLL_MS,
  signal
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    if (processHandle.exited) {
      let logs = null;
      // The exit is the failure; output that cannot be read only loses its reason.
      try { logs = processHandle.readLogs(); } catch { logs = null; }
      const reason = openCodeExitReason(logs);
      throw new Error(reason
        ? `OpenCode exited before its server became ready: ${reason}`
        : "OpenCode exited before its server became ready.");
    }
    try {
      const probe = AbortSignal.timeout(Math.max(100, Math.min(2_000, deadline - Date.now())));
      const health = await client.health({
        signal: signal ? AbortSignal.any([signal, probe]) : probe
      });
      signal?.throwIfAborted();
      if (health?.healthy === true) {
        if (expectedVersion && normalizeNullableText(health.version) !== expectedVersion) {
          const installed = normalizeNullableText(health.version) || "(unknown)";
          const error = new Error(`OpenCode ${installed} is installed; this host requires ${expectedVersion}.`);
          error.code = "assistant_opencode_version_mismatch";
          error.params = { installed, required: expectedVersion };
          throw error;
        }
        return health;
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (error?.code === "assistant_opencode_version_mismatch") {
        throw error;
      }
      lastError = error;
    }
    await delay(pollMs, undefined, { signal });
  }
  signal?.throwIfAborted();
  const error = new Error("OpenCode did not become ready before the startup deadline.");
  error.cause = lastError;
  error.code = "assistant_opencode_start_timeout";
  throw error;
}

const actionPermission = action => Object.fromEntries(DISCOVERY_TOOL_DESCRIPTORS.map(tool => [tool.name, action]));
const nativePermission = { bash: "allow", read: "allow", write: "allow", edit: "allow",
  glob: "allow", grep: "allow", list: "allow", patch: "allow", apply_patch: "allow", todoread: "allow", todowrite: "allow" };
export const openCodeApplicationToolSchemas = DISCOVERY_TOOL_DESCRIPTORS.map(({ name, description, parameters }) => ({
  type: "function", function: { name, description, parameters }
}));

export function openCodeConversationAgent({ nativeTools = false, tools = false } = {}) {
  return `jskit-assistant${nativeTools ? "-coding" : ""}${tools ? "-actions" : ""}`;
}

export function openCodeConversationAgents({ sessionEnvironmentRegistry = "" } = {}) {
  const guarded = Boolean(normalizeNullableText(sessionEnvironmentRegistry));
  return Object.fromEntries([false, true].flatMap(nativeTools => [false, true].map(tools => [
    openCodeConversationAgent({ nativeTools, tools }), {
      hidden: true, mode: "primary",
      // Keep native definitions behind approval.
      // The registered plugin rejects every ungranted native call before execution.
      permission: nativeTools || tools || guarded ? agentPermission(!nativeTools && guarded, nativeTools, tools) : "deny"
    }
  ])));
}

// OpenCode applies an agent's last matching rule, so its "*": "ask" overrides the
// global policy. Restate two denials after it: application tools the agent does not
// own are not offered to the model, and the repeated-call check does not wait for
// an approval that no unattended conversation can give.
function agentPermission(ask, nativeTools, tools) {
  return { "*": ask ? "ask" : "deny", ...(nativeTools ? nativePermission : {}),
    ...(tools ? actionPermission("allow") : ask ? actionPermission("deny") : {}), ...(ask ? { doom_loop: "deny" } : {}) };
}

/** @typedef {import("./localExecution.js").ConversationExecution} ConversationExecution */

/**
 * Starts the OpenCode server of one conversation runtime: its private credential home, its configuration for the selected
 * connection, and the environment it passes on from the application's.
 * @param {object} options
 * @param {string} [options.command]
 * @param {ConversationExecution} [options.execution]
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} options.env
 * @param {string} options.workdir
 * @param {string} options.stateDirectory
 * @param {string} options.databasePath
 * @param {string} options.sessionEnvironmentRegistry
 * @param {Record<string, any>} options.connection
 * @param {number} [options.maxOutputTokens]
 * @param {(executionId: string, processDirectory: string) => unknown} [options.onStarted]
 * @param {(error: Error) => unknown} [options.onFailure]
 * @param {object} [options.executionLimits]
 * @param {number} [options.readinessPollMs] The pause between the starting server's health checks (100 ms).
 * @param {AbortSignal} [options.signal]
 */
export async function createOpenCodeConversationServer({
  command = "opencode", execution = createLocalConversationExecution(), env,
  workdir, stateDirectory, databasePath, sessionEnvironmentRegistry, connection, maxOutputTokens,
  onStarted = ignoreServerStart, onFailure = ignoreServerFailure, executionLimits, readinessPollMs, signal
}) {
  if (!env) throw new TypeError("An OpenCode conversation's host requires the application's environment, such as process.env, to start OpenCode.");
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(path.join(stateDirectory, "process-"));
  const model = `${connection.providerId}/${connection.model}`;
  const configuration = {
    autoupdate: false, share: "disabled", snapshot: false, permission: "deny",
    model, small_model: model, default_agent: "jskit-assistant",
    enabled_providers: [connection.providerId],
    agent: openCodeConversationAgents({ sessionEnvironmentRegistry }),
    plugin: [new URL("./openCodePlugin.js", import.meta.url).href],
    provider: { [connection.providerId]: {
      npm: connection.sdkPackage,
      ...(connection.modelLimits ? { models: { [connection.model]: {
        // The authorized application catalogue selects this exact model. Do not
        // inherit a native catalogue alias or its availability classification.
        id: connection.model, name: connection.model, status: "active", limit: connection.modelLimits
      } } } : {}),
      options: { ...(connection.baseURL ? { baseURL: connection.baseURL } : {}) }
    } }
  };
  // No inherited account/config variables: only the selected authorized connection
  // is installed into this process's private credential home.
  const environment = Object.fromEntries(Object.entries(env).filter(([key]) =>
    /^(PATH|LANG|LC_\w+|TZ|HTTPS?_PROXY|https?_proxy|NO_PROXY|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS)$/u.test(key)));
  Object.assign(environment, {
    HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
    XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"),
    XDG_CACHE_HOME: path.join(stateDirectory, "cache"),
    ...openCodeProcessEnvironment(env, { cacheRoot: path.join(stateDirectory, "cache"),
      dbPath: databasePath, inlineConfig: JSON.stringify(configuration), outputTokenMax: maxOutputTokens }),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_EXTERNAL_SKILLS: "1", OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1",
    JSKIT_OPENCODE_ENV_REGISTRY: sessionEnvironmentRegistry,
    JSKIT_OPENCODE_TOOL_SCHEMAS: JSON.stringify(openCodeApplicationToolSchemas)
  });
  return createOpenCodeServerProcess({ command, execution, env: environment, workdir, privateRoot: directory,
    directory: workdir, connections: [connection], onStarted: id => onStarted(id, directory),
    onFailure, executionLimits, readinessPollMs, signal });
}

/**
 * Shared server lifecycle for standalone and managed hosts.
 * @param {object} options
 * @param {string} [options.command]
 * @param {ConversationExecution} [options.execution]
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} options.env
 * @param {string} options.workdir
 * @param {string} options.privateRoot
 * @param {string} [options.directory]
 * @param {Record<string, any>[]} [options.connections]
 * @param {number} [options.port]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {boolean} [options.allowAttachmentDirectories]
 * @param {string} [options.expectedVersion]
 * @param {number} [options.readinessTimeoutMs]
 * @param {number} [options.readinessPollMs] The pause between health checks (100 ms); shorter only in tests.
 * @param {(executionId: string) => unknown} [options.onStarted]
 * @param {(error: Error) => unknown} [options.onFailure]
 * @param {object} [options.executionLimits]
 * @param {AbortSignal} [options.signal]
 */
export async function createOpenCodeServerProcess({
  command = "opencode", execution = createLocalConversationExecution(), env,
  workdir, privateRoot, directory = "", connections = [], port = 0, fetchImpl = globalThis.fetch,
  allowAttachmentDirectories = false, expectedVersion = OPENCODE_EXPECTED_VERSION, readinessTimeoutMs = OPENCODE_READY_TIMEOUT_MS,
  readinessPollMs = OPENCODE_READY_POLL_MS, onStarted = ignoreServerStart, onFailure = ignoreServerFailure, executionLimits, signal
}) {
  if (!env) {
    throw new TypeError("createOpenCodeServerProcess requires the application's environment, such as process.env.");
  }
  if (!path.isAbsolute(workdir || "") || !path.isAbsolute(privateRoot || "")) {
    throw new TypeError("OpenCode server processes require absolute working and private roots.");
  }
  const password = randomBytes(32).toString("base64url");
  const environment = { ...env, OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: password };
  let native;
  let executionId;
  let closing = false;
  let stopped = false;
  let stopPromise = null;
  const unexpectedExit = Promise.withResolvers();
  const logPath = path.join(privateRoot, "opencode-server.log");
  const processHandle = {
    get exited() { return stopped || native?.running === false; },
    // readable-check: allow optional-call - optional operation: an execution host's started process may not keep its logs
    readLogs: () => native?.readLogs?.() || { stderr: "", stdout: "" },
    // readable-check: allow optional-call - optional operation: an execution host's started process may not keep its logs
    hostLogs: () => native?.readLogs?.(),
    async stop() {
      const proof = await execution.stop(executionId, {
        allowMissingRecordScopeRecovery: true,
        reason: "opencode-server-stop",
        termTimeoutMs: OPENCODE_STOP_TIMEOUT_MS
      });
      stopped = proof?.scopeEmpty === true;
      return { ...(proof && typeof proof === "object" ? proof : {}), exited: stopped };
    }
  };
  function stop() {
    if (stopPromise) {
      return stopPromise;
    }
    closing = true;
    const stopping = Promise.resolve().then(async () => {
      const exitProof = executionId
        ? await processHandle.stop()
        : { code: null, exited: true, signal: "", scopeEmpty: true };
      if (exitProof.exited === true) {
        await rm(privateRoot, { force: true, recursive: true });
      }
      return exitProof;
    });
    stopPromise = stopping;
    void stopping.then((proof) => {
      if (proof?.exited !== true && stopPromise === stopping) stopPromise = null;
    }, () => {
      if (stopPromise === stopping) stopPromise = null;
    });
    return stopPromise;
  }
  try {
    await mkdir(privateRoot, { recursive: true, mode: 0o700 });
    for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) {
      if (environment[name]) await mkdir(environment[name], { recursive: true, mode: 0o700 });
    }
    signal?.throwIfAborted();
    await writeFile(logPath, "", { mode: 0o600 });
    const deadline = Date.now() + readinessTimeoutMs;
    // Without a port of its own, OpenCode chooses one as it listens and reports it: a port chosen here and handed to
    // it could be taken by another process before OpenCode listens.
    native = await execution.start({ command, cwd: workdir, env: environment, limits: executionLimits,
      logPath, args: ["serve", "--hostname", OPENCODE_HOST, "--port", String(Number(port) || 0), "--mdns=false"] });
    executionId = native.id;
    await onStarted(native.id);
    const fail = error => {
      if (closing) return;
      unexpectedExit.resolve(error);
      Promise.resolve().then(() => onFailure(error)).catch(() => {});
    };
    native.exited.then(() => fail(new Error("The owned OpenCode process exited."))).catch(fail);
    const selectedPort = Number(port) || await waitForOpenCodePort({ processHandle, logPath, deadline,
      pollMs: readinessPollMs, signal });
    const baseUrl = `http://${OPENCODE_HOST}:${selectedPort}`;
    const client = createOpenCodeServerClient({ baseUrl, password, directory, defaultDirectory: workdir, fetchImpl,
      allowAttachmentDirectories });
    const health = await waitForOpenCodeReady({ client, expectedVersion, processHandle,
      timeoutMs: Math.max(0, deadline - Date.now()), pollMs: readinessPollMs, signal });
    const authenticated = new Set();
    for (const connection of connections) {
      const providerId = normalizeNullableText(connection?.providerId);
      const key = String(connection?.apiKey || "");
      if (!providerId || !key || authenticated.has(providerId)) {
        continue;
      }
      await client.authenticateApiKey(providerId, key, { signal });
      authenticated.add(providerId);
    }
    /** The native terminal's arguments for one conversation in an absolute directory. */
    function attachArguments({ conversationId, directory }) {
      if (!conversationId || !path.isAbsolute(directory || "")) throw new TypeError("An OpenCode terminal requires a conversation and absolute directory.");
      return ["attach", baseUrl, "--dir", directory, "--session", conversationId, "--pure"];
    }
    return Object.freeze({
      client,
      executionId: native.id,
      privateRoot,
      pid: native.pid,
      port: selectedPort,
      environment,
      health: Object.freeze({ ...health }),
      modelProviderIds: Object.freeze([...authenticated]),
      readLogs: processHandle.readLogs,
      stop,
      // Resolves when the process exits without being stopped.
      unexpectedExit: unexpectedExit.promise,
      attachArguments
    });
  } catch (error) {
    error.code ||= "assistant_opencode_start_failed";
    executionId ||= error.executionId;
    error.executionId = executionId;
    if (!native && executionId) {
      try { await onStarted(executionId); }
      catch (bindingError) { error.bindingError = bindingError; }
    }
    try { error.details = processHandle.readLogs(); }
    catch (logError) { error.logError = logError; }
    try { error.stopProof = await stop(); }
    catch (cleanupError) { error.cleanupError = cleanupError; error.stopProof = { scopeEmpty: false }; }
    if (!error.stopProof.scopeEmpty) {
      error.cleanupFailed = true;
      error.retryCleanup = stop;
    }
    throw error;
  }
}

/** The retryable 503 a read of Zen's list ends in, with its tries and what the last one met. */
function openCodeZenCatalogError(cause, tries) {
  const error = new AppError(503, "OpenCode Zen's current model list could not be read. Try again.", {
    cause, code: "assistant_opencode_zen_catalog_unavailable", details: { tries, lastAnswer: cause.message }
  });
  error.retryable = true;
  return error;
}

/** A failed try of Zen's list, and whether another try may answer differently. */
function zenTryError(message, mayChange, cause = undefined) {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { mayChange });
}

async function readOpenCodeZenModelIdsOnce(fetchImpl, timeoutMs) {
  let response;
  try {
    response = await fetchImpl(OPENCODE_ZEN_MODELS_URL, {
      headers: { accept: "application/json" },
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    throw zenTryError(error?.name === "TimeoutError" ? `OpenCode Zen did not answer within ${timeoutMs} ms.` :
      "OpenCode Zen could not be reached.", true, error);
  }
  if (!response?.ok) {
    const status = Number(response?.status) || 0;
    throw zenTryError(`OpenCode Zen returned HTTP ${status}.`, status === 408 || status === 429 || status >= 500);
  }
  let body;
  try {
    body = await readBoundedResponse(response, OPENCODE_ZEN_CATALOG_LIMIT_BYTES);
  } catch (error) {
    throw zenTryError("OpenCode Zen's answer could not be read.", error?.code !== "assistant_opencode_response_too_large", error);
  }
  let payload;
  try {
    payload = JSON.parse(body);
  } catch (error) {
    throw zenTryError("OpenCode Zen returned a model list that is not JSON.", false, error);
  }
  if (!Array.isArray(payload?.data) || payload.data.length === 0) {
    throw zenTryError("OpenCode Zen returned an empty model list.", false);
  }
  const ids = payload.data.map((model) => normalizeNullableText(model?.id));
  const uniqueIds = new Set(ids);
  if (ids.some((id) => !id) || uniqueIds.size !== ids.length) {
    throw zenTryError("OpenCode Zen returned an invalid model list.", false);
  }
  return Object.freeze([...uniqueIds].sort((left, right) => left.localeCompare(right)));
}

/**
 * OpenCode Zen's current model ids, sorted. An answer a moment may change is read again (the constants above say when);
 * the read ends in a retryable 503, `assistant_opencode_zen_catalog_unavailable`, whose details name its tries and
 * what the last one met. `wait` and `now` are the pause and the clock, which tests replace.
 */
export async function readOpenCodeZenModelIds({
  fetchImpl = globalThis.fetch,
  timeoutMs = OPENCODE_ZEN_CATALOG_TIMEOUT_MS,
  wait = delay,
  now = () => Date.now()
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new TypeError("OpenCode Zen catalogue reads require fetch().");
  }
  const limit = Math.max(100, Math.min(30_000, Number(timeoutMs) || 0));
  const deadline = now() + Math.max(OPENCODE_ZEN_CATALOG_DEADLINE_MS, limit);
  for (let tries = 1; ; tries += 1) {
    try {
      return await readOpenCodeZenModelIdsOnce(fetchImpl, Math.max(100, Math.min(limit, deadline - now())));
    } catch (error) {
      const pause = OPENCODE_ZEN_CATALOG_RETRY_DELAYS_MS[tries - 1];
      if (!error.mayChange || pause === undefined || deadline - now() - pause < OPENCODE_ZEN_CATALOG_SHORTEST_TRY_MS) {
        throw openCodeZenCatalogError(error, tries);
      }
      await wait(pause);
    }
  }
}

/**
 * Read OpenCode's provider and agent catalogue through a temporary server.
 * `createServerProcess({ dbPath, privateRoot, providerConnections, workdir })`
 * starts the host's server; it must resolve to `{ client, stop }`.
 */
export async function readOpenCodeCatalog({
  createServerProcess,
  privateRoot = "",
  workdir = ""
} = {}) {
  const normalizedPrivateRoot = path.resolve(normalizeNullableText(privateRoot));
  const normalizedWorkdir = path.resolve(normalizeNullableText(workdir));
  if (!normalizeNullableText(privateRoot) || !normalizeNullableText(workdir)) {
    throw new TypeError("OpenCode catalogue reads require private and working roots.");
  }
  const authRoot = path.join(normalizedPrivateRoot, "data", "opencode");
  await mkdir(authRoot, { mode: 0o700, recursive: true });
  await writeFile(
    path.join(authRoot, "auth.json"),
    `${JSON.stringify({
      [OPENCODE_ZEN_PROVIDER_ID]: {
        key: OPENCODE_ZEN_PUBLIC_API_KEY,
        type: "api"
      }
    })}\n`,
    { mode: 0o600 }
  );
  const server = await createServerProcess({
    dbPath: path.join(normalizedPrivateRoot, "opencode.db"),
    privateRoot: normalizedPrivateRoot,
    providerConnections: [],
    workdir: normalizedWorkdir
  });
  let catalog;
  let readError;
  try {
    const [providers, agents] = await Promise.all([
      server.client.providers({ directory: normalizedWorkdir }),
      server.client.agents({ directory: normalizedWorkdir })
    ]);
    catalog = { agents, providers };
  } catch (error) {
    readError = error;
  }
  const stopped = await server.stop();
  if (stopped?.exited !== true) {
    const error = new Error("The temporary OpenCode catalogue process did not stop cleanly.");
    error.code = "assistant_opencode_catalog_stop_failed";
    throw error;
  }
  if (readError) {
    throw readError;
  }
  return catalog;
}

export async function verifyOpenCodeApiKey({
  apiKey = "",
  agentId = openCodeConversationAgent(),
  prepareCommand,
  modelId = "",
  modelProviderId = "",
  privateRoot = "",
  workdir = ""
} = {}) {
  const key = String(apiKey || "");
  const providerId = normalizeNullableText(modelProviderId);
  const selectedModelId = normalizeNullableText(modelId);
  const normalizedPrivateRoot = path.resolve(normalizeNullableText(privateRoot));
  const normalizedWorkdir = path.resolve(normalizeNullableText(workdir));
  if (!key || !providerId || !selectedModelId || !normalizeNullableText(privateRoot) || !normalizeNullableText(workdir)) {
    throw new TypeError("OpenCode API-key verification requires a key, provider, model, and isolated roots.");
  }
  try {
    await Promise.all([
      mkdir(path.join(normalizedPrivateRoot, "data", "opencode"), {
        mode: 0o700,
        recursive: true
      }),
      mkdir(normalizedWorkdir, { recursive: true })
    ]);
    await writeFile(
      path.join(normalizedPrivateRoot, "data", "opencode", "auth.json"),
      `${JSON.stringify({ [providerId]: { key, type: "api" } })}\n`,
      { mode: 0o600 }
    );
    const commandRunner = prepareCommand({
      providerId,
      modelId: selectedModelId,
      privateRoot: normalizedPrivateRoot,
      workdir: normalizedWorkdir,
      outputTokenMax: OPENCODE_VERIFY_OUTPUT_TOKEN_MAX
    });
    let result;
    try {
      result = await commandRunner({
        args: [
          "run",
          "--pure",
          "--agent",
          agentId,
          "--model",
          `${providerId}/${selectedModelId}`,
          "--format",
          "json",
          "Reply only OK."
        ],
        maxBuffer: OPENCODE_VERIFY_LIMIT_BYTES,
        mode: "capture",
        timeout: OPENCODE_VERIFY_TIMEOUT_MS
      });
    } catch {
      const error = new AppError(503, "OpenCode API-key verification could not run.", {
        code: "assistant_opencode_key_verification_unavailable"
      });
      error.retryable = true;
      throw error;
    }
    if (result?.ok !== true) {
      const exitCode = Number(result?.exitCode);
      const unavailable = result?.timedOut === true ||
        result?.retryable === true ||
        Boolean(normalizeNullableText(result?.code)) ||
        (Number.isSafeInteger(exitCode) && exitCode !== 1);
      const error = unavailable
        ? new AppError(503, "OpenCode API-key verification could not run.", { code: "assistant_opencode_key_verification_unavailable" })
        : new AppError(422, "OpenCode rejected the API-key verification request.", { code: "assistant_opencode_key_verification_failed" });
      error.retryable = unavailable;
      throw error;
    }
    return Object.freeze({ ok: true });
  } finally {
    await rm(normalizedPrivateRoot, { force: true, recursive: true });
  }
}
