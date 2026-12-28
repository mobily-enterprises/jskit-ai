// The reporters node --test's `--test-reporter` names, loaded as node --test loads them, for a run of `jskit test`
// (run-files.mjs) and a pool of runs (command.mjs's runTestPool).
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import * as builtInReporters from "node:test/reporters";
import { pathToFileURL } from "node:url";

const BUILT_IN_REPORTERS = new Set(["dot", "junit", "lcov", "spec", "tap"]);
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

export { loadReporter };
