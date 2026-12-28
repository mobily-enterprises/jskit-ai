import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createOpenCodeServerProcess,
  openCodeProcessEnvironment,
  readOpenCodeCatalog,
  readOpenCodeZenModelIds,
  verifyOpenCodeApiKey
} from "../src/server/conversation/openCodeProcess.js";
import { createOpenCodeSharedRuntime } from "../src/server/conversation/openCodeRuntime.js";
import { createLocalConversationExecution } from "../src/server/conversation/localExecution.js";
import { eventually } from "./fixtures/eventually.js";

async function fixture(t, options = {}) {
  const workdir = await mkdtemp(path.join(os.tmpdir(), "jskit-opencode-process-"));
  t.after(() => rm(workdir, { recursive: true, force: true }));
  const exited = Promise.withResolvers();
  const starts = [], stops = [], requests = [];
  const execution = {
    async start(request) {
      starts.push(request);
      return { id: "owned-process", pid: 123, running: true, exited: exited.promise,
        readLogs: () => ({ stderr: "native startup evidence", stdout: "" }) };
    },
    async stop(id) {
      stops.push(id);
      if (options.stop) return options.stop();
      exited.resolve({ code: 0 });
      return { scopeEmpty: true };
    }
  };
  const config = { execution, workdir, privateRoot: path.join(workdir, "private"), port: 12345,
    env: { OPENCODE_SERVER_PASSWORD: "obsolete-password" },
    async fetchImpl(url, request) {
      requests.push({ url, request });
      assert.equal(request.headers.authorization, `Basic ${Buffer.from(`opencode:${starts[0].env.OPENCODE_SERVER_PASSWORD}`).toString("base64")}`);
      return options.respond ? options.respond(url, request) : new Response(JSON.stringify({ healthy: true, version: "1.18.31" }));
    }
  };
  return { config, starts, stops, requests, exited };
}

test("the shared OpenCode server authenticates selected accounts and drains its host before deleting private state", async t => {
  const f = await fixture(t);
  const native = await createOpenCodeServerProcess({ ...f.config, connections: [
    { providerId: "first", apiKey: "one" }, { providerId: "second", apiKey: "two" }, { providerId: "first", apiKey: "one" }
  ] });
  assert.deepEqual(native.modelProviderIds, ["first", "second"]);
  assert.deepEqual(f.requests.map(({ url }) => url.pathname), ["/global/health", "/auth/first", "/auth/second"]);
  // Requests without a directory reach the server's working directory, which a credential change reloads.
  assert.deepEqual(native.client.instanceDirectories(), [f.config.workdir]);
  assert.notEqual(native.environment.OPENCODE_SERVER_PASSWORD, "obsolete-password");
  assert.equal(native.executionId, "owned-process");
  assert.deepEqual(native.attachArguments({ conversationId: "ses_one", directory: f.config.workdir }),
    ["attach", "http://127.0.0.1:12345", "--dir", f.config.workdir, "--session", "ses_one", "--pure"]);
  assert.equal((await native.stop()).scopeEmpty, true);
  await native.stop();
  assert.deepEqual(f.stops, ["owned-process"]);
  await assert.rejects(access(f.config.privateRoot), { code: "ENOENT" });
});

test("the shared owner stops a server that exits without being stopped at once", async t => {
  const f = await fixture(t);
  const reasons = [];
  const runtime = createOpenCodeSharedRuntime({ onStop: ({ reason }) => reasons.push(reason) });
  // The host wires no failure callback: the owner watches the exit itself.
  const shared = await runtime.ensure(null, async () => ({ server: await createOpenCodeServerProcess(f.config), connections: [] }));
  assert.equal(runtime.current, shared);
  f.exited.resolve({ code: 1 });
  // The owner lets the server go only once its stop has finished.
  await eventually(() => runtime.current === null, "the exited server is still the shared one");
  assert.deepEqual(f.stops, ["owned-process"]);
  assert.deepEqual(reasons, ["opencode-server-exited"]);
  assert.equal(runtime.current, null);
  await assert.rejects(access(f.config.privateRoot), { code: "ENOENT" });
});

