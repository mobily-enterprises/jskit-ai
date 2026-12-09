import process from "node:process";
import { ACTIVE, REPORTER } from "./browser-test-times.mjs";

/**
 * browserTestConfig()'s globalTeardown, on the runner process, where the reporters run: says so, loudly, when JSKIT's
 * browser test time reporter did not run, as when the command line's --reporter or a config's own reporter replaced
 * browserTestConfig()'s, so no test was held to its time budget and the run recorded no time.
 */
export default function checkTimeReporter() {
  if (globalThis[ACTIVE]) return;
  process.stderr.write(`\n[test-time] WARNING: JSKIT's browser test time reporter did not run (a --reporter on the command ` +
    "line, or the config's own reporter, replaced browserTestConfig()'s), so no test was held to its time budget and no " +
    `time was recorded. Keep it: --reporter=list,${REPORTER}, or [["list"], ["${REPORTER}"]] in the config.\n\n`);
}
