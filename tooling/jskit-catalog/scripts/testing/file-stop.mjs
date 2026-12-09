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
// at its start and whenever its tests end or start again, its id and start time and when its last test and after
// hooks ended (`running-<pid>-<start>.json`), and `jskit test` reads it and stops that process from outside a second
// (`graceMs`) past the same times (watchFileStops), by its process id, once it has checked that the process is still
// the file's (its id, start time and parent), and the processes it started with it. Its own stop, its exit and the
// stop from outside each claim the file's one stop record, so it is stopped and recorded once. On Windows, where
// processes are not read, a file has its own stop only.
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
const RUNNING_RECORD = /^running-[\d-]+\.json$/u;
const CLAIMED_PREFIX = "claimed-";
// How long past a file's stop time `jskit test` leaves its own stop, which names what holds it open, before it stops
// the file from outside, unless test-time-bounds.json sets `graceMs`: a process whose event loop takes turns runs its
// own stop within moments.
const GRACE_MS = 1000;
const WATCH_INTERVAL_MS = 250;
const NOT_YIELDING = "not yielding to its event loop";
// The outside stop reads processes from /proc (Linux) or ps (macOS and the BSDs); on Windows a file has its own stop
// only.
const OUTSIDE_STOP = process.platform !== "win32";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const PS_COLUMNS = ["-ww", "-o", "pid=", "-o", "ppid=", "-o", "stat=", "-o", "lstart="];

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

/**
 * Claims the stop of the process `key` names (its id and start time): only one of the file's own stop, its exit and the
 * stop from outside makes it. False only when another already claimed it; a claim that cannot be written does not hold
 * a stop back.
 */
function claimStop(directory, key, warn = warnOnce) {
  try {
    writeFileSync(path.join(directory, `${CLAIMED_PREFIX}${key}`), "", { flag: "wx" });
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    warn(`jskit test: could not claim a test file's stop in ${directory} (${error.code ?? error.message}); stopping it anyway.\n`);
    return true;
  }
}

const warned = new Set();
/** Writes `text` to stderr once in this process. */
function warnOnce(text) {
  if (warned.has(text)) return;
  warned.add(text);
  writeFileSync(2, text);
}

let procfs;
const hasProcfs = () => (procfs ??= existsSync("/proc/self/stat"));

/** A process's state, parent and start time (clock ticks after boot) from its /proc/<pid>/stat. */
function procStat(text) {
  // After the process's name, in parentheses that may hold any character, its fields from the third on.
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return { state: fields[0], ppid: Number(fields[1]), start: Number(fields[19]) };
}

/** A ps start time (`lstart` in the C locale and UTC, `Wed Dec  9 21:48:00 2026`) in seconds since 1970, or null. */
function psStart(text) {
  const match = /^[A-Z][a-z]{2}\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/u.exec(text.trim());
  const month = match ? MONTHS.indexOf(match[1]) : -1;
  if (month < 0) return null;
  const [day, hours, minutes, seconds, year] = match.slice(2).map(Number);
  return Date.UTC(year, month, day, hours, minutes, seconds) / 1000;
}

/**
 * The processes in the output of `ps -o pid= -o ppid= -o stat= -o lstart=` (PS_COLUMNS), each `{ pid, ppid, state,
 * start }`, its start in seconds since 1970; a line it cannot read is left out.
 * @param {string} text
 */
function parsePs(text) {
  return text.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/u.exec(line);
    const start = match ? psStart(match[4]) : null;
    return start === null ? [] : [{ pid: Number(match[1]), ppid: Number(match[2]), state: match[3], start }];
  });
}

/** ps in the C locale and UTC, so a start time reads the same from every process. */
const ps = (args) => execFileSync("ps", [...PS_COLUMNS, ...args],
  { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, stdio: ["ignore", "pipe", "ignore"] });