test("version mismatch preserves startup evidence and the owned identity if cleanup is unconfirmed", async t => {
  let confirmed = false;
  let failure;
  const f = await fixture(t, { stop: () => ({ scopeEmpty: confirmed }),
    respond: () => new Response(JSON.stringify({ healthy: true, version: "unsupported" })) });
  await assert.rejects(createOpenCodeServerProcess(f.config), error => {
    assert.equal(error.code, "assistant_opencode_version_mismatch");
    assert.equal(error.executionId, "owned-process");
    assert.equal(error.cleanupFailed, true);
    assert.equal(error.stopProof.scopeEmpty, false);
    assert.equal(error.details.stderr, "native startup evidence");
    failure = error;
    return true;
  });
  await access(f.config.privateRoot);
  assert.deepEqual(f.stops, ["owned-process"]);
  confirmed = true;
  assert.equal((await failure.retryCleanup()).scopeEmpty, true);
  assert.deepEqual(f.stops, ["owned-process", "owned-process"]);
  await assert.rejects(access(f.config.privateRoot), { code: "ENOENT" });
});

test("cancelled health observation stops the server before startup can return", async t => {
  const waiting = Promise.withResolvers();
  const f = await fixture(t, { respond: (_url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    waiting.resolve();
  }) });
  const cancellation = new AbortController();
  const starting = createOpenCodeServerProcess({ ...f.config, signal: cancellation.signal });
  await waiting.promise;
  cancellation.abort(new Error("Start cancelled"));
  await assert.rejects(starting, /Start cancelled/u);
  assert.deepEqual(f.stops, ["owned-process"]);
  await assert.rejects(access(f.config.privateRoot), { code: "ENOENT" });
});

test("an unexpected native exit reports failure after readiness", async t => {
  const f = await fixture(t);
  const failure = Promise.withResolvers();
  const native = await createOpenCodeServerProcess({ ...f.config, onFailure: failure.resolve });
  f.exited.resolve({ code: 1 });
  assert.match((await failure.promise).message, /process exited/u);
  await native.stop();
});

test("an OpenCode server that exits before readiness says why", async t => {
  const f = await fixture(t);
  f.config.execution.start = async request => {
    f.starts.push(request);
    return { id: "owned-process", pid: 123, running: false, exited: Promise.resolve({ code: 1 }),
      readLogs: () => ({ stdout: "", stderr: `INFO starting\n\u001b[31mError: Unexpected token in ${"x".repeat(600)}\u001b[0m\n\n` }) };
  };
  await assert.rejects(createOpenCodeServerProcess(f.config), error => {
    assert.equal(error.code, "assistant_opencode_start_failed");
    assert.match(error.message, /^OpenCode exited before its server became ready: Error: Unexpected token in x+…$/u);
    assert.ok(error.message.length < 400, "the reason is one bounded line");
    assert.match(error.details.stderr, /INFO starting/u);
    return true;
  });
});

test("failed host startup retains its execution identity until cleanup is proven", async t => {
  const f = await fixture(t, { stop: () => ({ scopeEmpty: false }) });
  const bindings = [];
  f.config.execution.start = async () => { throw Object.assign(new Error("Host startup failed"), {
    executionId: "partially-started", stopProof: { scopeEmpty: false }
  }); };
  await assert.rejects(createOpenCodeServerProcess({ ...f.config, onStarted: id => bindings.push(id) }), error => {
    assert.equal(error.executionId, "partially-started");
    assert.equal(error.cleanupFailed, true);
    assert.equal(error.stopProof.scopeEmpty, false);
    return true;
  });
  assert.deepEqual(bindings, ["partially-started"]);
  assert.deepEqual(f.stops, ["partially-started"]);
  await access(f.config.privateRoot);
});

