import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// users-core creates the users table. Package migration directories run in path order unless a package declares
// `jskit.migrations.after`, so a package migration that creates a key to users in the same statement as its table
// (MySQL and PostgreSQL refuse a key to a table that doesn't exist yet) runs after users-core: it names users-core in
// its `after`, keeps the key in its constraints/ folder, which runs after every package's and the app's migrations,
// or is a package whose name sorts after users-core's, as workspaces-core does.

const PACKAGES = fileURLToPath(new URL("../../../packages/", import.meta.url));
const USERS_KEY = /\.inTable\(\s*["']users["']\s*\)/u;

test("each package migration with a key to users runs after users-core creates it", () => {
  const late = [];
  for (const packageName of readdirSync(PACKAGES)) {
    if (packageName.localeCompare("users-core") >= 0) continue;
    const directory = path.join(PACKAGES, packageName, "migrations");
    let names;
    try {
      names = readdirSync(directory).filter((name) => name.endsWith(".cjs"));
    } catch {
      continue;
    }
    const manifest = JSON.parse(readFileSync(path.join(PACKAGES, packageName, "package.json"), "utf8"));
    const after = manifest.jskit?.migrations?.after || [];
    if (after.includes("@jskit-ai/users-core")) continue;
    for (const name of names) {
      if (USERS_KEY.test(readFileSync(path.join(directory, name), "utf8"))) late.push(`${packageName}/migrations/${name}`);
    }
  }
  assert.deepEqual(late, [], "add \"after\": [\"@jskit-ai/users-core\"] to the package's jskit.migrations, or move the key to migrations/constraints/");
});
