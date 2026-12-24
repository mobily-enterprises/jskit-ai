import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import * as client from "../client/index.js";
import * as clientI18n from "../client/i18n.js";

const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(fs.readFileSync(path.join(KERNEL_ROOT, "package.json"), "utf8"));

// The names a declaration file exports: its own `export function|const|type|...` and those of every
// `export * from "./x"` it re-exports.
function declaredNames(declarationPath) {
  const source = fs.readFileSync(declarationPath, "utf8");
  const names = new Set();
  for (const match of source.matchAll(/^export\s+(?:declare\s+)?(?:function|const|let|class|type|interface)\s+([A-Za-z_$][\w$]*)/gmu)) {
    names.add(match[1]);
  }
  for (const match of source.matchAll(/^export\s+\*\s+from\s+["'](\.[^"']+)["']/gmu)) {
    const target = path.resolve(path.dirname(declarationPath), match[1].replace(/(\.d\.ts|\.js)?$/u, ".d.ts"));
    for (const name of declaredNames(target)) {
      names.add(name);
    }
  }
  return names;
}

// A TypeScript or checkJs consumer of a subpath sees only what its "types" declare.
for (const [subpath, runtime] of [["./client", client], ["./client/i18n", clientI18n]]) {
  test(`@jskit-ai/kernel${subpath.slice(1)} declares a type for every runtime export`, () => {
    const types = packageJson.exports[subpath]?.types;
    assert.ok(types, `package.json exports["${subpath}"] names no types`);
    const declared = declaredNames(path.join(KERNEL_ROOT, types));
    const missing = Object.keys(runtime).filter((name) => !declared.has(name));
    assert.deepEqual(missing, [], `${types} does not declare ${missing.join(", ")}`);
  });
}
