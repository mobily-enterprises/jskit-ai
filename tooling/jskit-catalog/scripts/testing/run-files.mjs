// The runner process of one `jskit test` run (command.mjs), in place of node --test's own: node:test's run() over the
// run's files in the order it is given them, the longest first, where node --test sorts the files it is given by name.
// Its one argument is a settings file: the files, the run() options command.mjs read from the run's node --test options,
// and the reporters, each paired with its destination as node pairs them. It fails as node --test fails, when a file or
// the run reports a failure. The run's other node options are this process's own, so node passes them on to each test
// file's process as node --test does. A signal ends the run: its files' processes are stopped and the reporters finish.
import { createWriteStream, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { run } from "node:test";
import * as builtInReporters from "node:test/reporters";
import { pathToFileURL } from "node:url";

const BUILT_IN_REPORTERS = new Set(["dot", "junit", "lcov", "spec", "tap"]);
const STREAM_DESTINATIONS = { stdout: process.stdout, stderr: process.stderr };
const URL_SPECIFIER = /^[a-z][a-z\d+.-]*:/iu;

/** A reporter module as node --test resolves its name: a path, or a package, from the working directory. */
function reporterSpecifier(name) {
  if (path.isAbsolute(name) || name.startsWith(".")) return pathToFileURL(path.resolve(name)).href;
  if (URL_SPECIFIER.test(name)) return name;
  try {
    return pathToFileURL(createRequire(path.join(process.cwd(), "package.json")).resolve(name)).href;
  } catch {
    // A package that only ESM imports resolve: from here, which is under the application's node_modules.
    return name;
  }
}

/** The reporter `--test-reporter` names, as node --test makes it: a class is constructed, a generator used as it is. */
async function loadReporter(name) {
  let reporter = BUILT_IN_REPORTERS.has(name) ? builtInReporters[name] : await import(reporterSpecifier(name));
  if (reporter?.default) reporter = reporter.default;
  if (reporter?.prototype && Object.getOwnPropertyDescriptor(reporter.prototype, "constructor")) reporter = new reporter();
  if (!reporter) throw new Error(`jskit test: --test-reporter ${name} names no test reporter.`);
  return reporter;
}

const { files, reporters, ...options } = JSON.parse(readFileSync(process.argv[2], "utf8"));
// Every reporter is ready before the run starts, so each sees all of its events.
const outputs = await Promise.all(reporters.map(async ({ name, destination }) => ({
  reporter: await loadReporter(name),
  destination: STREAM_DESTINATIONS[destination] ?? createWriteStream(destination, { flush: true })
})));
const abort = new AbortController();
const interrupt = () => {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
  abort.abort();
};
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
const events = run({ ...options, files, signal: abort.signal });
events.on("test:summary", (summary) => {
  if (!summary.success) process.exitCode = 1;
});
for (const { reporter, destination } of outputs) events.compose(reporter).pipe(destination);
