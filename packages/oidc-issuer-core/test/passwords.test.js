import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  hashPassword as localHashPassword,
  verifyPassword as localVerifyPassword
} from "@jskit-ai/auth-provider-local-core/server/lib/index";
import { hashPassword, verifyPassword } from "../src/server/crypto.js";

test("hub and JSKIT local accounts accept each other's scrypt v1 passwords", async () => {
  const fromLocal = await localHashPassword("shared passphrase");
  assert.equal(await verifyPassword("shared passphrase", fromLocal), true);
  assert.equal(await verifyPassword("other passphrase", fromLocal), false);
  const fromHub = await hashPassword("shared passphrase");
  assert.deepEqual(Object.keys(fromHub).sort(), Object.keys(fromLocal).sort());
  assert.equal(fromHub.algorithm, fromLocal.algorithm);
  assert.equal(fromHub.version, fromLocal.version);
  assert.equal(await localVerifyPassword("shared passphrase", fromHub), true);
});

// npm publishes the paths package.json's `files` names, less what an .npmignore inside them leaves out; the release
// check packs the package for real, so this reads the same rule without spawning npm.
test("the published package carries the common-password list the hub reads", () => {
  const packageRoot = fileURLToPath(new URL("..", import.meta.url));
  const { files } = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
  const published = (file) => files.some((entry) => file === entry || file.startsWith(`${entry.replace(/\/+$/u, "")}/`));
  for (const file of ["data/common-passwords.txt", "migrations/oidc_issuer_initial.cjs"]) {
    assert.equal(published(file), true, `${file} is under one of files: ${files.join(", ")}`);
    assert.equal(existsSync(path.join(packageRoot, file)), true, `${file} exists`);
    assert.equal(existsSync(path.join(packageRoot, path.dirname(file), ".npmignore")), false, `no .npmignore beside ${file}`);
  }
  assert.equal(existsSync(path.join(packageRoot, ".npmignore")), false, "no .npmignore at the package root");
});
