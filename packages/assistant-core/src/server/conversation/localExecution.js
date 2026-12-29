import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const STOP_GRACE_MS = 3_000;
const reaperPath = fileURLToPath(new URL("./localExecutionReaper.js", import.meta.url));
// readable-check: allow no-process-state - per-process: the reaper that ends this server's process groups when it ends
let reaper = null;
// readable-check: allow no-process-state - per-process: the process groups of every local host in this process
const heldGroups = new Set();
// readable-check: allow no-process-state - per-process: this server's boot id, the prefix of every execution id it hands out
const bootId = randomUUID();
// readable-check: allow no-process-state - per-process: the execution ids every local host in this process still owns
const liveIds = new Set();
const BOOT_PREFIXED_ID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether an id this host does not hold is proven gone: another boot's group was reaped, and this boot's is finished. */
function unknownExecutionIsGone(id) {
  const boot = typeof id === "string" ? id.match(BOOT_PREFIXED_ID)?.[1] : undefined;
  if (!boot) return false;
  return boot !== bootId || !liveIds.has(id);
}

/** Starts a reaper and sends it every held group. One that ends while groups are held is replaced at once, but a
 * replacement is not, so a reaper that cannot start, or ends as it starts, never respawns in a loop; the next held
 * group starts another. */
function startReaper(replacement = false) {
  const child = spawn(process.execPath, [reaperPath, String(STOP_GRACE_MS)],
    { cwd: "/", env: {}, detached: true, stdio: ["pipe", "ignore", "ignore"] });
  reaper = child;
  const ended = () => {
    if (reaper !== child) return;
    reaper = null;
    if (heldGroups.size && !replacement) startReaper(true);
  };
  child.once("error", ended);
  child.once("exit", ended);
  child.stdin.on("error", () => {});
  child.unref();
  child.stdin.unref();
  for (const held of heldGroups) child.stdin.write(`+${held}\n`);
}

/** Has the reaper end this group should this server end first; the reaper starts with the first group. */
function holdGroup(pgid) {
  heldGroups.add(pgid);
  if (reaper) reaper.stdin.write(`+${pgid}\n`);
  else startReaper();
}

/** Releases a group that is gone, so the reaper never signals a reused id; with none held, the reaper ends. */
function releaseGroup(pgid) {
  if (!heldGroups.delete(pgid) || !reaper) return;
  reaper.stdin.write(`-${pgid}\n`);
  if (heldGroups.size) return;
  reaper.stdin.end();
  reaper = null;
}

/**
 * The execution host that starts and stops native processes; the local one is the default.
 * @typedef {ReturnType<typeof createLocalConversationExecution>} ConversationExecution
 */

/** Owned POSIX process groups for a trusted, single-user application.
 * Managed hosts replace this facility to enforce resource and identity policy.
 */
