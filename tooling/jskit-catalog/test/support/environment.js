import process from "node:process";

// What this process's environment passes on to the processes a test starts. Never the whole of it: the shell that
// started the run may hold a developer's real keys or database settings, and a process that is not Node (git, npm, a
// shell tool) is not held back by the network guard. It keeps what a process needs to run on this machine (PATH, HOME,
// the temporary folder, the locale), the machine's test budget, Playwright's browsers, and what `jskit test` gave this
// file: the network guard's NODE_OPTIONS and its command, the compile cache, and the folders of its own for uploads and
// sign-in's files.
const PASSED_ON = Object.freeze([
  "PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "TZ", "SystemRoot", "ComSpec", "PATHEXT",
  "V64_TEST_CONCURRENCY", "PLAYWRIGHT_BROWSERS_PATH", "XDG_CACHE_HOME",
  "NODE_OPTIONS", "JSKIT_TEST_NETWORK_GUARD", "NODE_COMPILE_CACHE",
  "JSKIT_STORAGE_FS_BASE_PATH", "AUTH_LOCAL_STORE_DIR", "AUTH_OIDC_STORE_DIR"
]);

/**
 * A test-only environment for a process a test starts: what PASSED_ON names, with `variables` over it, a variable
 * given as undefined left out.
 * @param {Record<string, string | undefined>} [variables]
 * @returns {Record<string, string>}
 */
function testEnvironment(variables = {}) {
  const env = {};
  for (const name of PASSED_ON) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  for (const [name, value] of Object.entries(variables)) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  return env;
}

export { testEnvironment };