/**
 * Process `pid`: `{ state: "found", ppid, start, tgid }`; `{ state: "gone" }` when no process has that id, or the one
 * that has it has ended and waits for its parent to collect it; `{ state: "unknown", why, final }` when it cannot be
 * read, `final` when it never can be here. From /proc where the system has it (Linux; `tgid` tells a process from a
 * thread, whose id /proc also answers), otherwise from ps (macOS and the BSDs), `start` in clock ticks after boot from
 * /proc and in seconds since 1970 from ps: one process's start time read the same way twice is the same number.
 * @param {number} pid
 * @param {{ procfs?: boolean }} [how]
 */
function processOf(pid, { procfs: fromProc = hasProcfs() } = {}) {
  if (!OUTSIDE_STOP) return { state: "unknown", why: "processes are not read on Windows", final: true };
  try {
    if (fromProc) {
      const { state, ppid, start } = procStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
      const tgid = Number(/^Tgid:\s*(\d+)$/mu.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]);
      return state === "Z" || state === "X" ? { state: "gone" } : { state: "found", ppid, start, tgid };
    }
    const [found] = parsePs(ps(["-p", String(pid)])).filter((entry) => entry.pid === pid);
    if (!found) return { state: "unknown", why: "ps printed nothing it could read", final: false };
    return found.state.startsWith("Z") ? { state: "gone" } : { state: "found", ppid: found.ppid, start: found.start, tgid: pid };
  } catch (error) {
    if (fromProc && error.code === "ENOENT") return { state: "gone" };
    // ps exits 1, printing nothing, for a process id no process has.
    if (!fromProc && error.status === 1 && !error.stdout) return { state: "gone" };
    const final = !fromProc && error.code === "ENOENT";
    return { state: "unknown", why: final ? "ps is not installed" : (error.code ?? error.message), final };
  }
}

/** Every process descended from process `pid`, each `{ pid, start }`, from one reading of the system's processes. */
function descendantsOf(pid) {
  const all = hasProcfs()
    ? readdirSync("/proc").filter((name) => /^\d+$/u.test(name)).flatMap((name) => {
      try {
        return [{ pid: Number(name), ...procStat(readFileSync(`/proc/${name}/stat`, "utf8")) }];
      } catch {
        // It ended while the list was read.
        return [];
      }
    })
    : parsePs(ps(["-A"]));
  const children = new Map();
  for (const entry of all) {
    if (!children.has(entry.ppid)) children.set(entry.ppid, []);
    children.get(entry.ppid).push(entry);
  }
  const found = [];
  for (let at = [pid]; at.length > 0;) {
    const next = at.flatMap((parent) => children.get(parent) ?? []);
    found.push(...next.map(({ pid: id, start }) => ({ pid: id, start })));
    at = next.map((entry) => entry.pid);
  }
  return found;
}

/**
 * Stops the file process `running` records from outside, by its process id, when that process is still the file's:
 * the same id, start time and parent (on Linux, a process, not a thread); then the processes it started, each by its
 * id once its start time shows it is the same process, so a blocked command does not run on and a pipe they share
 * with the runner does not hold it up. Says why when it does not stop it. Resolves to "done", or "retry" when the
 * process cannot be read yet.
 */
