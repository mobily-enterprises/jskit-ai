import process from "node:process";

// What this process's environment passes on to a process a test starts. Never the whole of it: the shell that started
// the run may hold a developer's real keys, provider routing or database settings, which would change what the child
// does or reaches. It keeps what a process needs to run on this machine and what `jskit test` gave this file: the
// network guard's NODE_OPTIONS preload and its command, JSKIT_TEST_NETWORK_GUARD, so the child is guarded too, and the
// compile cache.
const PASSED_ON = Object.freeze([
  "PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "TZ",
  "NODE_OPTIONS", "JSKIT_TEST_NETWORK_GUARD", "NODE_COMPILE_CACHE"
]);

/**
 * A test-only environment for a process a test starts: what PASSED_ON names, with `variables` over it.
 * @param {Record<string, string>} [variables]
 * @returns {Record<string, string>}
 */
function testEnvironment(variables = {}) {
  const env = {};
  for (const name of PASSED_ON) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return { ...env, ...variables };
}

export { testEnvironment };
