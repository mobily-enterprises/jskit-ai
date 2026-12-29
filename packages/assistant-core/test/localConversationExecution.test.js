import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createLocalConversationExecution } from "../src/server/conversation/localExecution.js";
import { testEnvironment } from "../../../tooling/test-support/testEnvironment.mjs";

const options = { skip: process.platform === "win32" };
function host(t) {
  const execution = createLocalConversationExecution();
  t.after(() => execution.close());
  return execution;
}
const spec = (code) => ({ command: process.execPath, args: ["-e", code], cwd: process.cwd(), env: testEnvironment(), stream: true });

test("the supplied execution host carries native protocol bytes and proves owned cleanup", options, async (t) => {
  const execution = host(t);
  const child = await execution.start(spec('process.stdin.on("data", data => process.stdout.write(data));'));
  const response = once(child.stdout, "data");
  child.stdin.write("protocol bytes\n");
  assert.equal(String((await response)[0]), "protocol bytes\n");
  assert.equal(child.running, true);
  assert.deepEqual(await execution.stop(child.id), { scopeEmpty: true });
  assert.equal(child.running, false);
  await child.exited;
});

test("stopping one owned execution cannot stop another and rejects unknown ownership", options, async (t) => {
  const execution = host(t);
  const first = await execution.start(spec('setInterval(() => {}, 1000);'));
  const second = await execution.start(spec('setInterval(() => {}, 1000);'));
  await assert.rejects(execution.stop("another-host"), /does not own/);
  await execution.stop(first.id);
  assert.equal(second.running, true);
  await execution.close();
  assert.equal(second.running, false);
  await assert.rejects(execution.start(spec("")), /closed/);
});

test("native startup failures retain their cause and unsupported limits are explicit", options, async (t) => {
  const execution = host(t);
  await assert.rejects(execution.start({ ...spec(""), command: "/does-not-exist/jskit-native" }),
    (error) => error.cause?.code === "ENOENT" && /Check the executable/.test(error.message));
  await assert.rejects(execution.start({ ...spec(""), limits: { memoryBytes: 1024 } }), /cannot enforce resource limits/);
});

test("shutdown racing with startup releases the child instead of handing out a live process", options, async (t) => {
  const execution = host(t);
  const starting = execution.start(spec('setInterval(() => {}, 1000);'));
  const rejected = assert.rejects(starting, /closed during startup/);
  await execution.close();
  await rejected;
});

