// Preloaded (`--import`) by `jskit test` into every process of its node --test runs. In a test file's own process
// (node --test starts one per file, with NODE_TEST_CONTEXT set), it stops the file at the time `jskit test` gave it
// (fileStop in time-report.mjs): a file that never finishes, because a test has no timeout or a server, child
// process, timer or socket was left open, then fails by name and the rest of the run still finishes and reports. It
// also stops a file whose tests and top-level after() hooks have all ended but whose process is still running
// `lingerMs` later (the linger bound): something its tests left open, an interval, a server, a socket or a child
// process, keeps it alive. Its after hooks, its teardown, get a bound of their own of the same length from its last
// test, so one that never ends is stopped too.
// Before it stops one, it says what is still open, from process.getActiveResourcesInfo() read in that process, or
// that nothing is: then the process was still busy when its stop got a turn. The runner's own process, worker threads
// and the processes a test starts do nothing.
// Those stops are timers in the file's process, which run only when its event loop takes a turn: a process that never
// yields (a synchronous loop, a microtask loop, a blocking call) never runs them. So the file's process also writes,
// at its start and whenever its tests end or start again, when it started and when its last test and after hooks
// ended (`running-<pid>.json`), and `jskit test` reads it and stops that process from outside a second past the same
// times (watchFileStops), by its process id, once it has checked that the process is still the file's: its parent
// and its command line. Whichever stops a file claims it first, so it is stopped and recorded once.
import { execFileSync } from "node:child_process";
import { existsSync, fstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { isatty } from "node:tty";
import { pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";

const STOPS_VARIABLE = "JSKIT_TEST_FILE_STOPS";
const STOPPED_PREFIX = "stopped-";
const LINGERED_PREFIX = "lingered-";
const EXITED_PREFIX = "exited-";
const RUNNING_PREFIX = "running-";
const RUNNING_RECORD = /^running-\d+\.json$/u;
const CLAIMED_PREFIX = "claimed-";
// How long past a file's stop time `jskit test` leaves its own stop, which names what holds it open, before it stops
// the file from outside: a process whose event loop takes turns runs its own stop within moments.
const OUTSIDE_GRACE_MS = 1000;
const WATCH_INTERVAL_MS = 250;
const NOT_YIELDING = "not yielding to its event loop";

// The machine's monotonic clock in milliseconds, the same in every process (node's process.hrtime), so one process
// reads another's times: taken now, so a test that stubs it does not change how its file is stopped.
const { bigint: hrtime } = process.hrtime;
const clock = () => Number(hrtime()) / 1e6;

/** The handle a stdio stream on `fd` is, as process.getActiveResourcesInfo() names it, if any. */
function stdioHandle(fd) {
  if (isatty(fd)) return "TTYWrap";
  const stat = fstatSync(fd);
  return stat.isFIFO() || stat.isSocket() ? "PipeWrap" : null;
}

/**
 * What keeps this process running: process.getActiveResourcesInfo(), less the process's own stdout and stderr, and
 * its stdin unless something reads it. Each stream is made at its first use (an `import` of node:process makes all
 * three), so all are made before counting: then each is one handle, listed whether or not it keeps the process alive.
 */
function heldOpen() {
  const { stdin } = process;
  const reading = stdin.readableFlowing === true || stdin.listenerCount("readable") > 0;
  const own = [process.stdout, process.stderr, ...(reading ? [] : [stdin])].map((stream) => stdioHandle(stream.fd));
  const resources = process.getActiveResourcesInfo();
  for (const name of own) {
    const at = name ? resources.indexOf(name) : -1;
    if (at >= 0) resources.splice(at, 1);
  }
  return resources;
}

/**
 * What held a process open past its last test, or that nothing did: then it was still working when its stop got a
 * turn. `null`: it was stopped from outside, never yielding, so nothing in it could be asked.
 * @param {string[] | null} resources
 */
function describeHold(resources) {
  if (resources === null) return `busy, ${NOT_YIELDING}`;
  return resources.length > 0
    ? `held open by: ${resources.join(", ")}`
    : "busy, not held open: process.getActiveResourcesInfo() lists nothing";
}

/** What a stop says as it is made, from the file's process or from outside it. */
const stoppedLine = (stopped) => `\njskit test: stopped ${stopped.file} after ${(stopped.ms / 1000).toFixed(1)} s, ${stopped.reason}.\n`;
const lingeredLine = (lingered) => `\njskit test: stopped ${lingered.file} ${(lingered.ms / 1000).toFixed(1)} s after its last test` +
  `${lingered.afterHooks ? ", its after hooks still running" : " and after hooks"}, ${describeHold(lingered.resources)}.\n`;

/** Claims the stop of process `pid`: only one of the file's own stop and the stop from outside makes it. */
function claimStop(directory, pid) {
  try {
    writeFileSync(path.join(directory, `${CLAIMED_PREFIX}${pid}`), "", { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

let procfs;

/**
 * The parent's process id and the command line of process `pid`, or null when none runs: from /proc where the system
 * has it (Linux), otherwise from ps (macOS and the BSDs).
 */
function processOf(pid) {
  procfs ??= existsSync("/proc/self/stat");
  try {
    if (procfs) {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // After the process's name, in parentheses that may hold any character: its state, then its parent's id.
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      return { ppid, command: readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ") };
    }
    const shown = execFileSync("ps", ["-ww", "-o", "ppid=", "-o", "command=", "-p", String(pid)],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const [, ppid, command] = /^\s*(\d+)\s+(.*)$/su.exec(shown) ?? [];
    return command === undefined ? null : { ppid: Number(ppid), command };
  } catch {
    return null;
  }
}

/**
 * Stops the file process `running` records from outside, by its process id, when that process is still the file's:
 * a child of the runner that started it, whose command line names the file. One that ended is left alone, and so is
 * any process that took its number since.
 */
function stopFromOutside(directory, running, now) {
  const { pid, ppid, file } = running;
  const found = processOf(pid);
  if (!found || found.ppid !== ppid || !found.command.includes(file) || !claimStop(directory, pid)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    return;
  }
  rmSync(path.join(directory, `${RUNNING_PREFIX}${pid}.json`), { force: true });
  const record = (prefix, value) => writeFileSync(path.join(directory, `${prefix}${pid}.json`), JSON.stringify(value));
  if (running.endedMs === null) {
    const stopped = { file, reason: `${running.reason}, ${NOT_YIELDING}`, ms: Math.round(now - running.startedMs) };
    record(STOPPED_PREFIX, stopped);
    process.stderr.write(stoppedLine(stopped));
  } else {
    const lingered = { file, ms: Math.round(now - running.endedMs), resources: null, afterHooks: !running.hooksEnded };
    record(LINGERED_PREFIX, lingered);
    process.stderr.write(lingeredLine(lingered));
  }
}

/**
 * Watches the file processes of `jskit test`'s runs, from the records they write in `directories` (the directories of
 * writeFileStops' files), and stops from outside each one still running OUTSIDE_GRACE_MS past its stop time, or past
 * its linger bound after its last test and after hooks, which its own stop would have made had its event loop taken a
 * turn. Run it in the process that starts the runs, which a busy test file never holds up.
 * @param {string[]} directories
 * @returns {() => void} ends the watch
 */
function watchFileStops(directories) {
  const decided = new Set();
  const look = () => {
    const now = clock();
    for (const directory of directories) {
      let names = [];
      try {
        names = readdirSync(directory);
      } catch {
        continue;
      }
      for (const name of names) {
        const where = path.join(directory, name);
        if (!RUNNING_RECORD.test(name) || decided.has(where)) continue;
        let running;
        try {
          running = JSON.parse(readFileSync(where, "utf8"));
        } catch {
          // Its process ended and removed it.
          continue;
        }
        const lingerAt = running.endedMs === null ? Infinity : running.endedMs + running.lingerMs;
        if (now < Math.min(running.startedMs + running.ms, lingerAt) + OUTSIDE_GRACE_MS) continue;
        decided.add(where);
        stopFromOutside(directory, running, now);
      }
    }
  };
  const timer = setInterval(look, WATCH_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

const stopsFile = process.env[STOPS_VARIABLE];
const runsTestFiles = process.execArgv.some((argument) => argument === "--test" || argument.startsWith("--test="));
if (stopsFile && isMainThread && process.env.NODE_TEST_CONTEXT && !runsTestFiles) {
  // A process this file starts is not one of the run's files.
  delete process.env[STOPS_VARIABLE];
  const entry = path.resolve(process.argv[1] || "");
  const stop = JSON.parse(readFileSync(stopsFile, "utf8"))[entry];
  if (stop) {
    const { lingerMs, ...hang } = stop;
    // Taken now, so a test that fakes timers or stubs process.exit does not change how its file is stopped.
    const { clearTimeout: stopTimer, setTimeout: startTimer } = globalThis;
    const { exit } = process;
    const directory = path.dirname(stopsFile);
    const record = (prefix, value) => writeFileSync(path.join(directory, `${prefix}${process.pid}.json`), JSON.stringify(value));
    const started = clock();
    // node:test has started the root's after() hooks, and has run them all; then the file's module had finished
    // loading too.
    let testsEnded = false;
    let hooksEnded = false;
    let loaded = false;
    // Tests running that started after the root's after() hooks: those a file declares after a top-level await.
    let late = 0;
    // When the linger bound last started, and its timer: at the file's last test while its after hooks run, then at
    // their end.
    let ended = null;
    let lingering;
    let stopping = false;
    // What `jskit test` reads to stop this process from outside (watchFileStops): its stop, when it started, and when
    // its linger bound started, or null while it has none; written whole, so it is never read half written.
    const running = path.join(directory, `${RUNNING_PREFIX}${process.pid}.json`);
    const report = () => {
      writeFileSync(`${running}.tmp`, JSON.stringify({
        ...stop, pid: process.pid, ppid: process.ppid, startedMs: started, endedMs: late > 0 ? null : ended, hooksEnded
      }));
      renameSync(`${running}.tmp`, running);
    };
    report();
    const lingered = () => {
      if (!claimStop(directory, process.pid)) return;
      stopping = true;
      const value = { file: hang.file, ms: Math.round(clock() - ended), resources: heldOpen(), afterHooks: !hooksEnded };
      record(LINGERED_PREFIX, value);
      writeFileSync(2, lingeredLine(value));
      exit.call(process, 1);
    };
    const settle = () => {
      if (!loaded || late > 0) return;
      stopTimer(lingering);
      ended = clock();
      report();
      // Unreferenced, as the stop below: a file that ends exits as it would have. One still busy past the bound with
      // nothing open either ends before this runs, and the run's report fails it from its exit record below, or
      // takes another turn and meets this late, with nothing to name.
      lingering = startTimer(lingered, lingerMs).unref();
    };
    startTimer(() => {
      // A file whose tests have all ended is lingering, however soon its stop came.
      if (ended !== null && late === 0) return lingered();
      if (!claimStop(directory, process.pid)) return;
      stopping = true;
      const stopped = { ...hang, ms: Math.round(clock() - started) };
      record(STOPPED_PREFIX, stopped);
      writeFileSync(2, stoppedLine(stopped));
      exit.call(process, 1);
    }, hang.ms).unref();
    const nodeTest = await import("node:test");
    // node:test runs the root's after() hooks, this one first, as soon as the file's last test so far has ended. A
    // test declared after a top-level await comes later still, so the bound starts once the file's module has also
    // finished loading, when its import settles; a test that starts after that holds the bound until it ends. The
    // after() hook this one adds runs after the file's own, as node:test runs the root's hooks as they are added, and
    // starts the bound again at their end. One that throws ends node:test's run of them, and the bound runs on from the
    // file's last test.
    nodeTest.after((context) => {
      testsEnded = true;
      const loading = () => {
        loaded = true;
        settle();
      };
      import(pathToFileURL(entry).href).then(loading, loading);
      context.after(() => {
        hooksEnded = true;
        settle();
      });
    });
    nodeTest.beforeEach(() => {
      if (!testsEnded) return;
      late += 1;
      stopTimer(lingering);
      report();
    });
    nodeTest.afterEach(() => {
      if (!testsEnded) return;
      late = Math.max(0, late - 1);
      settle();
    });
    // How long after its last test and after hooks the file's process ended, for the run's report.
    process.once("exit", () => {
      rmSync(running, { force: true });
      if (ended !== null && !stopping) record(EXITED_PREFIX, { file: hang.file, ms: Math.round(clock() - ended) });
    });
  }
}

export { EXITED_PREFIX, LINGERED_PREFIX, STOPPED_PREFIX, STOPS_VARIABLE, describeHold, watchFileStops };
