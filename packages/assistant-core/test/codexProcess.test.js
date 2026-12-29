import assert from "node:assert/strict";
import fsPromises, { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { randomUUID } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { assertCodexAuthPreflightReady } from "../src/server/conversation/codexAuthPreflight.js";
import { CODEX_APP_SERVER_DEFAULT_ENVIRONMENT, CODEX_APP_SERVER_METADATA_SCHEMA_VERSION, CODEX_APP_SERVER_PROVIDER_ID,
  codexAppServerHelperHomeDir, codexAppServerHelperWorkspaceDir, codexAppServerMetadataPath, codexAppServerSocketPath, codexAppServerTerminalEnvHash, tailTextFile,
  writeCodexAppServerMetadata } from "../src/server/conversation/codexProcess.js";
import { createCodexAppServerRuntime } from "../src/server/conversation/codexRuntime.js";
import { CodexAppServerAgentProvider } from "../src/server/conversation/codexProvider.js";
import { WebSocketServer } from "ws";
import { testEnvironment } from "../../../tooling/test-support/testEnvironment.mjs";

const ONE_MODEL = "printf '%s' '{\"models\":[{\"slug\":\"fixture-model\"}]}'";
// The environment each stand-in Codex gets: never the shell's, which may hold real keys.
const TEST_ENV = Object.freeze(testEnvironment());

/**
 * Starts a runtime, with a stand-in Codex CLI whose `debug models` runs `exporter` and which records each call's home
 * and arguments and each export's working directory, under an execution host that records the launch, with the runtime
 * directory's entries and catalogue at that moment, and reports failure. `prepare` receives the runtime directory first
 * and may return more start options.
 */
async function startRecorded(t, configuration = {}, executionMode = "interactive", exporter = ONE_MODEL, prepare = async () => {}) {
  const dir = await mkdtemp(join(tmpdir(), "jskit-codex-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runtimeDir = join(dir, "runtime");
  await mkdir(runtimeDir);
  const startOptions = await prepare(runtimeDir);
  const calls = join(dir, "calls");
  const exportDirs = join(dir, "export-dirs");
  const codexCommand = join(dir, "codex");
  await writeFile(codexCommand, [
    "#!/bin/sh",
    `printf '%s %s\\n' "$CODEX_HOME" "$*" >> '${calls}'`,
    `if [ "$1 $2" = "debug models" ]; then pwd -P >> '${exportDirs}'; ${exporter}; exit; fi`,
    "exit 1",
    ""
  ].join("\n"), { mode: 0o755 });
  let request = null;
  let launchEntries = null;
  let launchCatalogue = null;
  const runtime = createCodexAppServerRuntime({
    configuration,
    credentials: { identity: async () => "account", generation: async () => "generation", assertCurrent: async () => {} },
    execution: {
      async run(value) {
        request = value;
        launchEntries = (await readdir(runtimeDir)).sort();
        launchCatalogue = await readFile(join(runtimeDir, "models.json"), "utf8").catch(() => null);
        return { ok: false, output: "recorded launch" };
      }
    }
  });
  const error = await runtime.start({ codexCommand, env: TEST_ENV, executionMode, runtimeDir, ...startOptions })
    .then(() => null, (failure) => failure);
  const lines = async (file) => (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { request, error, runtimeDir, calls: () => lines(calls), exportDirs: () => lines(exportDirs), launchEntries, launchCatalogue };
}

// The default start of each execution mode, recorded once for the file: the tests that only read its launch share it.
const fileCleanups = [];
after(async () => { for (const cleanup of fileCleanups.reverse()) await cleanup(); });
const defaultStarts = new Map();
function defaultStart(executionMode) {
  if (!defaultStarts.has(executionMode)) {
    defaultStarts.set(executionMode, startRecorded({ after: cleanup => fileCleanups.push(cleanup) }, {}, executionMode));
  }
  return defaultStarts.get(executionMode);
}

/** The launch a runtime start asks its execution host for. */
async function launchRequest(t, configuration, executionMode = "interactive") {
  const { request, error } = await startRecorded(t, configuration, executionMode);
  assert.match(error?.message ?? "", /recorded launch/);
  return request;
}

test("the default startup script keeps the shared-file umask in launch and process profile", async () => {
  for (const executionMode of ["interactive", "helper"]) {
    const { request, error } = await defaultStart(executionMode);
    assert.match(error?.message ?? "", /recorded launch/);
    assert.match(request.args[1], /^umask 0007\n/);
    assert.equal(request.processProfile.startup, request.args[1]);
  }
});

test("an empty umask inherits the host's own and emits no umask line", async (t) => {
  for (const executionMode of ["interactive", "helper"]) {
    const request = await launchRequest(t, { umask: "" }, executionMode);
    assert.doesNotMatch(request.args[1], /umask/);
    assert.equal(request.processProfile.startup, request.args[1]);
  }
  assert.doesNotMatch((await launchRequest(t, { umask: null })).args[1], /umask/);
  assert.match((await launchRequest(t, { umask: "0022" })).args[1], /^umask 0022\n/);
});

test("main and helper app-servers start with plugin and app background work off", async () => {
  for (const executionMode of ["interactive", "helper"]) {
    const { request } = await defaultStart(executionMode);
    const codexArgs = request.args.slice(request.args.indexOf("app-server"));
    for (const feature of ["plugins", "apps"]) {
      const index = codexArgs.indexOf(`features.${feature}=false`);
      assert.ok(index > 0 && codexArgs[index - 1] === "-c", `${executionMode} app-server disables ${feature}`);
    }
  }
});

test("a host's read hook is the main app-server's PostToolUse hook on shell commands, with hooks on; none without one", async (t) => {
  const request = await launchRequest(t, { commandHookCommand: "node /host/hook.js", readHookCommand: "node /host/hook.js codex" });
  const codexArgs = request.args.slice(request.args.indexOf("app-server"));
  assert.ok(codexArgs.includes("features.hooks=true"));
  const flag = codexArgs.find((arg) => arg.startsWith("hooks.PostToolUse="));
  assert.equal(codexArgs[codexArgs.indexOf(flag) - 1], "-c");
  assert.match(flag, /^hooks\.PostToolUse=\[\{matcher="\^Bash\$",hooks=\[\{type="command",command="node \/host\/hook\.js codex",timeout=30\}\]\}\]$/u);
  const none = await launchRequest(t, { commandHookCommand: "node /host/hook.js" });
  assert.equal(none.args.find((arg) => arg.startsWith("hooks.PostToolUse=")), undefined);
  const helper = await launchRequest(t, { readHookCommand: "node /host/hook.js codex" }, "helper");
  assert.equal(helper.args.find((arg) => arg.startsWith("hooks.PostToolUse=")), undefined);
});

test("a helper app-server starts with the catalogue its start exports from the binary's bundled models, in its own home", async () => {
  const { request, error, runtimeDir, calls, launchCatalogue } = await defaultStart("helper");
  assert.match(error?.message ?? "", /recorded launch/);
  const catalogue = join(runtimeDir, "models.json");
  // Last, after every other override: without it Codex fetches the provider's model list before each turn.
  assert.deepEqual(request.args.slice(-2), ["-c", `model_catalog_json=${JSON.stringify(catalogue)}`]);
  // Read as the launch found it: the failed start then removes it.
  assert.deepEqual(JSON.parse(launchCatalogue).models.map((model) => model.slug), ["fixture-model"]);
  // The bundled definitions: an export that fetches no model list (chatgpt.com, for OpenAI).
  assert.deepEqual(await calls(), [`${codexAppServerHelperHomeDir(runtimeDir)} debug models --bundled -c check_for_update_on_startup=false`]);
});

test("a helper start exports its catalogue in its own home, never where the server runs", async () => {
  const { error, runtimeDir, exportDirs } = await defaultStart("helper");
  assert.match(error?.message ?? "", /recorded launch/);
  // Codex reads a project's configuration from its working directory; the export must read none of the server's.
  assert.notEqual(await realpath(process.cwd()), codexAppServerHelperHomeDir(await realpath(runtimeDir)));
  assert.deepEqual(await exportDirs(), [codexAppServerHelperHomeDir(await realpath(runtimeDir))]);
});

test("a helper start that fails after its catalogue export leaves an empty runtime directory, as its stop leaves none; a managed one keeps its catalogue", async (t) => {
  const helper = await defaultStart("helper");
  assert.match(helper.error?.message ?? "", /recorded launch/);
  assert.ok(helper.launchEntries.includes("models.json") && helper.launchEntries.includes("models.revision"),
    "the helper's start exported its catalogue and revision before its launch");
  assert.deepEqual(await readdir(helper.runtimeDir), []);

  // A managed start's leader reuses its runtime's catalogue until the revision changes, so a failed start keeps it.
  const managed = await startRecorded(t, {}, "interactive", ONE_MODEL, async (runtimeDir) => {
    await writeFile(join(runtimeDir, "models.json"), "managed catalogue");
    await writeFile(join(runtimeDir, "models.revision"), "managed revision");
  });
  assert.match(managed.error?.message ?? "", /recorded launch/);
  assert.equal(await readFile(join(managed.runtimeDir, "models.json"), "utf8"), "managed catalogue");
  assert.equal(await readFile(join(managed.runtimeDir, "models.revision"), "utf8"), "managed revision");
});

test("a helper app-server whose catalogue cannot be exported is refused before it starts", async (t) => {
  const { request, error, runtimeDir } = await startRecorded(t, {}, "helper", "echo broken >&2; false");
  assert.equal(request, null, "no launch without a catalogue");
  assert.equal(error?.code, "codex_helper_runtime_start_failed");
  assert.equal(error?.message, "Codex isolated helper runtime could not export its model catalogue.");
  // Refused, it leaves no helper home, workspace, log or catalogue.
  assert.deepEqual(await readdir(runtimeDir), []);
  assert.equal(error?.cleanupRequired, false);
});

test("a helper whose provider home cannot be copied is refused and leaves no helper home, workspace, log or catalogue", async (t) => {
  const { request, error, runtimeDir } = await startRecorded(t, {}, "helper", ONE_MODEL, async (runtimeDir) => {
    // A provider home without its config.toml cannot be copied.
    const toolHomeSource = join(runtimeDir, "..", "tool-home");
    await mkdir(join(toolHomeSource, ".codex"), { recursive: true });
    return { providerHome: true, toolHomeSource };
  });
  assert.equal(request, null, "no launch without the provider home");
  assert.equal(error?.code, "codex_helper_runtime_start_failed");
  assert.equal(error?.message, "Codex isolated helper runtime could not copy the provider home.");
  assert.deepEqual(await readdir(runtimeDir), []);
  assert.equal(error?.cleanupRequired, false);
});

test("a helper whose workspace cannot be created is refused and leaves no helper home, workspace, log or catalogue", async (t) => {
  const { request, error, runtimeDir } = await startRecorded(t, {}, "helper", ONE_MODEL, async (runtimeDir) => {
    // The workspace's creation fails as a read-only or full disk fails it, once the home's has gone ahead.
    const workspace = codexAppServerHelperWorkspaceDir(runtimeDir);
    const { mkdir: created } = fsPromises;
    fsPromises.mkdir = async (target, options) => {
      if (target !== workspace) return created(target, options);
      throw Object.assign(new Error(`EACCES: permission denied, mkdir '${target}'`), { code: "EACCES" });
    };
    syncBuiltinESMExports();
    t.after(() => {
      fsPromises.mkdir = created;
      syncBuiltinESMExports();
    });
  });
  assert.equal(request, null, "no launch without the workspace");
  assert.equal(error?.code, "EACCES");
  assert.deepEqual(await readdir(runtimeDir), []);
  assert.equal(error?.cleanupRequired, false);
});

/** A file's bytes, or the kind of anything else. */
async function entryValue(entry, file) {
  if (entry.isFile()) return (await readFile(file)).toString("base64");
  if (entry.isSocket()) return "socket";
  return entry.isDirectory() ? "directory" : "other";
}

/** Every entry under `dir`, by relative path. */
async function snapshot(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const values = await Promise.all(entries.map(async (entry) => {
    const file = join(entry.parentPath, entry.name);
    return [file.slice(dir.length + 1), await entryValue(entry, file)];
  }));
  return Object.fromEntries(values.sort(([a], [b]) => a.localeCompare(b)));
}

test("a helper start that finds its socket still owned refuses before it changes anything of the owner's", async (t) => {
  let before = null;
  const { request, error, runtimeDir, calls } = await startRecorded(t, {}, "helper", ONE_MODEL, async (runtimeDir) => {
    // A live owner whose runtime.json ensure could not read (a missing or unreadable one) reaches a start with its
    // socket undrained. It accepts connections and never answers, so the start cannot prove it gone.
    const owned = {
      "codex-home/auth.json": "the owner's sign-in",
      "codex-home/config.toml": "model = \"owner\"\n",
      "workspace/notes.txt": "the owner's work",
      "app-server.log": "the owner's log\n",
      "models.json": "{\"models\":[{\"slug\":\"owner-model\"}]}",
      "models.revision": "owner revision",
      "runtime.json": "{\"owner\":true}"
    };
    for (const [name, content] of Object.entries(owned)) {
      await mkdir(join(runtimeDir, name, ".."), { recursive: true });
      await writeFile(join(runtimeDir, name), content);
    }
    const connections = new Set();
    const owner = createServer((connection) => connections.add(connection));
    await new Promise((resolve) => owner.listen(join(runtimeDir, "app-server.sock"), resolve));
    t.after(() => new Promise((resolve) => {
      for (const connection of connections) connection.destroy();
      owner.close(resolve);
    }));
    before = await snapshot(runtimeDir);
  });
  assert.equal(request, null, "no launch beside a live owner");
  assert.equal(error?.code, "codex_app_server_socket_owner_unverified");
  assert.equal(before["app-server.sock"], "socket");
  assert.deepEqual(await snapshot(runtimeDir), before);
  assert.deepEqual(await calls(), [], "no catalogue export");
});

test("a non-octal umask is refused before it reaches the startup script", () => {
  assert.throws(() => createCodexAppServerRuntime({
    configuration: { umask: "0007; touch /tmp/x" },
    credentials: {},
    execution: {}
  }), /umask must be octal/);
});

test("each removed cross-process option throws a TypeError naming itself and where to remove it from", () => {
  const removed = (key, where) => ({ name: "TypeError",
    message: `\`${key}\` was removed: a Codex app-server ends with its server; remove it from the runtime ${where} (see the assistant-core CHANGELOG).` });
  for (const key of ["stopOwned", "authoritative", "processGroupIsAlive"]) {
    assert.throws(() => createCodexAppServerRuntime({ credentials: {}, execution: { run: async () => ({}), [key]: undefined } }),
      removed(key, "execution"));
  }
  assert.throws(() => createCodexAppServerRuntime({ credentials: {}, execution: {}, configuration: { commandHashEnvironmentName: "HASH" } }),
    removed("commandHashEnvironmentName", "configuration"));
  for (const key of ["processIdentityInspector", "signalProcessGroup", "verifyOwnerScope", "processGroupIsAlive"]) {
    assert.throws(() => new CodexAppServerAgentProvider({}, { credentials: {}, parameters: { runtimeDir: "/tmp/runtime", [key]: false } }),
      removed(key, "parameters"));
  }
  assert.doesNotThrow(() => new CodexAppServerAgentProvider({}, { credentials: {}, parameters: { runtimeDir: "/tmp/runtime" } }));
});

test("each removed cross-process option passed to a runtime call throws a TypeError naming itself and the call, before anything runs", async (t) => {
  const runtimeDir = await runtimeDirectory(t, "codex-app-server");
  const used = [];
  const runtime = standInRuntime({
    async run(request) { used.push(["run", request]); return { ok: false }; },
    async stop(executionId) { used.push(["stop", executionId]); return { ok: true, scopeEmpty: true }; }
  });
  const removed = (key, call) => ({ name: "TypeError",
    message: `\`${key}\` was removed: a Codex app-server ends with its server; remove it from the runtime \`${call}\` options (see the assistant-core CHANGELOG).` });
  for (const key of ["processIdentityInspector", "signalProcessGroup", "verifyOwnerScope", "processGroupIsAlive"]) {
    const options = { runtimeDir, env: TEST_ENV, [key]: undefined };
    await assert.rejects(runtime.ensure(options), removed(key, "ensure"));
    await assert.rejects(runtime.start(options), removed(key, "start"));
    await assert.rejects(runtime.stop(options), removed(key, "stop"));
    await assert.rejects(runtime.isLive({}, options), removed(key, "isLive"));
    await assert.rejects(runtime.cleanupFailedStart(runtimeDir, { executionId: "execution" }, options), removed(key, "cleanupFailedStart"));
  }
  assert.deepEqual(used, []);
  assert.deepEqual(await readdir(runtimeDir), [], "nothing written in the runtime directory");
  // A call without them runs: a stop with nothing recorded in its directory proves no app-server of this process left.
  assert.equal((await runtime.stop({ runtimeDir })).processExitVerified, true);
});

const HELPER_MODE_REMOVED = "Codex helpers run as scoped turns (`runScopedTurn`) on the interactive app-server";

test("the removed `executionMode` throws a TypeError naming itself and where to remove it from, whatever its value", () => {
  const removed = (where) => ({ name: "TypeError",
    message: `\`executionMode\` was removed: ${HELPER_MODE_REMOVED}; remove it from the ${where} (see the assistant-core CHANGELOG).` });
  for (const executionMode of ["helper", "interactive", "", undefined]) {
    assert.throws(() => new CodexAppServerAgentProvider({ executionMode }, { credentials: {}, parameters: { runtimeDir: "/tmp/runtime" } }),
      removed("Codex provider options"), String(executionMode));
    assert.throws(() => new CodexAppServerAgentProvider({}, { credentials: {}, parameters: { runtimeDir: "/tmp/runtime", executionMode } }),
      removed("runtime parameters"), String(executionMode));
  }
  assert.doesNotThrow(() => new CodexAppServerAgentProvider({ helperWorkdir: "/tmp/helper" }, { credentials: {}, parameters: { runtimeDir: "/tmp/runtime" } }));
});

test("the removed `executionMode` passed to a runtime call, and `helper` in the started runtime a failed start's cleanup gets, throw before anything runs", async (t) => {
  const runtimeDir = await runtimeDirectory(t, "codex-app-server");
  const used = [];
  const runtime = standInRuntime({
    async run(request) { used.push(["run", request]); return { ok: false }; },
    async stop(executionId) { used.push(["stop", executionId]); return { ok: true, scopeEmpty: true }; }
  });
  const removed = (call) => ({ name: "TypeError",
    message: `\`executionMode\` was removed: ${HELPER_MODE_REMOVED}; remove it from the runtime \`${call}\` options (see the assistant-core CHANGELOG).` });
  for (const executionMode of ["helper", undefined]) {
    const options = { runtimeDir, env: TEST_ENV, executionMode };
    await assert.rejects(runtime.ensure(options), removed("ensure"));
    await assert.rejects(runtime.start(options), removed("start"));
    await assert.rejects(runtime.stop(options), removed("stop"));
    await assert.rejects(runtime.isLive({}, options), removed("isLive"));
    await assert.rejects(runtime.cleanupFailedStart(runtimeDir, { executionId: "execution" }, options), removed("cleanupFailedStart"));
  }
  for (const helper of [true, false]) {
    await assert.rejects(runtime.cleanupFailedStart(runtimeDir, { executionId: "execution", helper }, { runtimeDir, env: TEST_ENV }), {
      name: "TypeError",
      message: `\`helper\` was removed: ${HELPER_MODE_REMOVED}; remove it from the started runtime given to \`cleanupFailedStart\` (see the assistant-core CHANGELOG).`
    });
  }
  assert.deepEqual(used, []);
  assert.deepEqual(await readdir(runtimeDir), [], "nothing written in the runtime directory");
});

test("the Codex sign-in check names itself to the execution host", async () => {
  let request;
  const execution = { async run(value) { request = value; return { ok: true, exitCode: 0, output: "{}" }; } };
  await assertCodexAuthPreflightReady({ codexCommand: process.execPath, env: TEST_ENV }, { execution });
  assert.equal(request.mode, "capture");
  assert.deepEqual(request.args.slice(-2), ["debug", "models"]);
  assert.deepEqual(request.execution, { label: "Checking the Codex sign-in", operationId: "codex-auth-preflight" });
});

test("a Codex sign-in check whose output says the sign-in was invalidated marks it invalid and asks for a reconnect; another failure says what Codex said", async () => {
  const marked = [];
  const reconnects = [];
  const credentials = {
    async markInvalid(input) { marked.push(input); },
    reconnectError(input) { reconnects.push(input); return Object.assign(new Error("Reconnect Codex."), { code: "fixture_reconnect" }); }
  };
  const check = (result, reason) => assertCodexAuthPreflightReady({ codexCommand: process.execPath, env: TEST_ENV },
    { execution: { run: async () => result }, credentials, ...(reason ? { reason } : {}) });

  await assert.rejects(check({ ok: false, exitCode: 1, stderr: "error: token_invalidated", stdout: "" }, "fixture-turn"), { code: "fixture_reconnect" });
  assert.deepEqual(marked, [{ reason: "fixture-turn" }]);
  assert.deepEqual(reconnects, [{ modelProviderId: "", observed: "error: token_invalidated" }]);
  // A run that exits 0 but reports a 401 is still a sign-in to reconnect.
  await assert.rejects(check({ ok: true, exitCode: 0, output: "HTTP error: 401 Unauthorized" }), { code: "fixture_reconnect" });
  assert.deepEqual(marked.at(-1), { reason: "codex-auth-preflight" });

  await assert.rejects(check({ ok: false, exitCode: 2, output: "model catalogue unreachable" }), { message: "model catalogue unreachable" });
  await assert.rejects(check({ ok: false, exitCode: 2, output: "" }), { message: "Codex auth preflight failed." });
  await assert.rejects(assertCodexAuthPreflightReady({ codexCommand: process.execPath, env: TEST_ENV },
    { execution: { run: async () => { throw new Error("spawn EACCES"); } }, credentials }), { message: "spawn EACCES" });
  assert.equal(marked.length, 2, "a failure that is not an invalidated sign-in keeps the credentials");
});

test("the tail of a long log reads only its last bytes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-log-tail-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const logPath = join(directory, "app-server.log");
  // Three megabytes of earlier output, then a reconnect marker in two-byte characters.
  const ending = `${"é".repeat(3_000)} reconnect marker`;
  await writeFile(logPath, `${"earlier output line\n".repeat(160_000)}${ending}`);
  const { readFile: reads } = fsPromises;
  fsPromises.readFile = async (target, options) => {
    if (target === logPath) throw new Error("The tail must not read the whole log.");
    return reads(target, options);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fsPromises.readFile = reads;
    syncBuiltinESMExports();
  });
  const tail = await tailTextFile(logPath, 4096);
  // The last 4096 bytes hold 17 of the marker and 4079 of two-byte characters: the one cut at the start is dropped.
  assert.equal(Buffer.byteLength(tail), 4095);
  assert.equal(tail, `${"é".repeat(2_039)} reconnect marker`);
  assert.equal(await tailTextFile(join(directory, "absent.log")), "");
});

test("a runtime preparation that waits on another caller's failed one runs its own", async (t) => {
  const runtimeDir = await mkdtemp(join(tmpdir(), "codex-runtime-prepare-"));
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));
  const firstIdentity = Promise.withResolvers();
  const identities = [];
  const runtime = createCodexAppServerRuntime({
    credentials: {
      async identity(options) {
        identities.push(options.caller);
        if (options.caller === "first") return firstIdentity.promise;
        // The waiter's own preparation stops here, with its own failure.
        throw new Error("second caller's own credentials");
      },
      generation: async () => "generation",
      assertCurrent: async () => {}
    },
    execution: {}
  });
  const first = runtime.ensure({ runtimeDir, caller: "first" }).then(() => null, (error) => error);
  const second = runtime.ensure({ runtimeDir, caller: "second" }).then(() => null, (error) => error);
  await Promise.resolve();
  firstIdentity.reject(new Error("first caller's stale credentials"));
  assert.match((await first)?.message ?? "", /first caller's stale credentials/);
  assert.match((await second)?.message ?? "", /second caller's own credentials/,
    "the waiter rechecks with its own options instead of inheriting the other caller's failure");
  assert.deepEqual(identities, ["first", "second"]);
});

// Above Linux's largest process id, so no process ever has it.
const NO_PROCESS = 2 ** 30;
const compatibility = { attachmentHostRoot: "", executionContextHash: "", runtimesHash: "" };

/** A runtime directory of the test's own. */
async function runtimeDirectory(t, name = "runtime") {
  const root = await mkdtemp(join(tmpdir(), "jskit-codex-launch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtimeDir = join(root, name);
  await mkdir(runtimeDir);
  return runtimeDir;
}

/** Answers initialize on `socketPath` as a Codex app-server does, until the returned close (also run after the test). */
async function answerInitialize(t, socketPath) {
  const server = createHttpServer();
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket) => socket.on("message", (data) => {
    const { id, method } = JSON.parse(data);
    if (method === "initialize") socket.send(JSON.stringify({ id, result: {} }));
  }));
  await new Promise((resolve) => server.listen(socketPath, resolve));
  let closed = null;
  const close = () => {
    closed ??= (async () => {
      for (const socket of sockets.clients) socket.terminate();
      await new Promise((resolve) => server.close(resolve));
    })();
    return closed;
  };
  t.after(close);
  return close;
}

/**
 * An execution host whose launch stands in for a Codex app-server in `runtimeDir`: it answers initialize on the
 * runtime's socket unless `serve` is false, and writes the history adapter's descriptor for `adapterToken(runtimeToken)`, as the leader does.
 * It writes `log` to the launch's log. Its stop ends that stand-in, and runs `alsoStops` (an earlier server's
 * app-server it ends too), and proves its exit unless `stopProves` is false. `events` records each launch and stop.
 */
function standInExecution(t, runtimeDir, {
  serve = true, adapterToken = (token) => token, stopProves = true, log = "", alsoStops = async () => {}
} = {}) {
  const launches = [];
  const stops = [];
  const stopOptions = [];
  const events = [];
  let close = async () => {};
  const execution = {
    async run(request) {
      events.push("launch");
      launches.push(request);
      if (log) await writeFile(request.logPath, log);
      const runtimeToken = request.baseEnv[CODEX_APP_SERVER_DEFAULT_ENVIRONMENT.runtimeToken];
      if (serve) close = await answerInitialize(t, codexAppServerSocketPath(runtimeDir));
      const token = adapterToken(runtimeToken);
      await writeFile(join(runtimeDir, "history-adapter.json"), JSON.stringify({ runtimeToken: token, baseUrl: `http://127.0.0.1:4100/${token}/v2` }));
      return { ok: true, pid: NO_PROCESS, execution: { id: "launched" } };
    },
    async stop(id, options) {
      events.push(`stop ${id}`);
      stops.push(id);
      stopOptions.push(options);
      if (stopProves) {
        await close();
        await alsoStops();
      }
      return { ok: true, scopeEmpty: stopProves };
    }
  };
  return { execution, launches, stops, stopOptions, events };
}

function standInRuntime(execution, credentials = {}) {
  return createCodexAppServerRuntime({ execution, credentials: { identity: async () => "account", generation: async () => "generation",
    assertCurrent: async () => {}, observeFailure: async () => {}, ...credentials } });
}

test("a start whose Unix socket path is too long for the OS is refused before its launch", async (t) => {
  const runtimeDir = await runtimeDirectory(t, "r".repeat(120));
  const { execution, launches } = standInExecution(t, runtimeDir);
  await assert.rejects(standInRuntime(execution).start({ codexCommand: "codex", env: TEST_ENV, runtimeDir, compatibility }),
    { message: new RegExp(`^Codex app-server Unix socket path is too long for this OS: ${codexAppServerSocketPath(runtimeDir)} \\(\\d+ bytes, max 10[37]\\)\\. `) });
  assert.deepEqual(launches, []);
});

test("a launch that never becomes ready is stopped and refused with its log's tail, and its failure is reported to the credentials", async (t) => {
  const runtimeDir = await runtimeDirectory(t);
  const { execution, stops } = standInExecution(t, runtimeDir, { serve: false, log: "the stand-in never listened" });
  const observed = [];
  const runtime = standInRuntime(execution, { observeFailure: async (logTail) => { observed.push(logTail); } });
  // The launch never listens, so the start waits out its readiness deadline: the shortest the option allows here.
  await assert.rejects(runtime.start({ codexCommand: "codex", env: TEST_ENV, runtimeDir, compatibility, readyTimeoutMs: 200, readyPollMs: 20 }), {
    code: "codex_app_server_ready_timeout", cleanupRequired: false, retryable: false,
    message: `Codex app-server did not become ready at unix://${codexAppServerSocketPath(runtimeDir)}.\nRecent log output:\nthe stand-in never listened`
  });
  assert.deepEqual(stops, ["launched"]);
  assert.deepEqual(observed, ["the stand-in never listened"]);
});

test("a ready launch whose history adapter names another runtime is stopped; one whose stop is not proved needs cleanup", async (t) => {
  for (const stopProves of [true, false]) {
    const runtimeDir = await runtimeDirectory(t);
    const { execution, stops } = standInExecution(t, runtimeDir, { adapterToken: () => randomUUID(), stopProves });
    const error = await standInRuntime(execution).start({ codexCommand: "codex", env: TEST_ENV, runtimeDir, compatibility })
      .then(() => assert.fail("The start must be refused."), (failure) => failure);
    if (stopProves) {
      assert.equal(error.message, "Codex history adapter did not confirm the current runtime.");
      assert.equal(error.cleanupRequired, undefined);
    } else {
      assert.equal(error.message, "Codex app-server authentication changed and its execution could not be drained.");
      assert.equal(error.code, "codex_app_server_cleanup_required");
      assert.equal(error.cleanupRequired, true);
      assert.equal(error.cause.message, "Codex history adapter did not confirm the current runtime.");
    }
    assert.deepEqual(stops, ["launched"]);
  }
});

test("a started runtime whose metadata cannot be published is stopped and refused, needing cleanup when its stop is not proved", async (t) => {
  const helperCommand = join(await runtimeDirectory(t, "bin"), "codex");
  await writeFile(helperCommand, `#!/bin/sh\nif [ "$1 $2" = "debug models" ]; then ${ONE_MODEL}; exit; fi\nexit 1\n`, { mode: 0o755 });
  for (const [executionMode, stopProves, code, message] of [
    ["interactive", true, "codex_app_server_metadata_failed", "Codex app-server runtime could not be published safely."],
    ["helper", true, "codex_helper_runtime_metadata_failed", "Codex isolated helper runtime metadata could not be recorded."],
    ["interactive", false, "codex_app_server_cleanup_required", "Codex app-server runtime could not be published safely."],
    ["helper", false, "codex_helper_runtime_cleanup_required", "Codex isolated helper runtime metadata could not be recorded."]
  ]) {
    const runtimeDir = await runtimeDirectory(t);
    const { execution, launches, stops } = standInExecution(t, runtimeDir, { stopProves });
    const unwritable = new Error("The runtime's disk is full.");
    const error = await standInRuntime(execution).ensure({ codexCommand: helperCommand, env: TEST_ENV, runtimeDir, compatibility, executionMode,
      runtimeMetadataWriter: async () => { throw unwritable; } }).then(() => assert.fail("The start must be refused."), (failure) => failure);
    const label = `${executionMode}, stop ${stopProves ? "proved" : "not proved"}`;
    assert.deepEqual({ code: error.code, message: error.message, cleanupRequired: error.cleanupRequired, retryable: error.retryable, cause: error.cause },
      { code, message, cleanupRequired: !stopProves, retryable: false, cause: unwritable }, label);
    assert.equal(launches.length, 1, label);
    assert.deepEqual(stops, ["launched"], label);
  }
});

/**
 * A runtime.json exactly as 0.2.174 wrote it, of an earlier server's app-server in `runtimeDir` under the execution
 * `earlier`: schema 19, running, its runtime token only inside its process identity. Its schema alone already keeps
 * it from being reused.
 */
function earlierServerRuntime(runtimeDir) {
  const runtimeToken = randomUUID();
  const socketPath = codexAppServerSocketPath(runtimeDir);
  return {
    accountIdentitySignature: "account", attachmentHostRoot: "", authStateSignature: "generation", endpoint: `unix://${socketPath}`,
    executionContextHash: "", executionId: "earlier", executionMode: "interactive", healthz: "",
    historyAdapterBaseUrl: `http://127.0.0.1:4100/${runtimeToken}/v2`, logPath: join(runtimeDir, "app-server.log"), pid: NO_PROCESS,
    processCwd: runtimeDir,
    processIdentity: { version: 1, platform: "linux-proc", commandHash: "0123456789ab", runtimeToken, startTimeTicks: "123456" },
    processState: "running", provider: CODEX_APP_SERVER_PROVIDER_ID, readyz: "", runtimeDir, runtimesHash: "", schemaVersion: 19, socketPath,
    startedAt: "2026-11-30T09:00:00.000Z", terminalEnvHash: codexAppServerTerminalEnvHash(), toolHomeSource: "", transport: "unix"
  };
}

/**
 * A runtime.json of this release's schema, well-formed for this runtime's options, of an app-server an earlier server
 * on the same release started in `runtimeDir` under the execution `earlier`: only who started it keeps it from being
 * reused.
 */
function sameReleaseEarlierServerRuntime(runtimeDir) {
  const { processIdentity, ...record } = earlierServerRuntime(runtimeDir);
  return { ...record, runtimeToken: processIdentity.runtimeToken, schemaVersion: CODEX_APP_SERVER_METADATA_SCHEMA_VERSION };
}

const pathExists = (file) => fsPromises.stat(file).then(() => true, () => false);

test("a runtime.json an earlier server wrote is never reused: its execution is stopped before one launch replaces it", async (t) => {
  const runtimeDir = await runtimeDirectory(t);
  const earlier = earlierServerRuntime(runtimeDir);
  await writeCodexAppServerMetadata(runtimeDir, earlier);
  const closeEarlier = await answerInitialize(t, earlier.socketPath);
  const { execution, launches, stopOptions, events } = standInExecution(t, runtimeDir, { alsoStops: closeEarlier });
  const ensured = await standInRuntime(execution).ensure({ codexCommand: "codex", env: TEST_ENV, runtimeDir, compatibility });
  assert.equal(ensured.reused, false, "the earlier server's app-server answered on its socket and was not reused");
  assert.deepEqual(events, ["stop earlier", "launch"]);
  assert.equal(stopOptions[0].allowMissingRecordScopeRecovery, true);
  assert.equal(launches.length, 1);
  const replaced = JSON.parse(await readFile(codexAppServerMetadataPath(runtimeDir), "utf8"));
  assert.equal(replaced.schemaVersion, CODEX_APP_SERVER_METADATA_SCHEMA_VERSION);
  assert.equal(replaced.executionId, "launched");
  assert.match(replaced.runtimeToken, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
  assert.equal(replaced.historyAdapterBaseUrl, `http://127.0.0.1:4100/${replaced.runtimeToken}/v2`);
  assert.notEqual(replaced.historyAdapterBaseUrl, earlier.historyAdapterBaseUrl);
});

test("a runtime whose earlier server's app-server cannot be proved stopped refuses to start a replacement", async (t) => {
  const runtimeDir = await runtimeDirectory(t);
  const earlier = earlierServerRuntime(runtimeDir);
  await writeCodexAppServerMetadata(runtimeDir, earlier);
  await answerInitialize(t, earlier.socketPath);
  const { execution, launches, stops } = standInExecution(t, runtimeDir, { stopProves: false });
  await assert.rejects(standInRuntime(execution).ensure({ codexCommand: "codex", env: TEST_ENV, runtimeDir, compatibility }), {
    code: "codex_app_server_cleanup_required", cleanupRequired: true, retryable: false,
    message: "JSKIT found a Codex app-server an earlier server started and could not prove that its execution was stopped. It refused to start a replacement because two assistant processes could damage the session or worsen resource pressure."
  });
  assert.deepEqual(stops, ["earlier"]);
  assert.deepEqual(launches, [], "No replacement is launched");
  assert.deepEqual(JSON.parse(await readFile(codexAppServerMetadataPath(runtimeDir), "utf8")), earlier, "The earlier runtime.json is kept");
});

test("an earlier server's app-server whose stop empties its scope but whose socket still answers is busy, retryable, with nothing launched", async (t) => {
  const runtimeDir = await runtimeDirectory(t);
  const earlier = earlierServerRuntime(runtimeDir);
  await writeCodexAppServerMetadata(runtimeDir, earlier);
  await answerInitialize(t, earlier.socketPath);
  // Its stop proves the scope empty, yet something still answers on the socket.
  const { execution, launches, stops } = standInExecution(t, runtimeDir);
  await assert.rejects(standInRuntime(execution).ensure({ codexCommand: "codex", env: TEST_ENV, runtimeDir, compatibility }), {
    code: "codex_app_server_runtime_busy", retryable: true, messageCode: "assistant.codex.stillReconnecting"
  });
  assert.deepEqual(stops, ["earlier"]);
  assert.deepEqual(launches, []);
  assert.deepEqual(JSON.parse(await readFile(codexAppServerMetadataPath(runtimeDir), "utf8")), earlier);
});

test("a runtime this process started is reused in process, launching once", async (t) => {
  const runtimeDir = await runtimeDirectory(t);
  const { execution, launches, stops } = standInExecution(t, runtimeDir);
  const runtime = standInRuntime(execution);
  const ensure = () => runtime.ensure({ codexCommand: "codex", env: TEST_ENV, runtimeDir, compatibility });
  const first = await ensure();
  const second = await ensure();
  assert.deepEqual([first.reused, second.reused], [false, true]);
  assert.equal(second.runtimeToken, first.runtimeToken);
  // Another runtime of this process reuses it too: what counts is the process that started it.
  assert.equal((await standInRuntime(execution).ensure({ codexCommand: "codex", env: TEST_ENV, runtimeDir, compatibility })).reused, true);
  assert.equal(launches.length, 1);
  assert.deepEqual(stops, []);
});

test("an ensure and a stop on one runtime directory run one after the other", async (t) => {
  const runtimeDir = await runtimeDirectory(t, "codex-app-server");
  const { execution, events } = standInExecution(t, runtimeDir);
  execution.prepare = async () => { events.push("prepare"); };
  const identity = Promise.withResolvers();
  const runtime = standInRuntime(execution, { identity: () => { events.push("ensure"); return identity.promise; } });
  const ensuring = runtime.ensure({ codexCommand: "codex", env: TEST_ENV, runtimeDir, compatibility });
  const stopping = runtime.stop({ runtimeDir });
  // Let the stop run as far as it can while the ensure waits for its account.
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["ensure"], "the stop waits for the ensure");
  identity.resolve("account");
  assert.equal((await ensuring).reused, false);
  const stopped = await stopping;
  assert.equal(stopped.processExitVerified, true);
  assert.deepEqual(events, ["ensure", "prepare", "launch", "prepare", "stop launched"]);
});

test("a runtime.json of this release an earlier server wrote is never reused: its execution is stopped before one launch replaces it", async (t) => {
  const runtimeDir = await runtimeDirectory(t);
  const earlier = sameReleaseEarlierServerRuntime(runtimeDir);
  await writeCodexAppServerMetadata(runtimeDir, earlier);
  const closeEarlier = await answerInitialize(t, earlier.socketPath);
  const { execution, launches, stopOptions, events } = standInExecution(t, runtimeDir, { alsoStops: closeEarlier });
  const ensured = await standInRuntime(execution).ensure({ codexCommand: "codex", env: TEST_ENV, runtimeDir, compatibility });
  assert.equal(ensured.reused, false, "its token is not one this process started");
  assert.notEqual(ensured.runtimeToken, earlier.runtimeToken);
  assert.deepEqual(events, ["stop earlier", "launch"]);
  assert.equal(stopOptions[0].allowMissingRecordScopeRecovery, true);
  assert.equal(launches.length, 1);
});

/** A stand-in runtime whose credentials' generation is whatever `generation.value` holds when it is asked. */
function runtimeWithGeneration(execution) {
  const generation = { value: "generation" };
  return { generation, runtime: standInRuntime(execution, { generation: async () => generation.value }) };
}

test("a runtime this process started that is no longer reusable and whose stop is not proved refuses a replacement", async (t) => {
  const runtimeDir = await runtimeDirectory(t);
  const { execution, launches, stops } = standInExecution(t, runtimeDir, { stopProves: false });
  const { generation, runtime } = runtimeWithGeneration(execution);
  const ensure = () => runtime.ensure({ codexCommand: "codex", env: TEST_ENV, runtimeDir, compatibility });
  const first = await ensure();
  generation.value = "a later generation";
  await assert.rejects(ensure(), {
    code: "codex_app_server_process_identity_unverified", cleanupRequired: true, retryable: false,
    message: "JSKIT found an earlier Codex app-server but could not prove that its owned execution was stopped. It refused to start a replacement because two assistant processes could damage the session or worsen resource pressure."
  });
  assert.deepEqual(stops, ["launched"]);
  assert.equal(launches.length, 1, "No replacement is launched");
  assert.equal(JSON.parse(await readFile(codexAppServerMetadataPath(runtimeDir), "utf8")).runtimeToken, first.runtimeToken,
    "Its runtime.json is kept");
});

test("a runtime this process started, stopped by an ensure whose replacement fails to launch, is no longer one a stop waits for", async (t) => {
  const runtimeDir = await runtimeDirectory(t, "codex-app-server");
  const { execution, stops } = standInExecution(t, runtimeDir);
  const launch = execution.run;
  let launched = 0;
  execution.run = async (request) => (launched++ ? { ok: false, output: "the replacement could not launch" } : launch(request));
  const { generation, runtime } = runtimeWithGeneration(execution);
  const ensure = () => runtime.ensure({ codexCommand: "codex", env: TEST_ENV, runtimeDir, compatibility });
  await ensure();
  generation.value = "a later generation";
  await assert.rejects(ensure(), { code: "codex_app_server_start_failed", message: "the replacement could not launch" });
  assert.deepEqual(stops, ["launched"]);
  assert.equal(await pathExists(codexAppServerMetadataPath(runtimeDir)), false);
  const stopped = await runtime.stop({ runtimeDir });
  assert.equal(stopped.processExitVerified, true, "its stop was proved, so nothing this process started remains");
});

test("a runtime this process started, removed by a failed start's cleanup, is no longer one a stop waits for", async (t) => {
  const runtimeDir = await runtimeDirectory(t, "codex-app-server");
  const { execution, stops } = standInExecution(t, runtimeDir);
  const runtime = standInRuntime(execution);
  const ensured = await runtime.ensure({ codexCommand: "codex", env: TEST_ENV, runtimeDir, compatibility });
  // As a provider does when its first connection to a just-ensured runtime fails.
  const cleanup = await runtime.cleanupFailedStart(runtimeDir, {
    executionId: ensured.executionId, pid: ensured.pid, runtimeToken: ensured.runtimeToken
  }, {});
  assert.deepEqual([cleanup.processExitVerified, cleanup.cleanupFailed], [true, false]);
  assert.deepEqual(stops, ["launched"]);
  assert.equal(await pathExists(codexAppServerMetadataPath(runtimeDir)), false);
  const stopped = await runtime.stop({ runtimeDir });
  assert.equal(stopped.processExitVerified, true, "its cleanup proved it stopped, so nothing this process started remains");
  assert.deepEqual(stops, ["launched"]);
});

test("a stop of a runtime.json as 0.2.174 wrote it, with no ensure first, stops its execution and removes its runtime", async (t) => {
  const runtimeDir = await runtimeDirectory(t, "codex-app-server");
  const earlier = earlierServerRuntime(runtimeDir);
  await writeCodexAppServerMetadata(runtimeDir, earlier);
  const closeEarlier = await answerInitialize(t, earlier.socketPath);
  const { execution, launches, stops, stopOptions } = standInExecution(t, runtimeDir, { alsoStops: closeEarlier });
  const stopped = await standInRuntime(execution).stop({ runtimeDir });
  assert.deepEqual([stopped.processExitVerified, stopped.runtimeDirRemoved], [true, true]);
  assert.deepEqual(stops, ["earlier"]);
  assert.equal(stopOptions[0].allowMissingRecordScopeRecovery, true);
  assert.deepEqual(launches, []);
  assert.equal(await pathExists(codexAppServerMetadataPath(runtimeDir)), false);
  assert.equal(await pathExists(earlier.socketPath), false);
});

test("a stop of an earlier server's runtime whose socket still answers after its execution's stop is busy, with its files kept", async (t) => {
  for (const [shape, record] of [["as 0.2.174 wrote it", earlierServerRuntime], ["of this release", sameReleaseEarlierServerRuntime]]) {
    const runtimeDir = await runtimeDirectory(t, "codex-app-server");
    const earlier = record(runtimeDir);
    await writeCodexAppServerMetadata(runtimeDir, earlier);
    await answerInitialize(t, earlier.socketPath);
    // Its stop proves the scope empty, yet something still answers on the socket.
    const { execution, stops } = standInExecution(t, runtimeDir);
    await assert.rejects(standInRuntime(execution).stop({ runtimeDir }), {
      code: "codex_app_server_runtime_busy", retryable: true, messageCode: "assistant.codex.stillReconnecting"
    }, shape);
    assert.deepEqual(stops, ["earlier"], shape);
    assert.deepEqual(JSON.parse(await readFile(codexAppServerMetadataPath(runtimeDir), "utf8")), earlier, shape);
    assert.equal(await pathExists(earlier.socketPath), true, shape);
  }
});