test("native command requests use the same execution owner and retain bounded capture and detached logs", options, async (t) => {
  const execution = host(t);
  const directory = await mkdtemp(join(tmpdir(), "jskit-execution-log-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const captured = await execution.run({ command: process.execPath,
    args: ["-e", 'process.stdout.write("x".repeat(70000)); process.stderr.write("finished");'],
    cwd: directory, baseEnv: testEnvironment(), mode: "capture" });
  assert.equal(captured.ok, true);
  assert.equal(Buffer.byteLength(captured.output), 64 * 1024);
  assert.ok(captured.output.endsWith("finished"));
  const logPath = join(directory, "detached.log");
  const child = await execution.run({ command: process.execPath,
    args: ["-e", 'process.stderr.write("ready"); setInterval(() => {}, 1000);'],
    cwd: directory, baseEnv: testEnvironment(), mode: "detached", logPath });
  assert.equal(child.ok, true);
  assert.ok(Number.isSafeInteger(child.pid) && child.pid > 0);
  const deadline = Date.now() + 3000;
  while (!(await readFile(logPath, "utf8")).includes("ready") && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(await readFile(logPath, "utf8"), "ready");
  assert.deepEqual(await execution.stop(child.execution.id), { scopeEmpty: true });
  assert.deepEqual(await execution.stop(child.execution.id, { allowMissingRecordScopeRecovery: true }),
    { ok: true, scopeEmpty: true, stopped: false });
});

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const BOOT_PREFIXED_ID = new RegExp(`^(${UUID}):${UUID}$`);
const recovery = { allowMissingRecordScopeRecovery: true };

test("execution ids carry this server's boot id, shared by every local host in the process", options, async (t) => {
  const first = await host(t).start(spec('setInterval(() => {}, 1000);'));
  const second = await host(t).start(spec('setInterval(() => {}, 1000);'));
  assert.match(first.id, BOOT_PREFIXED_ID);
  assert.match(second.id, BOOT_PREFIXED_ID);
  assert.equal(first.id.match(BOOT_PREFIXED_ID)[1], second.id.match(BOOT_PREFIXED_ID)[1]);
  assert.notEqual(first.id, second.id);
});

test("an unknown execution from another server boot answers scope empty without signalling", options, async (t) => {
  const execution = host(t);
  const own = await execution.start(spec('setInterval(() => {}, 1000);'));
  const [, ownBoot] = own.id.match(BOOT_PREFIXED_ID);
  const earlierBoot = `${randomUUID()}:${randomUUID()}`;
  assert.notEqual(earlierBoot.split(":")[0], ownBoot);
  assert.deepEqual(await execution.stop(earlierBoot, recovery), { ok: true, scopeEmpty: true, stopped: false });
  await assert.rejects(execution.stop(earlierBoot), /does not own/);
  assert.equal(own.running, true);
});

test("this boot's execution still running under another local host stays unproven", options, async (t) => {
  const owner = host(t);
  const other = host(t);
  const child = await owner.start(spec('setInterval(() => {}, 1000);'));
  assert.deepEqual(await other.stop(child.id, recovery), { ok: false, scopeEmpty: false });
  assert.equal(child.running, true);
  assert.deepEqual(await owner.stop(child.id), { scopeEmpty: true });
  assert.deepEqual(await other.stop(child.id, recovery), { ok: true, scopeEmpty: true, stopped: false });
});

test("an execution id without a boot prefix, as earlier releases wrote it, stays unproven", options, async (t) => {
  const execution = host(t);
  assert.deepEqual(await execution.stop(randomUUID(), recovery), { ok: false, scopeEmpty: false });
  assert.deepEqual(await execution.stop(`not-a-boot:${randomUUID()}`, recovery), { ok: false, scopeEmpty: false });
});

test("native capture timeout drains its execution before returning", options, async (t) => {
  const execution = host(t);
  const result = await execution.run({ command: process.execPath,
    args: ["-e", 'process.stdout.write(String(process.pid)); setInterval(() => {}, 1000);'],
    cwd: process.cwd(), baseEnv: testEnvironment(), mode: "capture", timeout: 500 });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.throws(() => process.kill(Number(result.output), 0), { code: "ESRCH" });
});

function groupAlive(pgid) {
  try { process.kill(-pgid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
}

test("a process group the local host started ends when its server is killed with SIGKILL", options, async () => {
  // A stand-in server: it starts one detached execution, prints its process group id and keeps running.
  const hostModule = new URL("../src/server/conversation/localExecution.js", import.meta.url).href;
  const server = spawn(process.execPath, ["--input-type=module", "-e", `
    import { createLocalConversationExecution } from ${JSON.stringify(hostModule)};
    const execution = createLocalConversationExecution();
    const started = await execution.run({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000);"],
      cwd: process.cwd(), baseEnv: process.env, mode: "detached" });
    process.stdout.write(started.pid + "\\n");
    setInterval(() => {}, 1000);
  `], { cwd: tmpdir(), env: testEnvironment(), stdio: ["ignore", "pipe", "inherit"] });
  let pgid;
  try {
    let printed = "";
    for await (const chunk of server.stdout) {
      printed += chunk;
      if (printed.includes("\n")) break;
    }
    pgid = Number(printed.trim());
    assert.ok(Number.isSafeInteger(pgid) && pgid > 0, `the stand-in server printed ${JSON.stringify(printed)}`);
    assert.equal(groupAlive(pgid), true);
    server.kill("SIGKILL");
    await once(server, "exit");
    const deadline = Date.now() + 4_000;
    while (groupAlive(pgid) && Date.now() < deadline) await delay(25);
    assert.equal(groupAlive(pgid), false, "the detached process group outlived its killed server");
  } finally {
    server.kill("SIGKILL");
    if (pgid && groupAlive(pgid)) process.kill(-pgid, "SIGKILL");
  }
});

/** The pids of the reapers a server started, from `ps` (POSIX). */
function reapersOf(serverPid) {
  return execFileSync("ps", ["-ww", "-A", "-o", "pid=", "-o", "ppid=", "-o", "args="], { encoding: "utf8" })
    .split("\n").map((line) => line.trim().split(/\s+/u))
    .filter(([, ppid, ...args]) => Number(ppid) === serverPid && args.some((arg) => arg.endsWith("localExecutionReaper.js")))
    .map(([pid]) => Number(pid));
}

/** Polls, within a bound, until `found()` returns something; then that, or `undefined` once the bound passes. */
async function pollFor(found, bound = 4_000) {
  const deadline = Date.now() + bound;
  for (let value = found(); ; value = found()) {
    if (value || Date.now() >= deadline) return value;
    await delay(25);
  }
}

test("a reaper killed while groups are held is replaced at once, and the replacement ends them with its server", options, async () => {
  // A stand-in server: it starts one detached execution, prints its process group id and keeps running.
  const hostModule = new URL("../src/server/conversation/localExecution.js", import.meta.url).href;
  const server = spawn(process.execPath, ["--input-type=module", "-e", `
    import { createLocalConversationExecution } from ${JSON.stringify(hostModule)};
    const execution = createLocalConversationExecution();
    const started = await execution.run({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000);"],
      cwd: process.cwd(), baseEnv: process.env, mode: "detached" });
    process.stdout.write(started.pid + "\\n");
    setInterval(() => {}, 1000);
  `], { cwd: tmpdir(), env: testEnvironment(), stdio: ["ignore", "pipe", "inherit"] });
  let pgid;
  const reapers = new Set();
  try {
    let printed = "";
    for await (const chunk of server.stdout) {
      printed += chunk;
      if (printed.includes("\n")) break;
    }
    pgid = Number(printed.trim());
    assert.ok(Number.isSafeInteger(pgid) && pgid > 0, `the stand-in server printed ${JSON.stringify(printed)}`);
    const first = await pollFor(() => reapersOf(server.pid)[0]);
    assert.ok(first, "the stand-in server started no reaper");
    reapers.add(first);
    process.kill(first, "SIGKILL");
    const replacement = await pollFor(() => reapersOf(server.pid).find((pid) => pid !== first));
    if (replacement) reapers.add(replacement);
    server.kill("SIGKILL");
    await once(server, "exit");
    const deadline = Date.now() + 4_000;
    while (groupAlive(pgid) && Date.now() < deadline) await delay(25);
    assert.equal(groupAlive(pgid), false, "the detached process group outlived its killed server after its reaper was killed");
    assert.ok(replacement, "no reaper replaced the killed one");
  } finally {
    server.kill("SIGKILL");
    for (const pid of reapers) { try { process.kill(pid, "SIGKILL"); } catch { /* Already ended. */ } }
    if (pgid && groupAlive(pgid)) process.kill(-pgid, "SIGKILL");
  }
});

test("an exited process whose group cannot be probed stays held, and its exit still resolves without throwing", options, async () => {
  const execution = createLocalConversationExecution();
  const child = await execution.start(spec('process.stdin.on("end", () => process.exit(0)); process.stdin.resume();'));
  const kill = process.kill;
  // The group probe of this execution's group alone is refused, as for a group another user now owns.
  process.kill = function probeRefused(pid, signal) {
    if (pid === -child.pid && signal === 0) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    return kill.call(process, pid, signal);
  };
  let timer;
  try {
    child.stdin.end();
    const bound = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("its exit never resolved")), 4_000);
    });
    assert.deepEqual(await Promise.race([child.exited, bound]), { code: 0, signal: null });
  } finally {
    clearTimeout(timer);
    process.kill = kill;
  }
  // Still held: its stop proves the group gone once it can be probed.
  assert.deepEqual(await execution.stop(child.id), { scopeEmpty: true });
  await execution.close();
});