function stopFromOutside({ directory, label }, running, now, write) {
  const { pid, file, key } = running;
  const name = label ? `${label}: ${file}` : file;
  const found = processOf(pid);
  if (found.state === "unknown" && !found.final) {
    write(`\njskit test: cannot read process ${pid} yet to stop ${name} (${found.why}); trying again.\n`, `retry ${key}`);
    return "retry";
  }
  const declined = found.state === "unknown" ? `its process cannot be read here (${found.why})`
    : found.state === "gone" ? `its process ${pid} has already ended, without the record its exit writes (a signal or a crash ended it)`
      : found.tgid !== pid ? `process id ${pid} is now a thread of another process, so its own process has ended`
        : found.start !== running.start || found.ppid !== running.ppid
          ? `process id ${pid} now belongs to another process, so its own process has ended` : null;
  if (declined) {
    write(`\njskit test: did not stop ${name}: ${declined}.\n`);
    return "done";
  }
  // Claimed already: its own stop is making it, or its process is exiting by itself.
  if (!claimStop(directory, key, write)) return "done";
  let started = [];
  try {
    started = descendantsOf(pid);
  } catch (error) {
    write(`\njskit test: could not list the processes ${name} started (${error.code ?? error.message}).\n`);
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // It ended as it was stopped: it was still past its stop.
  }
  const stopped = started.filter((child) => {
    const current = processOf(child.pid);
    if (current.state !== "found" || current.start !== child.start) return false;
    try {
      process.kill(child.pid, "SIGKILL");
      return true;
    } catch {
      return false;
    }
  });
  const lingering = running.endedMs !== null;
  const value = lingering
    ? { file, ms: Math.round(now - running.endedMs), resources: null, afterHooks: !running.hooksEnded }
    : { file, reason: `${running.reason}, ${NOT_YIELDING}`, ms: Math.round(now - running.startedMs), outside: true };
  try {
    rmSync(path.join(directory, `${RUNNING_PREFIX}${key}.json`), { force: true });
    writeFileSync(path.join(directory, `${lingering ? LINGERED_PREFIX : STOPPED_PREFIX}${key}.json`), JSON.stringify(value));
  } catch (error) {
    write(`\njskit test: could not record the stop of ${name} (${error.code ?? error.message}).\n`);
  }
  write((lingering ? lingeredLine : stoppedLine)({ ...value, file: name }));
  if (stopped.length > 0) {
    write(`jskit test: also stopped the ${stopped.length === 1 ? "process" : `${stopped.length} processes`} ${name} started ` +
      `(${stopped.map((child) => child.pid).join(", ")}).\n`);
  }
  return "done";
}

/**
 * Watches the file processes of `jskit test`'s runs, from the records they write in each watched directory (that of a
 * run's writeFileStops file; `label`, a pool's group, prefixes its files' names), and stops from outside each one still
 * running its grace (`graceMs`, a second) past its stop time, or past its linger bound after its last test and after
 * hooks, which its own stop would have made had its event loop taken a turn. Run it in the process that starts the
 * runs, which a busy test file never holds up. Does nothing on Windows.
 * @param {Array<string | { directory: string, label?: string }>} directories each a directory, or one with its label
 * @param {{ write?: (text: string) => void }} [options] where it says what it does: stderr
 * @returns {() => void} ends the watch
 */
