import assert from "node:assert/strict";
import fsPromises, { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { randomUUID } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { assertCodexAuthPreflightReady } from "../src/server/conversation/codexAuthPreflight.js";
import { CODEX_APP_SERVER_DEFAULT_ENVIRONMENT, CODEX_APP_SERVER_METADATA_SCHEMA_VERSION, CODEX_APP_SERVER_PROVIDER_ID, acquireCodexRuntimeLock,
  codexAppServerHelperHomeDir, codexAppServerHelperWorkspaceDir, codexAppServerMetadataPath, codexAppServerSocketPath, tailTextFile,
  writeCodexAppServerMetadata } from "../src/server/conversation/codexProcess.js";
import { createCodexAppServerRuntime } from "../src/server/conversation/codexRuntime.js";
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

test("a runtime lock whose owner is still writing its owner file is busy, not stale", async (t) => {
  const runtimeDir = await mkdtemp(join(tmpdir(), "codex-runtime-lock-"));
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));
  // Another server has created the lock and not yet written owner.json.
  const lockDir = join(runtimeDir, "runtime.lock");
  await mkdir(lockDir, { mode: 0o700 });
  // The lock's wait runs on a fake clock: 100 ms steps, well inside the 5 s an ownerless lock is given.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  // The lock waits with node:timers/promises' setTimeout, bound when its module loaded: rebind it to the fake one.
  syncBuiltinESMExports();
  t.after(() => { t.mock.timers.reset(); syncBuiltinESMExports(); });
  let outcome = null;
  const acquiring = acquireCodexRuntimeLock(runtimeDir, { busyCode: "fixture_busy", timeoutMs: 250 })
    .then(() => "acquired", error => error);
  acquiring.then(value => { outcome = value; });
  for (let step = 0; step < 40 && !outcome; step += 1) {
    await new Promise(resolve => setImmediate(resolve));
    if (!outcome) t.mock.timers.tick(100);
  }
  assert.ok(outcome, "the busy lock's wait ended within 4 s of the fake clock");
  assert.equal((await acquiring).code, "fixture_busy");
  assert.ok((await stat(lockDir)).isDirectory(), "the other server's lock is not deleted");
});

test("a runtime lock left without an owner file long ago is stale and taken", async (t) => {
  const runtimeDir = await mkdtemp(join(tmpdir(), "codex-runtime-lock-"));
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));
  // A server that stopped between creating the lock and writing its owner.
  const lockDir = join(runtimeDir, "runtime.lock");
  await mkdir(lockDir, { mode: 0o700 });
  const longAgo = new Date(Date.now() - 10 * 60_000);
  await utimes(lockDir, longAgo, longAgo);
  const release = await acquireCodexRuntimeLock(runtimeDir, { timeoutMs: 1_000 });
  assert.equal(JSON.parse(await readFile(join(lockDir, "owner.json"), "utf8")).pid, process.pid);
  await release();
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

/**
 * An authoritative execution host whose launch stands in for a Codex app-server in `runtimeDir`: it reports the
 * launch's process identity from the start's own runtime token, answers initialize on the runtime's socket unless
 * `serve` is false, and writes the history adapter's descriptor for `adapterToken(runtimeToken)`, as the leader does.
 * It writes `log` to the launch's log. Its stop ends that stand-in and proves its exit unless `stopProves` is false.
 */
function standInExecution(t, runtimeDir, { serve = true, adapterToken = (token) => token, stopProves = true, reportIdentity = true, log = "" } = {}) {
  const launches = [];
  const stops = [];
  let close = async () => {};
  t.after(() => close());
  const execution = {
    authoritative: true,
    async run(request) {
      launches.push(request);
      if (log) await writeFile(request.logPath, log);
      const runtimeToken = request.baseEnv[CODEX_APP_SERVER_DEFAULT_ENVIRONMENT.runtimeToken];
      const commandHash = request.baseEnv[CODEX_APP_SERVER_DEFAULT_ENVIRONMENT.commandHash];
      if (serve) {
        const server = createHttpServer();
        const sockets = new WebSocketServer({ server });
        sockets.on("connection", (socket) => socket.on("message", (data) => {
          const { id, method } = JSON.parse(data);
          if (method === "initialize") socket.send(JSON.stringify({ id, result: {} }));
        }));
        await new Promise((resolve) => server.listen(codexAppServerSocketPath(runtimeDir), resolve));
        close = async () => {
          close = async () => {};
          for (const socket of sockets.clients) socket.terminate();
          await new Promise((resolve) => server.close(resolve));
        };
      }
      const token = adapterToken(runtimeToken);
      await writeFile(join(runtimeDir, "history-adapter.json"), JSON.stringify({ runtimeToken: token, baseUrl: `http://127.0.0.1:4100/${token}/v2` }));
      return { ok: true, pid: NO_PROCESS, execution: { id: "launched" },
        processIdentity: reportIdentity ? { version: 1, platform: "linux-proc", commandHash, runtimeToken, startTimeTicks: "1" } : null };
    },
    async stop(id) {
      stops.push(id);
      if (stopProves) await close();
      return { ok: true, scopeEmpty: stopProves };
    }
  };
  return { execution, launches, stops };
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

test("a launch whose process ownership cannot be recorded is stopped, and needs cleanup when its stop is not proved", async (t) => {
  for (const stopProves of [true, false]) {
    const runtimeDir = await runtimeDirectory(t);
    const { execution, stops } = standInExecution(t, runtimeDir, { reportIdentity: false, stopProves });
    const error = await standInRuntime(execution).start({ codexCommand: "codex", env: TEST_ENV, runtimeDir, compatibility })
      .then(() => assert.fail("The start must be refused."), (failure) => failure);
    assert.equal(error.message, "Codex app-server process ownership could not be recorded.");
    assert.equal(error.code, stopProves ? "codex_app_server_process_identity_unavailable" : "codex_app_server_cleanup_required");
    assert.equal(error.cleanupRequired, !stopProves);
    assert.match(error.cause.message, /^Codex app-server process identity could not be captured/);
    assert.deepEqual(stops, ["launched"]);
  }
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

test("a runtime whose earlier app-server cannot be proved stopped refuses to start a replacement", async (t) => {
  const runtimeDir = await runtimeDirectory(t);
  // An earlier app-server of another sign-in, still recorded as running under its execution.
  const earlier = { schemaVersion: CODEX_APP_SERVER_METADATA_SCHEMA_VERSION, provider: CODEX_APP_SERVER_PROVIDER_ID, pid: NO_PROCESS, runtimeDir,
    processIdentity: { version: 1, platform: "linux-proc", commandHash: "0123456789ab", runtimeToken: randomUUID(), startTimeTicks: "1" },
    processState: "running", executionId: "earlier", authStateSignature: "earlier-generation" };
  await writeCodexAppServerMetadata(runtimeDir, earlier);
  const { execution, launches, stops } = standInExecution(t, runtimeDir, { stopProves: false });
  await assert.rejects(standInRuntime(execution).ensure({ codexCommand: "codex", env: TEST_ENV, runtimeDir, compatibility }), {
    code: "codex_app_server_process_identity_unverified", cleanupRequired: true, retryable: false,
    message: "JSKIT found an earlier Codex app-server but could not prove that its owned execution was stopped. It refused to start a replacement because two assistant processes could damage the session or worsen resource pressure."
  });
  assert.deepEqual(stops, ["earlier"]);
  assert.deepEqual(launches, [], "No replacement is launched");
  assert.deepEqual(JSON.parse(await readFile(codexAppServerMetadataPath(runtimeDir), "utf8")), earlier, "The earlier runtime.json is kept");
});
