// Under test, the files a JSKIT app keeps in its own folder by default go to a folder of the run's instead, one for
// each worker, under the system's temporary folder: uploads and the rest of runtime.storage (JSKIT_STORAGE_FS_BASE_PATH,
// data/storage by default) and local and OIDC sign-in's files (AUTH_LOCAL_STORE_DIR and AUTH_OIDC_STORE_DIR, both
// .jskit/auth by default). The browser test servers give each worker's server one, which that worker's process also
// gets (browser-test-servers.mjs), and `jskit test` each test file's process, in the run's own folder (file-stop.mjs);
// a process started with that environment shares it. So a test run never writes into the developer's tree, never
// shares those files with another worker, another run or the development server, and never passes on what an earlier
// run left there. The run removes its folder when it ends, however it ends. A run that was killed leaves its folder,
// whose name is its own, so no other run reads it; a later run removes it once nothing has touched it for a day (a
// browser run touches its own while it runs, as a host's `jskit browser-test-server` may serve for days). Nothing else
// sets these variables: development, staging and production keep their configured folders.
// nix-app.mjs keeps its own list of these variables (FILE_FOLDERS), since it imports only Node's own modules.
import { mkdtempSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

// A browser run's folder, and a `jskit test` run's, which also holds its time records (command.mjs).
const BROWSER_RUN_PREFIX = "jskit-browser-test-files-";
const TEST_RUN_PREFIX = "jskit-test-times-";
const RUN_PREFIXES = Object.freeze([BROWSER_RUN_PREFIX, TEST_RUN_PREFIX]);
// Untouched this long, a run's folder is one a killed run left.
const LEFT_AFTER_MS = 24 * 60 * 60_000;
// How often a browser run touches its folder while it runs: well within LEFT_AFTER_MS.
const TOUCH_EVERY_MS = 60 * 60_000;

/**
 * The settings that keep a worker's app files in `folder`: its uploads in `storage`, local and OIDC sign-in's files in
 * `auth`, which they share by default, each under a name of its own.
 * @param {string} folder
 * @returns {{ JSKIT_STORAGE_FS_BASE_PATH: string, AUTH_LOCAL_STORE_DIR: string, AUTH_OIDC_STORE_DIR: string }}
 */
function appFileFolders(folder) {
  const auth = path.join(folder, "auth");
  return { JSKIT_STORAGE_FS_BASE_PATH: path.join(folder, "storage"), AUTH_LOCAL_STORE_DIR: auth, AUTH_OIDC_STORE_DIR: auth };
}

/**
 * Removes the run folders under the system's temporary folder that nothing has touched for a day: those killed runs
 * left. One that cannot be removed, such as another user's, stays.
 */
function removeLeftRunFolders() {
  const temporary = os.tmpdir();
  const now = Date.now();
  let names = [];
  try {
    names = readdirSync(temporary);
  } catch {
    return;
  }
  for (const name of names.filter((entry) => RUN_PREFIXES.some((prefix) => entry.startsWith(prefix)))) {
    const folder = path.join(temporary, name);
    try {
      if (now - statSync(folder).mtimeMs >= LEFT_AFTER_MS) rmSync(folder, { recursive: true, force: true });
    } catch {
      // Removed meanwhile, or not this user's to remove.
    }
  }
}

/**
 * A browser run's own folder for its workers' app files, made after removing those killed runs left, and touched
 * while this process runs. The run removes it when it stops.
 * @returns {string}
 */
function makeBrowserRunFolder() {
  removeLeftRunFolders();
  const folder = mkdtempSync(path.join(os.tmpdir(), BROWSER_RUN_PREFIX));
  setInterval(() => {
    try {
      const now = new Date();
      utimesSync(folder, now, now);
    } catch {
      // Removed as the run stops.
    }
  }, TOUCH_EVERY_MS).unref();
  return folder;
}

/**
 * Gives this test file's process, and the processes it starts with its environment, a folder of its own for its app
 * files in `runFolder`, the run's own folder, whatever the environment it was given named.
 * @param {string} runFolder
 */
function useFileAppFolders(runFolder) {
  Object.assign(process.env, appFileFolders(mkdtempSync(path.join(runFolder, "app-files-"))));
}

export { TEST_RUN_PREFIX, appFileFolders, makeBrowserRunFolder, removeLeftRunFolders, useFileAppFolders };