export function createLocalConversationExecution() {
  if (process.platform === "win32") {
    throw new Error("The local native-agent host requires POSIX process groups. Supply a Windows execution host or use an API connection.");
  }
  const executions = new Map();
  let closing = false;

  function groupExists(pid) {
    try { process.kill(-pid, 0); return true; }
    catch (error) { if (error.code === "ESRCH") return false; throw error; }
  }

  // Only a group the probe finds absent is gone: one it cannot probe (EPERM, say) stays held, never thrown from an event.
  function groupIsGone(pid) {
    try { return !groupExists(pid); }
    catch { return false; }
  }

  function signalGroup(pid, signal) {
    try { process.kill(-pid, signal); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
  }

  function forget(id) {
    executions.delete(id);
    liveIds.delete(id);
  }

  async function stop(id, { allowMissingRecordScopeRecovery = false } = {}) {
    const entry = executions.get(id);
    if (!entry) {
      // Absence never authorizes signalling by this facility. Another boot's id is gone because
      // the reaper ended that server's groups; this boot's id is gone once no local host holds it.
      // An id without a boot prefix, or one another local host still holds, stays unproven.
      if (allowMissingRecordScopeRecovery) {
        return unknownExecutionIsGone(id) ? { ok: true, scopeEmpty: true, stopped: false } : { ok: false, scopeEmpty: false };
      }
      throw new Error("This host does not own the requested execution.");
    }
    if (entry.stopping) return entry.stopping;
    entry.stopping = (async () => {
      try { await entry.started; }
      catch { await entry.exited; forget(id); return { scopeEmpty: true }; }
      if (groupExists(entry.child.pid)) {
        if (entry.child.exitCode !== null || entry.child.signalCode !== null) {
          throw new Error("The native process exited but its process group remains. This host cannot safely reclaim it; inspect the local process group before retrying cleanup.");
        }
        signalGroup(entry.child.pid, "SIGTERM");
        const deadline = Date.now() + STOP_GRACE_MS;
        while (groupExists(entry.child.pid) && Date.now() < deadline) await delay(25);
        if (groupExists(entry.child.pid) && entry.child.exitCode === null && entry.child.signalCode === null) {
          signalGroup(entry.child.pid, "SIGKILL");
        }
        const killDeadline = Date.now() + 1_000;
        while (groupExists(entry.child.pid) && Date.now() < killDeadline) await delay(25);
      }
      if (groupExists(entry.child.pid)) {
        throw new Error("The owned native process group has not exited. Cleanup must finish before replacing it.");
      }
      await entry.exited;
      releaseGroup(entry.child.pid);
      forget(id);
      return { scopeEmpty: true };
    })().finally(() => { entry.stopping = null; });
    return entry.stopping;
  }

  /**
   * Starts one owned native process in its own process group.
   * @param {{ command: string, args?: string[], cwd: string, env: import("@jskit-ai/kernel/server/types").RuntimeEnv,
   *   stream?: boolean, limits?: object, logPath?: string }} request
   */
  async function start({ command, args = [], cwd, env, stream = false, limits, logPath }) {
    if (closing) throw new Error("The conversation execution host is closed.");
    if (typeof command !== "string" || !command || !Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
      throw new TypeError("An executable and string arguments are required.");
    }
    if (typeof cwd !== "string" || !isAbsolute(cwd)) throw new TypeError("Native execution requires an absolute working directory.");
    if (limits && Object.keys(limits).length) {
      throw new Error("The local execution host cannot enforce resource limits. Supply a managed execution host.");
    }
    if (logPath !== undefined && !isAbsolute(logPath)) throw new TypeError("Native logs require an absolute path.");
    let logDescriptor;
    let child;
    try {
      if (logPath) logDescriptor = openSync(logPath, "a", 0o600);
      child = spawn(command, args, { cwd, env, detached: true,
        stdio: stream ? ["pipe", "pipe", logDescriptor ?? "ignore"]
          : ["ignore", logDescriptor ?? "ignore", logDescriptor ?? "ignore"] });
    } finally { if (logDescriptor !== undefined) closeSync(logDescriptor); }
    const id = `${bootId}:${randomUUID()}`;
    if (child.pid) holdGroup(child.pid);
    const started = new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    const exited = new Promise((resolve) => child.once("close", (code, signal) => {
      // A leader that exited may leave members behind; the group stays held until it is gone.
      if (child.pid && groupIsGone(child.pid)) releaseGroup(child.pid);
      resolve({ code, signal });
    }));
    const entry = { child, started, exited, stopping: null };
    executions.set(id, entry);
    liveIds.add(id);
    try { await started; }
    catch (cause) {
      await exited;
      forget(id);
      throw new Error(`Could not start ${command}. Check the executable and working directory.`, { cause });
    }
    if (closing) {
      if (executions.has(id)) await stop(id);
      throw new Error("The conversation execution host closed during startup.");
    }
    return Object.freeze({
      id,
      pid: child.pid,
      stdin: child.stdin,
      stdout: child.stdout,
      exited,
      get running() { return child.exitCode === null && child.signalCode === null; }
    });
  }

  /**
   * Runs one native command to completion (capture) or leaves it running (detached).
   * @param {{ command: string, args: string[], cwd: string, baseEnv: import("@jskit-ai/kernel/server/types").RuntimeEnv,
   *   credentialHome?: { home?: string, username?: string }, mode: "capture" | "detached", logPath?: string, timeout?: number,
   *   limits?: object }} request
   */
  async function run({ command, args, cwd, baseEnv, credentialHome = {}, mode, logPath, timeout = 30_000, limits }) {
    if (!["capture", "detached"].includes(mode)) throw new TypeError("Native execution requires capture or detached mode.");
    if (!Number.isSafeInteger(timeout) || timeout <= 0) throw new TypeError("Native execution requires a positive timeout.");
    const env = { ...baseEnv };
    if (credentialHome.home) {
      if (!isAbsolute(credentialHome.home)) throw new TypeError("A credential home must be absolute.");
      Object.assign(env, { HOME: credentialHome.home,
        XDG_CACHE_HOME: join(credentialHome.home, ".cache"),
        XDG_CONFIG_HOME: join(credentialHome.home, ".config"),
        XDG_DATA_HOME: join(credentialHome.home, ".local", "share") });
      if (credentialHome.username) Object.assign(env, { USER: credentialHome.username, LOGNAME: credentialHome.username });
    }
    const captureRoot = mode === "capture" ? await mkdtemp(join(tmpdir(), "jskit-capture-")) : null;
    const outputPath = captureRoot ? join(captureRoot, "output.log") : logPath;
    let child;
    let timer;
    let cleanup = false;
    try {
      child = await start({ command, args, cwd, env, logPath: outputPath, limits });
      if (mode === "detached") {
        // A shared account service must not keep this Node event loop alive:
        // its durable runtime owner decides when to stop it through stop(id).
        // It stays owned here, so close() still stops it with every other run,
        // and the reaper still ends its group should this server end first.
        executions.get(child.id).child.unref();
        return { ok: true, pid: child.pid, execution: { id: child.id } };
      }
      let timedOut = false;
      const result = await Promise.race([child.exited, new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          stop(child.id).then(() => child.exited).then(resolve, reject);
        }, timeout);
      })]);
      clearTimeout(timer);
      // The timeout may have already retired this exact execution.
      if (executions.has(child.id)) await stop(child.id);
      cleanup = true;
      const file = await open(outputPath, "r");
      let output;
      try {
        const { size } = await file.stat();
        const bytes = Buffer.alloc(Math.min(size, 64 * 1024));
        const { bytesRead } = await file.read(bytes, 0, bytes.length, Math.max(0, size - bytes.length));
        output = bytes.subarray(0, bytesRead).toString("utf8");
      } finally { await file.close(); }
      return { ok: !timedOut && result.code === 0, exitCode: result.code, signal: result.signal, timedOut, output };
    } finally {
      clearTimeout(timer);
      if (captureRoot && (!child || cleanup)) await rm(captureRoot, { recursive: true, force: true });
    }
  }

  async function close() {
    closing = true;
    const results = await Promise.allSettled([...executions.keys()].map(stop));
    const errors = results.filter((result) => result.status === "rejected").map((result) => result.reason);
    if (errors.length) throw new AggregateError(errors, "Some owned native executions could not be stopped.");
  }

  return Object.freeze({

    start,

    run,

    stop,

    close

  });
}
