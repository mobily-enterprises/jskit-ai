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
// at its start, whenever its tests end or start again, and as it begins to exit, its id and start time, when its last
// test and after hooks ended and when it began to exit (`running-<pid>-<start>.json`), and `jskit test` reads it and
// stops that process from outside a second (`graceMs`) past the same times, or its linger bound after it began to exit
// (watchFileStops), by its process id, once it has checked that the process is still the file's; that reads every
// process, kills the file's, then the processes it had started. A file's own stop ends the processes it started, then
// itself. Its own stop, its exit and the stop from outside each claim the file's one stop record, so a stop is recorded
// once; an exit then stopped from outside adds a record of its own (`lingered-<key>-exit.json`), and a second line in
// the report. The exit window covers Node's own work as the process exits, which is never cut short when it writes
// coverage or a profile, unless the file's own stop made that exit: Node joins its thread pool as it exits, so a call
// still running there (an open() of a FIFO no process writes to) holds that exit for ever. This works on Linux, and on
// macOS by ps, not yet verified on a Mac; on Windows, where processes are not read, a file has its own stop only.
// A test file's own process also gets, before the file loads, a folder of its own in the run's folder for the files a
// JSKIT app keeps in its own folder by default, its uploads and sign-in's files (app-files.mjs), which the run removes.
import { execFileSync } from "node:child_process";
import { existsSync, fstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { isatty } from "node:tty";
import { pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";
import { useFileAppFolders } from "./app-files.mjs";

const STOPS_VARIABLE = "JSKIT_TEST_FILE_STOPS";
const STOPPED_PREFIX = "stopped-";
const LINGERED_PREFIX = "lingered-";
const EXITED_PREFIX = "exited-";
const RUNNING_PREFIX = "running-";
const RUNNING_RECORD = /^running-[\d-]+\.json$/u;
const CLAIMED_PREFIX = "claimed-";
// How long a file's process took to exit, from its exit listeners to its end, as the stop from outside saw it.
const EXIT_TOOK_PREFIX = "exit-took-";
// Node's own work as a process exits, after its exit listeners, which can take long: a profile it writes. Only these
// flags turn one on; `--cpu-prof-interval`, `--heap-prof-dir` and the like only shape one already on.
const PROFILING = /^--(?:cpu-prof|heap-prof|prof)$/u;
// How long past a file's stop time `jskit test` leaves its own stop, which names what holds it open, before it stops
// the file from outside, unless test-time-bounds.json sets `graceMs`: a process whose event loop takes turns runs its
// own stop within moments.
const GRACE_MS = 1000;
const WATCH_INTERVAL_MS = 250;
// The least grace: two of the watch's looks, so a file's own stop always gets one.
const GRACE_MIN_MS = 2 * WATCH_INTERVAL_MS;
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
const lingeredLine = (lingered) => (lingered.exiting
  ? `\njskit test: stopped ${lingered.file} ${(lingered.ms / 1000).toFixed(1)} s after its process began to exit, ` +
    `${describeHold(lingered.resources)}.\n`
  : `\njskit test: stopped ${lingered.file} ${(lingered.ms / 1000).toFixed(1)} s after its last test` +
    `${lingered.afterHooks ? ", its after hooks still running" : " and after hooks"}, ${describeHold(lingered.resources)}.\n`);
/** What a stop says of the processes the file had started, which it stopped too. */
const startedLine = (file, stopped) => (stopped.length === 0 ? "" : `jskit test: also stopped the ` +
  `${stopped.length === 1 ? "process" : `${stopped.length} processes`} ${file} started (${stopped.join(", ")}).\n`);

/**
 * Claims the stop record of the process `key` names, writing when (the machine's monotonic clock): only one of the
 * file's own stop, its exit and the stop from outside writes it. False only when another already claimed it; a claim
 * that cannot be written does not hold a stop back.
 */
function claimStop(directory, key, warn = warnOnce) {
  try {
    writeFileSync(path.join(directory, `${CLAIMED_PREFIX}${key}`), String(clock()), { flag: "wx" });
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    warn(`jskit test: could not claim a test file's stop in ${directory} (${error.code ?? error.message}); stopping it anyway.\n`);
    return true;
  }
}

/** Whether the stop record of the process `key` names is claimed. */
const claimed = (directory, key) => existsSync(path.join(directory, `${CLAIMED_PREFIX}${key}`));

/** When the stop record of the process `key` names was claimed, or null when that cannot be read. */
function claimedWhen(directory, key) {
  try {
    const ms = Number(readFileSync(path.join(directory, `${CLAIMED_PREFIX}${key}`), "utf8"));
    return ms > 0 ? ms : null;
  } catch {
    return null;
  }
}

/**
 * What names a file process's records and claims: its id and start time, or, with no start time, its id and a part no
 * other process has, so a later process given the same id never finds its claims taken. Only a key with a start time
 * names a record for the stop from outside.
 * @param {number} pid
 * @param {number | null} start
 */
const stopKey = (pid, start) => (start === null ? `${pid}-${globalThis.crypto.randomUUID()}` : `${pid}-${start}`);

const warned = new Set();
/** Writes `text` to stderr once in this process, if it can. */
function warnOnce(text) {
  if (warned.has(text)) return;
  warned.add(text);
  try {
    writeFileSync(2, text);
  } catch {
    // A stderr that takes no more now (EAGAIN) loses the warning, never the run.
  }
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
  { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, stdio: ["ignore", "pipe", "pipe"] });

/** What a failed ps says of a process: no such process (exit 1, saying nothing), or that it cannot be read. */
function psFailure(error) {
  if (error.status === 1 && !error.stdout && !error.stderr) return { state: "gone" };
  const final = error.code === "ENOENT";
  const said = String(error.stderr ?? "").trim().split("\n")[0];
  return { state: "unknown", why: final ? "ps is not installed" : (said || error.code || error.message), final };
}

/**
 * Process `pid`: `{ state: "found", ppid, start, tgid }`; `{ state: "gone" }` when no process has that id, or the one
 * that has it has ended and waits for its parent to collect it; `{ state: "unknown", why, final }` when it cannot be
 * read, `final` when it never can be here. From /proc where the system has it (Linux; `tgid` tells a process from a
 * thread, whose id /proc also answers), otherwise from ps (macOS and the BSDs), `start` in clock ticks after boot from
 * /proc and in seconds since 1970 from ps: one process's start time read the same way twice is the same number.
 * `processes`, a reading of every process (readProcesses), answers in place of ps.
 * @param {number} pid
 * @param {{ procfs?: boolean, processes?: () => Map<number, { ppid: number, state: string, start: number }> }} [how]
 */
function processOf(pid, { procfs: fromProc = hasProcfs(), processes } = {}) {
  if (!OUTSIDE_STOP) return { state: "unknown", why: "processes are not read on Windows", final: true };
  try {
    if (fromProc) {
      const { state, ppid, start } = procStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
      const tgid = Number(/^Tgid:\s*(\d+)$/mu.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]);
      return state === "Z" || state === "X" ? { state: "gone" } : { state: "found", ppid, start, tgid };
    }
    const found = processes ? processes().get(pid) : parsePs(ps(["-p", String(pid)])).find((entry) => entry.pid === pid);
    if (!found) return processes ? { state: "gone" } : { state: "unknown", why: "ps printed nothing it could read", final: false };
    return found.state.startsWith("Z") ? { state: "gone" } : { state: "found", ppid: found.ppid, start: found.start, tgid: pid };
  } catch (error) {
    if (fromProc) return error.code === "ENOENT" ? { state: "gone" } : { state: "unknown", why: error.code ?? error.message, final: false };
    return psFailure(error);
  }
}

/** Every process on the system by its id, each `{ ppid, state, start }`: one reading of /proc, or one ps. */
function readProcesses() {
  const entries = hasProcfs()
    ? readdirSync("/proc").filter((name) => /^\d+$/u.test(name)).flatMap((name) => {
      try {
        return [{ pid: Number(name), ...procStat(readFileSync(`/proc/${name}/stat`, "utf8")) }];
      } catch {
        // It ended while the list was read.
        return [];
      }
    })
    : parsePs(ps(["-A"]));
  return new Map(entries.map((entry) => [entry.pid, entry]));
}

/** The processes descended from process `pid` in `processes` (readProcesses), each `{ pid, start }`. */
function descendantsIn(processes, pid) {
  const children = new Map();
  for (const entry of processes.values()) {
    if (!children.has(entry.ppid)) children.set(entry.ppid, []);
    children.get(entry.ppid).push(entry);
  }
  const found = [];
  const seen = new Set([pid]);
  for (let at = [pid]; at.length > 0;) {
    const next = at.flatMap((parent) => children.get(parent) ?? []).filter((entry) => !seen.has(entry.pid));
    for (const entry of next) seen.add(entry.pid);
    found.push(...next.map((entry) => ({ pid: entry.pid, start: entry.start })));
    at = next.map((entry) => entry.pid);
  }
  return found;
}

/**
 * Kills each of `started` (each `{ pid, start }`) that a fresh reading shows is still the same process, by its id: one
 * reading of each from /proc, or one ps for them all. Returns the ids it killed.
 */
function killSame(started) {
  if (started.length === 0) return [];
  const now = hasProcfs() ? null : readProcesses();
  return started.filter(({ pid, start }) => {
    const current = processOf(pid, now ? { processes: () => now } : {});
    if (current.state !== "found" || current.start !== start) return false;
    try {
      process.kill(pid, "SIGKILL");
      return true;
    } catch {
      return false;
    }
  }).map(({ pid }) => pid);
}

/**
 * Stops the processes that process `pid` started, and theirs, read from `processes` (readProcesses) before, each by
 * its id once its start time shows it is the same process: so a command a test waits on does not run on, and a pipe
 * they share with the runner does not hold the run. That includes one a test started detached on purpose
 * (`spawn(…, { detached: true })`), which is still its child; a daemon that forked again and was handed to init is no
 * longer a descendant, and is left running. Returns the ids it stopped.
 */
function stopStarted(pid, processes) {
  return killSame(descendantsIn(processes, pid));
}

/**
 * Stops the file process `running` records from outside, by its process id, when that process is still the file's:
 * the same id and start time, and on Linux a process, not a thread; elsewhere, where a start time is read to the
 * second, the same parent too. It reads every process, kills the file's, then the processes it had started
 * (stopStarted). Says why when it does not stop it, except one already exiting, whose end is expected. Returns
 * "done"; "retry" when the process cannot be read yet; "claimed" when its own stop or its exit claimed its stop record
 * first, so it is ending by itself, and is watched from then on as exiting; "wait" when it is exiting while Node writes
 * its coverage or a profile, which is never cut short; "exited" when it was exiting and has ended, though its parent
 * may not have collected it yet (alive() still finds such a process), so its exit is timed now.
 */
function stopFromOutside({ directory, label }, running, now, write, processes) {
  const { pid, file, key } = running;
  const name = label ? `${label}: ${file}` : file;
  const exiting = running.exitingMs !== null;
  // A process id no process has needs nothing more read: most files are long gone when their exit's time is up.
  const found = alive(pid) ? processOf(pid, hasProcfs() ? {} : { processes }) : { state: "gone" };
  if (found.state === "unknown" && !found.final) {
    write(`\njskit test: cannot read process ${pid} yet to stop ${name} (${found.why}); trying again.\n`, `retry ${key}`);
    return "retry";
  }
  if (found.state === "gone") {
    // Ended as it should: in its exit, or just now, its exit having claimed its record or marked it exiting.
    if (exiting) return "exited";
    if (claimed(directory, key) || readRunning(path.join(directory, `${RUNNING_PREFIX}${key}.json`))?.exitingMs != null) return "done";
    write(`\njskit test: did not stop ${name}: its process ${pid} has already ended, without the record its exit writes (a signal or a crash ended it).\n`);
    return "done";
  }
  const declined = found.state === "unknown" ? `its process cannot be read here (${found.why})`
    : found.tgid !== pid ? `process id ${pid} is now a thread of another process, so its own process has ended`
      : found.start !== running.start || (!hasProcfs() && found.ppid !== running.ppid)
        ? `process id ${pid} now belongs to another process, so its own process has ended` : null;
  if (declined) {
    if (!exiting) write(`\njskit test: did not stop ${name}: ${declined}.\n`);
    return "done";
  }
  const exitingFor = () => `${running.exitingAtLeast ? "at least " : ""}${(Math.round(now - running.exitingMs) / 1000).toFixed(1)} s`;
  // A file its own stop already stopped is failing anyway: its exit is not left to finish, however its coverage or
  // profile fares. Its exit can wait for ever on work in Node's thread pool, which Node joins as a process exits: an
  // open() of a FIFO no process opens to write never returns, and no signal but SIGKILL ends it.
  if (exiting && running.exitWork && !running.stopped) {
    write(`\njskit test: ${name} has been exiting ${exitingFor()}, past its ${(running.lingerMs / 1000).toFixed(1)} s linger bound, ` +
      `and is not stopped from outside: Node writes ${running.exitWork === "NODE_V8_COVERAGE" ? "its coverage (NODE_V8_COVERAGE)" : `a profile (${running.exitWork})`} as it exits.\n`, `exit work ${key}`);
    return "wait";
  }
  // The claim decides who writes its stop record, not whether it is stopped: a process whose own stop or exit claimed
  // it is ending, and is stopped all the same once it has been exiting longer than its linger bound.
  if (!exiting && !claimStop(directory, key, write)) return "claimed";
  let all;
  try {
    all = processes();
  } catch (error) {
    write(`\njskit test: could not list the processes ${name} started (${error.code ?? error.message}).\n`);
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // It ended as it was stopped: it was still past its stop.
  }
  let started = [];
  try {
    started = all ? stopStarted(pid, all) : [];
  } catch (error) {
    write(`\njskit test: could not stop the processes ${name} started (${error.code ?? error.message}).\n`);
  }
  const lingering = running.endedMs !== null;
  const value = exiting ? { file, ms: Math.round(now - running.exitingMs), resources: null, exiting: true,
    ...(running.exitingAtLeast ? { atLeast: true } : {}), ...(running.stopped ? { stopped: true } : {}) }
    : lingering ? { file, ms: Math.round(now - running.endedMs), resources: null, afterHooks: !running.hooksEnded }
      : { file, reason: `${running.reason}, ${NOT_YIELDING}`, ms: Math.round(now - running.startedMs), outside: true };
  // An exit stopped from outside has a record of its own, beside the one its exit or its own stop wrote.
  const recorded = exiting ? `${LINGERED_PREFIX}${key}-exit` : `${lingering ? LINGERED_PREFIX : STOPPED_PREFIX}${key}`;
  try {
    writeFileSync(path.join(directory, `${recorded}.json`), JSON.stringify(value));
    rmSync(path.join(directory, `${RUNNING_PREFIX}${key}.json`), { force: true });
  } catch (error) {
    write(`\njskit test: could not record the stop of ${name} (${error.code ?? error.message}).\n`);
  }
  write((exiting || lingering ? lingeredLine : stoppedLine)({ ...value, file: name }));
  write(startedLine(name, started));
  return "done";
}

/** Whether some process has id `pid` (one this process may not signal too). */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** A file process's record for its stop from outside, or null when there is none or it is half written. */
function readRunning(where) {
  try {
    return JSON.parse(readFileSync(where, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Watches the file processes of `jskit test`'s runs, from the records they write in each watched directory (that of a
 * run's writeFileStops file; `label`, a pool's group, prefixes its files' names), and stops from outside each one still
 * running its grace (`graceMs`, a second) past its stop time, or past its linger bound after its last test and after
 * hooks, which its own stop would have made had its event loop taken a turn, or still exiting its linger bound after it
 * began to exit, its exit listeners never ending. Run it in the process that starts the runs, which a busy test file
 * never holds up. Does nothing on Windows.
 * @param {Array<string | { directory: string, label?: string }>} directories each a directory, or one with its label
 * @param {{ write?: (text: string) => void }} [options] where it says what it does: stderr
 * @returns {() => void} ends the watch
 */
function watchFileStops(directories, { write = (text) => process.stderr.write(text) } = {}) {
  if (!OUTSIDE_STOP) return () => {};
  const watched = directories.map((entry) => (typeof entry === "string" ? { directory: entry } : entry));
  // The records it has decided, which it also removes.
  const decided = new Set();
  // A file whose stop record its own stop or its exit claimed has been exiting since that claim (`atLeast` since this
  // watch found it, when the claim's time cannot be read).
  const claimedAt = new Map();
  const said = new Set();
  // Says `text`, once for `once` when it is given.
  const say = (text, once) => {
    if (once && said.has(once)) return;
    if (once) said.add(once);
    write(text);
  };
  const look = () => {
    const now = clock();
    // Every process, read at most once a look, and only when a file is due.
    let all;
    const processes = () => (all ??= readProcesses());
    for (const entry of watched) {
      let names = [];
      try {
        names = readdirSync(entry.directory);
      } catch {
        continue;
      }
      for (const name of names) {
        const where = path.join(entry.directory, name);
        if (!RUNNING_RECORD.test(name) || decided.has(where)) continue;
        let text;
        try {
          text = readFileSync(where, "utf8");
        } catch {
          // Its process removed it.
          continue;
        }
        try {
          const running = JSON.parse(text);
          const claim = claimedAt.get(running.key);
          const exitingMs = running.exitingMs ?? claim?.ms ?? null;
          const decide = () => {
            decided.add(where);
            rmSync(where, { force: true });
          };
          // An exiting process that has ended: its record goes, with how long its exit took.
          const exited = () => {
            if (running.exitingMs !== null) {
              try {
                writeFileSync(path.join(entry.directory, `${EXIT_TOOK_PREFIX}${running.key}.json`),
                  JSON.stringify({ file: running.file, ms: Math.round(now - running.exitingMs) }));
              } catch {
                // Its exit goes untimed; nothing else depends on it.
              }
            }
            decide();
          };
          if (exitingMs !== null && !alive(running.pid)) {
            exited();
            continue;
          }
          const due = exitingMs !== null ? exitingMs + running.lingerMs
            : Math.min(running.startedMs + running.ms, running.endedMs === null ? Infinity : running.endedMs + running.lingerMs);
          if (now < due + (running.graceMs ?? GRACE_MS)) continue;
          const outcome = stopFromOutside(entry, { ...running, exitingMs, exitingAtLeast: running.exitingMs === null && claim?.atLeast }, now, say, processes);
          if (outcome === "claimed") {
            const ms = claimedWhen(entry.directory, running.key);
            claimedAt.set(running.key, ms === null ? { ms: now, atLeast: true } : { ms, atLeast: false });
          }
          else if (outcome === "exited") exited();
          else if (outcome === "done") decide();
        } catch (error) {
          say(`\njskit test: could not read a test file's stop record ${name} (${error.message}).\n`, `record ${name} ${error.message}`);
        }
      }
    }
  };
  const lookSafely = () => {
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
  };
  let timer = setInterval(lookSafely, WATCH_INTERVAL_MS);
  timer.unref();
  // Ending the watch looks once more, so the exits of the last files are timed before the run reports.
  return () => {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
    lookSafely();
  };
}

const stopsFile = process.env[STOPS_VARIABLE];
const runsTestFiles = process.execArgv.some((argument) => argument === "--test" || argument.startsWith("--test="));
if (stopsFile && isMainThread && process.env.NODE_TEST_CONTEXT && !runsTestFiles) {
  // A process this file starts is not one of the run's files.
  delete process.env[STOPS_VARIABLE];
  // Its uploads and sign-in's files, and those of the processes it starts, go to a folder of its own.
  useFileAppFolders(path.dirname(stopsFile));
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
    if (start === null && OUTSIDE_STOP) {
      warnOnce(`\njskit test: could not read ${file}'s process start time (${own.why ?? own.state}); only its own stop can stop it.\n`);
    }
    const key = stopKey(process.pid, start);
    const record = (prefix, value) => {
      try {
        writeFileSync(path.join(directory, `${prefix}${key}.json`), JSON.stringify(value));
      } catch (error) {
        warnOnce(`\njskit test: could not record ${file}'s stop (${error.code ?? error.message}).\n`);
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
    // What `jskit test` reads to stop this process from outside (watchFileStops): its stop, its id and start time,
    // when its linger bound started, or null while it has none, and when it began to exit; written whole, so it is
    // never read half written. One that cannot be written leaves the file its own stop, and never fails a node:test
    // hook or its exit.
    const running = path.join(directory, `${RUNNING_PREFIX}${key}.json`);
    // Node's own work as this process exits, after its exit listeners, which the stop from outside never cuts short:
    // the coverage NODE_V8_COVERAGE asks for, or a profile a flag here or in NODE_OPTIONS asks for.
    const exitWork = process.env.NODE_V8_COVERAGE ? "NODE_V8_COVERAGE"
      : [...process.execArgv, ...(process.env.NODE_OPTIONS ?? "").split(/\s+/u)].find((argument) => PROFILING.test(argument)) ?? null;
    const report = (exitingMs = null) => {
      if (start === null) return;
      try {
        writeFileSync(`${running}.tmp`, JSON.stringify({
          ...stop, key, pid: process.pid, ppid: process.ppid, start, startedMs: started, endedMs: late > 0 ? null : ended, hooksEnded,
          exitingMs, exitWork, stopped: stopping
        }));
        renameSync(`${running}.tmp`, running);
      } catch (error) {
        warnOnce(`\njskit test: could not write ${file}'s record for its stop from outside (${error.code ?? error.message}); ` +
          "only its own stop can stop it.\n");
      }
    };
    report();
    // Before its own stop ends this process, it stops the processes it started, as the stop from outside does after it
    // kills a file's process, so a pipe they share with the runner does not hold the run whichever stop comes first.
    const exitStopped = () => {
      if (OUTSIDE_STOP) {
        let stopped = [];
        try {
          stopped = stopStarted(process.pid, readProcesses());
        } catch (error) {
          warnOnce(`\njskit test: could not stop the processes ${file} started (${error.code ?? error.message}).\n`);
        }
        warnOnce(startedLine(file, stopped));
      }
      exit.call(process, 1);
    };
    const lingered = () => {
      if (!claimStop(directory, key)) return;
      stopping = true;
      const value = { file, ms: Math.round(clock() - ended), resources: heldOpen(), afterHooks: !hooksEnded };
      record(LINGERED_PREFIX, value);
      warnOnce(lingeredLine(value));
      exitStopped();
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
      warnOnce(stoppedLine(stopped));
      exitStopped();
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
    // As it begins to exit, after any exit listeners preloaded before this one (--databases' release of its test
    // database, a NODE_OPTIONS preload) and before the file's own, it marks its record exiting, so the stop from outside
    // still ends it if its exit never ends, its linger bound later: the file's exit listeners and Node's own work as it
    // exits, which that stop never cuts short when it writes coverage or a profile (exitWork). Then, unless a stop claimed
    // it first, it records how long after its last test and after hooks its process ended, for the run's report.
    process.once("exit", () => {
      report(clock());
      if (ended !== null && !stopping && claimStop(directory, key)) record(EXITED_PREFIX, { file, ms: Math.round(clock() - ended) });
    });
  }
}

export {
  EXIT_TOOK_PREFIX,
  EXITED_PREFIX,
  GRACE_MIN_MS,
  GRACE_MS,
  LINGERED_PREFIX,
  STOPPED_PREFIX,
  STOPS_VARIABLE,
  claimStop,
  describeHold,
  parsePs,
  processOf,
  stopKey,
  watchFileStops
};
