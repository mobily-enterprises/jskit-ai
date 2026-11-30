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
import { fstatSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { isatty } from "node:tty";
import { pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";

const STOPS_VARIABLE = "JSKIT_TEST_FILE_STOPS";
const STOPPED_PREFIX = "stopped-";
const LINGERED_PREFIX = "lingered-";
const EXITED_PREFIX = "exited-";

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
 * What held a process open past its last test, or that nothing did: then it was still working when its stop got a turn.
 * @param {string[]} resources
 */
function describeHold(resources) {
  return resources.length > 0
    ? `held open by: ${resources.join(", ")}`
    : "busy, not held open: process.getActiveResourcesInfo() lists nothing";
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
    const record = (prefix, value) =>
      writeFileSync(path.join(path.dirname(stopsFile), `${prefix}${process.pid}.json`), JSON.stringify(value));
    const started = performance.now();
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
    const lingered = () => {
      stopping = true;
      const value = {
        file: hang.file, ms: Math.round(performance.now() - ended), resources: heldOpen(), afterHooks: !hooksEnded
      };
      record(LINGERED_PREFIX, value);
      writeFileSync(2, `\njskit test: stopped ${value.file} ${(value.ms / 1000).toFixed(1)} s after its last test` +
        `${value.afterHooks ? ", its after hooks still running" : " and after hooks"}, ${describeHold(value.resources)}.\n`);
      exit.call(process, 1);
    };
    const settle = () => {
      if (!loaded || late > 0) return;
      stopTimer(lingering);
      ended = performance.now();
      // Unreferenced, as the stop below: a file that ends exits as it would have. One still busy past the bound with
      // nothing open either ends before this runs, and the run's report fails it from its exit record below, or
      // takes another turn and meets this late, with nothing to name.
      lingering = startTimer(lingered, lingerMs).unref();
    };
    startTimer(() => {
      // A file whose tests have all ended is lingering, however soon its stop came.
      if (ended !== null && late === 0) return lingered();
      stopping = true;
      const stopped = { ...hang, ms: Math.round(performance.now() - started) };
      record(STOPPED_PREFIX, stopped);
      writeFileSync(2, `\njskit test: stopped ${stopped.file} after ${(stopped.ms / 1000).toFixed(1)} s, ${stopped.reason}.\n`);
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
    });
    nodeTest.afterEach(() => {
      if (!testsEnded) return;
      late = Math.max(0, late - 1);
      settle();
    });
    // How long after its last test and after hooks the file's process ended, for the run's report.
    process.once("exit", () => {
      if (ended !== null && !stopping) record(EXITED_PREFIX, { file: hang.file, ms: Math.round(performance.now() - ended) });
    });
  }
}

export { EXITED_PREFIX, LINGERED_PREFIX, STOPPED_PREFIX, STOPS_VARIABLE, describeHold };