test("production readiness requires boolean health and trims the native version", async t => {
  let reads = 0;
  const f = await fixture(t, { respond: () => new Response(JSON.stringify({
    healthy: ++reads === 1 ? "yes" : true, version: " 1.18.31 "
  })) });
  const native = await createOpenCodeServerProcess(f.config);
  assert.equal(reads, 2);
  assert.equal(native.health.healthy, true);
  await native.stop();
});

test("production startup timeout keeps the last health failure and confirms cleanup", async t => {
  const unavailable = new Error("native health unavailable");
  const f = await fixture(t, { respond: () => { throw unavailable; } });
  await assert.rejects(createOpenCodeServerProcess({ ...f.config, readinessTimeoutMs: 20 }), error => {
    assert.equal(error.code, "assistant_opencode_start_timeout");
    assert.equal(error.message, "OpenCode did not become ready before the startup deadline.");
    assert.equal(error.cause, unavailable);
    assert.equal(error.stopProof.exited, true);
    return true;
  });
  assert.deepEqual(f.stops, ["owned-process"]);
  await assert.rejects(access(f.config.privateRoot), { code: "ENOENT" });
});

test("native authentication does not spend the production readiness deadline", async t => {
  const cancellation = new AbortController();
  const f = await fixture(t, { respond: async (url, { signal }) => {
    if (url.pathname === "/global/health") return new Response(JSON.stringify({ healthy: true, version: "1.18.31" }));
    assert.equal(signal, cancellation.signal);
    // The answer comes once the 20 ms readiness deadline has passed, on the fake clock: any timer or check of that
    // deadline the authentication were held to would end it here.
    t.mock.timers.tick(40);
    await new Promise(resolve => setImmediate(resolve));
    signal.throwIfAborted();
    return new Response("{}");
  } });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const native = await createOpenCodeServerProcess({ ...f.config, readinessTimeoutMs: 20, signal: cancellation.signal,
    connections: [{ providerId: "provider", apiKey: "key" }] });
  assert.deepEqual(native.modelProviderIds, ["provider"]);
  await native.stop();
});

test("production stop retains failure for retry and keeps the complete confirmed proof", async t => {
  let attempt = 0;
  const f = await fixture(t, { stop: () => {
    attempt++;
    if (attempt === 1) return { scopeEmpty: false };
    if (attempt === 2) throw new Error("stop temporarily unavailable");
    return { scopeEmpty: true, executionId: "owned-process", stopped: true };
  } });
  const native = await createOpenCodeServerProcess(f.config);
  assert.deepEqual(await native.stop(), { scopeEmpty: false, exited: false });
  await access(f.config.privateRoot);
  await assert.rejects(native.stop(), /stop temporarily unavailable/);
  await access(f.config.privateRoot);
  const proof = await native.stop();
  assert.deepEqual(proof, { scopeEmpty: true, executionId: "owned-process", stopped: true, exited: true });
  assert.equal(await native.stop(), proof);
  assert.equal(attempt, 3);
  await assert.rejects(access(f.config.privateRoot), { code: "ENOENT" });
});

/**
 * A local `opencode serve` stand-in: it listens where `--port` says and prints the line OpenCode 1.18.31 prints once it
 * listens (its `serve` command's `console.log`, to stdout). `FAKE_OPENCODE` = `exit` fails before listening, `silent`
 * runs without ever listening.
 */