function watchFileStops(directories, { write = (text) => process.stderr.write(text) } = {}) {
  if (!OUTSIDE_STOP) return () => {};
  const watched = directories.map((entry) => (typeof entry === "string" ? { directory: entry } : entry));
  const decided = new Set();
  const said = new Set();
  // Says `text`, once for `once` when it is given.
  const say = (text, once) => {
    if (once && said.has(once)) return;
    if (once) said.add(once);
    write(text);
  };
  const look = () => {
    const now = clock();
    for (const entry of watched) {
      let names = [];
      try {
        names = readdirSync(entry.directory);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!RUNNING_RECORD.test(name)) continue;
        let text;
        try {
          text = readFileSync(path.join(entry.directory, name), "utf8");
        } catch {
          // Its process ended and removed it.
          continue;
        }
        try {
          const running = JSON.parse(text);
          if (decided.has(running.key)) continue;
          const lingerAt = running.endedMs === null ? Infinity : running.endedMs + running.lingerMs;
          if (now < Math.min(running.startedMs + running.ms, lingerAt) + (running.graceMs ?? GRACE_MS)) continue;
          if (stopFromOutside(entry, running, now, say) === "done") decided.add(running.key);
        } catch (error) {
          say(`\njskit test: could not read a test file's stop record ${name} (${error.message}).\n`, `record ${name} ${error.message}`);
        }
      }
    }
  };
  const timer = setInterval(() => {
    try {
      look();
    } catch (error) {
      try {
        say(`\njskit test: the outside stop of test files failed (${error.code ?? error.message}); it keeps watching.\n`,
          `failed ${error.code ?? error.message}`);
      } catch {
        // Nowhere left to say it.
      }
    }
  }, WATCH_INTERVAL_MS);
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
    const { file, ms, reason, lingerMs } = stop;
    const hang = { file, ms, reason };
    // Taken now, so a test that fakes timers or stubs process.exit does not change how its file is stopped.
    const { clearTimeout: stopTimer, setImmediate: nextTurn, setTimeout: startTimer } = globalThis;
    const { exit } = process;
    const directory = path.dirname(stopsFile);
    // This process's start time, which tells it from any later process given its id: without it (on Windows, or
    // where processes cannot be read), the file has its own stop only.
    const own = processOf(process.pid);
    const start = own.state === "found" ? own.start : null;
    // What names its records and claims: its id and start time.
    const key = start === null ? String(process.pid) : `${process.pid}-${start}`;
    const record = (prefix, value) => {
      try {
        writeFileSync(path.join(directory, `${prefix}${key}.json`), JSON.stringify(value));
      } catch (error) {
        warnOnce(`\njskit test: could not record ${hang.file}'s stop (${error.code ?? error.message}).\n`);
      }
    };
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
    // What `jskit test` reads to stop this process from outside (watchFileStops): its stop, its id and start time, and
    // when its linger bound started, or null while it has none; written whole, so it is never read half written. One
    // that cannot be written leaves the file its own stop, and never fails a node:test hook.
    const running = path.join(directory, `${RUNNING_PREFIX}${key}.json`);
    const report = () => {
      if (start === null) return;
      try {
        writeFileSync(`${running}.tmp`, JSON.stringify({
          ...stop, key, pid: process.pid, ppid: process.ppid, start, startedMs: started, endedMs: late > 0 ? null : ended, hooksEnded
        }));
        renameSync(`${running}.tmp`, running);
      } catch (error) {
        warnOnce(`\njskit test: could not write ${hang.file}'s record for its stop from outside (${error.code ?? error.message}); ` +
          "only its own stop can stop it.\n");
      }
    };
    report();
    const lingered = () => {
      if (!claimStop(directory, key)) return;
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
      if (!claimStop(directory, key)) return;
      stopping = true;
      const stopped = { ...hang, ms: Math.round(clock() - started) };
      record(STOPPED_PREFIX, stopped);
      writeFileSync(2, stoppedLine(stopped));
      exit.call(process, 1);
    }, hang.ms).unref();
    const nodeTest = await import("node:test");
    // node:test runs the root's after() hooks, this one first, as soon as the file's last test so far has ended. A
    // test declared after a top-level await comes later still, so the bound starts once the file's module has also
    // finished loading, when its import settles; a test that starts after that holds the bound until it ends. This
    // hook lets the file's own after hooks start once that import settles, or at the event loop's next turn while
    // the module still loads, so the bound has started before an after hook that blocks. The after() hook this one
    // adds runs after the file's own, as node:test runs the root's hooks as they are added, and starts the bound again
    // at their end. One that throws ends node:test's run of them, and the bound runs on from the file's last test.
    nodeTest.after((context) => {
      testsEnded = true;
      const loading = () => {
        loaded = true;
        settle();
      };
      context.after(() => {
        hooksEnded = true;
        settle();
      });
      return Promise.race([import(pathToFileURL(entry).href).then(loading, loading), new Promise((resolve) => nextTurn(resolve))]);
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
    // How long after its last test and after hooks the file's process ended, for the run's report, unless a stop from
    // outside claimed it first.
    process.once("exit", () => {
      rmSync(running, { force: true });
      if (ended !== null && !stopping && claimStop(directory, key)) record(EXITED_PREFIX, { file: hang.file, ms: Math.round(clock() - ended) });
    });
  }
}

export {
  EXITED_PREFIX,
  GRACE_MS,
  LINGERED_PREFIX,
  STOPPED_PREFIX,
  STOPS_VARIABLE,
  claimStop,
  describeHold,
  parsePs,
  processOf,
  watchFileStops
};
