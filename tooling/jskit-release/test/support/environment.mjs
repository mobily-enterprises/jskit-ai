import process from "node:process";

// What this process's environment passes on to the release CLI, npm and Git the tests start. Never the whole of it: the
// shell that started the run may hold a maintainer's NODE_AUTH_TOKEN, GH_TOKEN, npm_config_registry or
// npm_config_userconfig, which would reach the release tool and the real npm it hands off to, and a calling hook's
// GIT_DIR, GIT_INDEX_FILE or GIT_WORK_TREE, which would steer Git away from the temporary repositories. It keeps what a
// process needs to run on this machine (PATH, the temporary folder, the locale) and what `jskit test` gave this file
// (the network guard's NODE_OPTIONS and its command, the compile cache). HOME is the caller's to give, a temporary
// folder, so neither a developer's ~/.gitconfig nor their ~/.npmrc is read; Git's system configuration is not read
// either.
const PASSED_ON = Object.freeze([
  "PATH", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "TZ",
  "NODE_OPTIONS", "JSKIT_TEST_NETWORK_GUARD", "NODE_COMPILE_CACHE"
]);

/**
 * A test-only environment: what PASSED_ON names, Git's system configuration off, HOME set to `home`, and `variables`
 * over it.
 * @param {string} home A temporary folder of the test's own.
 * @param {Record<string, string>} [variables]
 * @returns {Record<string, string>}
 */
function testEnvironment(home, variables = {}) {
  const env = {};
  for (const name of PASSED_ON) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return { ...env, HOME: home, GIT_CONFIG_NOSYSTEM: "1", ...variables };
}

export { testEnvironment };