async function localServer(t) {
  const workdir = await mkdtemp(path.join(os.tmpdir(), "jskit-opencode-port-"));
  const execution = createLocalConversationExecution();
  t.after(async () => {
    await execution.close();
    await rm(workdir, { recursive: true, force: true });
  });
  const command = path.join(workdir, "opencode.mjs");
  await writeFile(command, `#!${process.execPath}
    import { createServer } from "node:http";
    if (process.env.FAKE_OPENCODE === "exit") { console.error("Error: configuration rejected"); process.exit(1); }
    if (process.env.FAKE_OPENCODE === "silent") setInterval(() => {}, 1_000);
    else {
      const server = createServer((request, response) => {
        const expected = "Basic " + Buffer.from("opencode:" + process.env.OPENCODE_SERVER_PASSWORD).toString("base64");
        if (request.headers.authorization !== expected) return response.writeHead(401).end();
        response.end(JSON.stringify({ healthy: true, version: "1.18.31" }));
      });
      server.listen(Number(process.argv[process.argv.indexOf("--port") + 1]), "127.0.0.1",
        () => console.log("opencode server listening on http://127.0.0.1:" + server.address().port));
    }
  `, { mode: 0o700 });
  const config = (name, env = {}) => ({ command, execution, workdir, privateRoot: path.join(workdir, name), env,
    readinessPollMs: 5 });
  return { execution, config };
}

/** Listens on `port` of OpenCode's loopback address until the test ends, as another process would. */
async function occupy(t, port) {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
}

test("OpenCode servers started at once listen where they report, though another process takes a port before they start", async t => {
  const { execution, config } = await localServer(t);
  const taken = [];
  // Another process listens on any port a server is told to use, before that server can.
  const host = { stop: execution.stop, async start(request) {
    const port = Number(request.args[request.args.indexOf("--port") + 1]);
    if (port) { await occupy(t, port); taken.push(port); }
    return execution.start(request);
  } };
  const servers = await Promise.all(["first", "second"].map(name => createOpenCodeServerProcess({ ...config(name), execution: host })));
  t.after(() => Promise.all(servers.map(server => server.stop())));
  assert.deepEqual(taken, []);
  assert.notEqual(servers[0].port, servers[1].port);
  for (const server of servers) {
    assert.ok(server.port > 0);
    assert.equal((await server.client.health()).healthy, true);
    assert.equal(server.attachArguments({ conversationId: "ses_one", directory: config("").workdir })[1],
      `http://127.0.0.1:${server.port}`);
  }
});

test("an explicit OpenCode port is the one the server is told to use, without waiting for its report", async t => {
  const f = await fixture(t);
  const native = await createOpenCodeServerProcess(f.config);
  assert.deepEqual(f.starts[0].args.slice(f.starts[0].args.indexOf("--port"), f.starts[0].args.indexOf("--port") + 2),
    ["--port", "12345"]);
  assert.equal(native.port, 12345);
  assert.equal(f.requests[0].url.origin, "http://127.0.0.1:12345");
  await native.stop();
});

test("an OpenCode server that exits before reporting where it listens says why", async t => {
  const { config } = await localServer(t);
  await assert.rejects(createOpenCodeServerProcess(config("private", { FAKE_OPENCODE: "exit" })), error => {
    assert.equal(error.code, "assistant_opencode_start_failed");
    assert.equal(error.message, "OpenCode exited before reporting where its server listens: Error: configuration rejected");
    assert.equal(error.stopProof.exited, true);
    return true;
  });
});

test("an OpenCode server that never reports where it listens fails at the startup deadline, naming the line it lacks", async t => {
  const { config } = await localServer(t);
  await assert.rejects(createOpenCodeServerProcess({ ...config("private", { FAKE_OPENCODE: "silent" }), readinessTimeoutMs: 300 }),
    error => {
      assert.equal(error.code, "assistant_opencode_start_timeout");
      assert.equal(error.message, "OpenCode did not report where its server listens (\"opencode server listening on " +
        "http://127.0.0.1:<port>\") before the startup deadline.");
      assert.equal(error.stopProof.exited, true);
      return true;
    });
});

test("a server that needs no packages makes OpenCode's plugin install fail at once", () => {
  const installing = openCodeProcessEnvironment({}, { cacheRoot: "/cache" });
  assert.equal(installing.npm_config_cache, "/cache/npm");
  assert.equal(installing.npm_config_prefer_offline, "true");
  assert.equal(installing.npm_config_offline, undefined);
  // A real OpenCode 1.18.31 catalogue server stopped mid-install ignored SIGTERM
  // for the whole systemd stop timeout; offline from an empty cache it stopped in
  // under 50 ms and returned the same providers and agents.
  const offline = openCodeProcessEnvironment({}, { cacheRoot: "/cache", packageInstalls: false });
  assert.equal(offline.npm_config_offline, "true");
  assert.equal(offline.npm_config_cache, "/cache/npm-offline");
  assert.equal(offline.npm_config_prefer_offline, undefined);
});

// Platform release 19's canary (1 Dec 2026, 04:52): OpenCode Zen's current model list was not read within its 5 s, once,
// and every OpenCode catalogue read and connection check failed with it; the same read answered a few minutes later.
const ZEN_MODELS = { data: [{ id: "grok-code" }, { id: "big-pickle" }] };

/** A Zen that gives `answers` in turn (a status, a model list, or an error it throws), on a clock its tries move. */
function zenAnswering(answers, { tookMs = 0 } = {}) {
  const tries = [];
  const waits = [];
  let clock = 0;
  return {
    tries,
    waits,
    read: () => readOpenCodeZenModelIds({
      now: () => clock,
      wait: async (ms) => { waits.push(ms); clock += ms; },
      async fetchImpl(url, request) {
        tries.push({ url, aborted: request.signal.aborted });
        clock += tookMs;
        const answer = answers[tries.length - 1];
        if (answer instanceof Error) throw answer;
        return typeof answer === "number" ? new Response("unavailable", { status: answer }) : new Response(JSON.stringify(answer));
      }
    })
  };
}

const unread = (tries) => ({
  status: 503, code: "assistant_opencode_zen_catalog_unavailable", retryable: true,
  message: "OpenCode Zen's current model list could not be read. Try again.",
  details: tries
});

test("OpenCode Zen's model list is read again after 250 ms and 750 ms when Zen answers 503 or 429, or not in time", async () => {
  const timedOut = new DOMException("The operation was aborted due to timeout", "TimeoutError");
  for (const first of [503, 429, timedOut]) {
    const zen = zenAnswering([first, 502, ZEN_MODELS]);
    assert.deepEqual(await zen.read(), ["big-pickle", "grok-code"]);
    assert.deepEqual(zen.waits, [250, 750]);
    assert.equal(zen.tries.length, 3);
    assert.equal(zen.tries[0].url, "https://opencode.ai/zen/v1/models");
  }
});

test("OpenCode Zen's model list read stops after three tries and fails with the retryable 503, naming the last answer", async () => {
  const zen = zenAnswering([503, 503, 503]);
  await assert.rejects(zen.read(), unread({ tries: 3, lastAnswer: "OpenCode Zen returned HTTP 503." }));
  assert.deepEqual(zen.waits, [250, 750]);
  const unreachable = zenAnswering([new TypeError("fetch failed"), new TypeError("fetch failed"), new TypeError("fetch failed")]);
  await assert.rejects(unreachable.read(), unread({ tries: 3, lastAnswer: "OpenCode Zen could not be reached." }));
});

test("OpenCode Zen's model list read fails at once on an answer that another read would not change", async () => {
  for (const [answer, lastAnswer] of [
    [404, "OpenCode Zen returned HTTP 404."],
    [{ data: [] }, "OpenCode Zen returned an empty model list."],
    [{ data: [{ id: "a" }, { id: "a" }] }, "OpenCode Zen returned an invalid model list."]
  ]) {
    const zen = zenAnswering([answer, ZEN_MODELS]);
    await assert.rejects(zen.read(), unread({ tries: 1, lastAnswer }));
    assert.deepEqual(zen.waits, []);
  }
});

test("OpenCode Zen's model list read, its tries and pauses, ends within 10 s", async () => {
  // Each try takes 4.6 s and answers 503: the second ends at 9.45 s, and a third would start past 10 s.
  const zen = zenAnswering([503, 503, ZEN_MODELS], { tookMs: 4_600 });
  await assert.rejects(zen.read(), unread({ tries: 2, lastAnswer: "OpenCode Zen returned HTTP 503." }));
  assert.deepEqual(zen.waits, [250]);
});

test("an OpenCode key check reads exit code 1 as a refused key, anything else that fails as unavailable, and always removes its root", async t => {
  const workdir = await mkdtemp(path.join(os.tmpdir(), "jskit-opencode-verify-"));
  t.after(() => rm(workdir, { recursive: true, force: true }));
  const privateRoot = path.join(workdir, "private");
  const outcomes = [
    [{ ok: true }, null],
    [{ ok: false, exitCode: 1 }, { statusCode: 422, code: "assistant_opencode_key_verification_failed",
      message: "OpenCode rejected the API-key verification request.", retryable: false }],
    ...[{ ok: false, timedOut: true, exitCode: 1 }, { ok: false, retryable: true, exitCode: 1 }, { ok: false, code: "ENOENT", exitCode: 1 },
      { ok: false, exitCode: 2 }].map(result => [result, { statusCode: 503, code: "assistant_opencode_key_verification_unavailable",
      message: "OpenCode API-key verification could not run.", retryable: true }]),
    [new Error("spawn failed"), { statusCode: 503, code: "assistant_opencode_key_verification_unavailable",
      message: "OpenCode API-key verification could not run.", retryable: true }]
  ];
  for (const [result, expected] of outcomes) {
    const runs = [];
    const prepareCommand = prepared => async request => {
      runs.push({ prepared, request, key: JSON.parse(await readFile(path.join(privateRoot, "data", "opencode", "auth.json"), "utf8")) });
      if (result instanceof Error) throw result;
      return result;
    };
    const check = verifyOpenCodeApiKey({ apiKey: "sk-test", agentId: "verify", prepareCommand, modelId: "model-1", modelProviderId: "acme",
      privateRoot, workdir });
    if (expected) {
      await assert.rejects(check, (error) => {
        for (const [name, value] of Object.entries(expected)) assert.equal(error[name], value, name);
        return true;
      }, JSON.stringify(result ?? null));
    } else {
      assert.deepEqual(await check, { ok: true });
    }
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0].key, { acme: { key: "sk-test", type: "api" } }, "the key is written only to the private root");
    assert.deepEqual(runs[0].request.args, ["run", "--pure", "--agent", "verify", "--model", "acme/model-1", "--format", "json", "Reply only OK."]);
    await assert.rejects(access(privateRoot), { code: "ENOENT" }, `${JSON.stringify(result ?? null)}: the private root is removed`);
  }
});

test("an OpenCode catalogue read refuses a temporary server whose stop is not proven, even after a good read", async t => {
  const workdir = await mkdtemp(path.join(os.tmpdir(), "jskit-opencode-catalog-"));
  t.after(() => rm(workdir, { recursive: true, force: true }));
  for (const stopped of [{ exited: false }, {}, undefined]) {
    let stops = 0;
    const createServerProcess = async () => ({ client: { providers: async () => ["acme"], agents: async () => ["build"] },
      stop: async () => { stops += 1; return stopped; } });
    await assert.rejects(readOpenCodeCatalog({ createServerProcess, privateRoot: path.join(workdir, "private"), workdir }), (error) => {
      assert.equal(error.message, "The temporary OpenCode catalogue process did not stop cleanly.");
      assert.equal(error.code, "assistant_opencode_catalog_stop_failed");
      return true;
    }, JSON.stringify(stopped ?? null));
    assert.equal(stops, 1);
  }
  const createServerProcess = async () => ({ client: { providers: async () => ["acme"], agents: async () => ["build"] },
    stop: async () => ({ exited: true }) });
  assert.deepEqual(await readOpenCodeCatalog({ createServerProcess, privateRoot: path.join(workdir, "private"), workdir }),
    { agents: ["build"], providers: ["acme"] });
});
