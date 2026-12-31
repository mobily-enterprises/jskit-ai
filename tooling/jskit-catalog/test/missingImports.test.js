import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { usage } from "../scripts/jskit.mjs";
import { checkMissingImports, formatMissingImportsReport } from "../scripts/missing-imports.mjs";
import { updateProject } from "../scripts/project-packages.mjs";

const execFileAsync = promisify(execFile);
const CLI_PATH = fileURLToPath(new URL("../scripts/jskit.mjs", import.meta.url));

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

async function writeFiles(root, files) {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), typeof content === "string" ? content : json(content));
  }
}

async function withProject(files, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-missing-imports-"));
  try {
    await writeFiles(root, files);
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const findingLines = (result) => result.findings.map(({ file, line, rule }) => `${file}:${line} ${rule}`);
const exists = (file) => access(file).then(() => true, () => false);

// An installed JSKIT package whose release exports x from ./server/x but not gone, with modules reached through
// re-exports, one re-exporting a CommonJS file, and two with top-level side effects.
const FIXTURE_PACKAGE = Object.freeze({
  "node_modules/@jskit-ai/fixture/package.json": {
    name: "@jskit-ai/fixture",
    version: "0.3.0",
    type: "module",
    exports: {
      "./server/x": "./src/x.js",
      "./server/star": { node: "./src/star.js", default: "./src/browser.js" },
      "./server/cjs-star": "./src/cjsStar.js",
      "./server/effects": "./src/effects.js",
      "./server/throws": "./src/throws.js",
      "./package.json": "./package.json"
    }
  },
  "node_modules/@jskit-ai/fixture/src/x.js": "export const x = 1;\nexport function other() {}\n",
  "node_modules/@jskit-ai/fixture/src/browser.js": "export const browserOnly = 1;\n",
  "node_modules/@jskit-ai/fixture/src/star.js": [
    "export * from \"./inner.js\";",
    "export { a as b } from \"./renamed.js\";",
    "export * from \"@jskit-ai/fixture-base/shared\";",
    ""
  ].join("\n"),
  "node_modules/@jskit-ai/fixture/src/inner.js": "export const deep = 1;\nexport * from \"./deeper.js\";\n",
  "node_modules/@jskit-ai/fixture/src/deeper.js": "export class Deeper {}\nexport * from \"./inner.js\";\n",
  "node_modules/@jskit-ai/fixture/src/renamed.js": "export const a = 1;\n",
  "node_modules/@jskit-ai/fixture/src/cjsStar.js": "export * from \"./legacy.cjs\";\nexport const own = 1;\n",
  "node_modules/@jskit-ai/fixture/src/legacy.cjs": "module.exports = { maybe: 1 };\n",
  "node_modules/@jskit-ai/fixture/src/effects.js": [
    "import { writeFileSync } from \"node:fs\";",
    "writeFileSync(new URL(\"../evaluated.txt\", import.meta.url), \"evaluated\");",
    "export const present = 1;",
    ""
  ].join("\n"),
  "node_modules/@jskit-ai/fixture/src/throws.js": "throw new Error(\"evaluated\");\nexport const alive = 1;\n",
  "node_modules/@jskit-ai/fixture-base/package.json": {
    name: "@jskit-ai/fixture-base",
    version: "0.3.0",
    type: "module",
    exports: { "./shared": "./shared.js" }
  },
  "node_modules/@jskit-ai/fixture-base/shared.js": "export const fromBase = 1;\n"
});

const APP = Object.freeze({
  "package.json": { name: "imports", scripts: { test: "jskit test" } },
  "package-lock.json": { name: "imports", lockfileVersion: 3, packages: { "": { name: "imports" } } }
});

const GONE_MESSAGE = "gone is not exported by @jskit-ai/fixture/server/x in the installed @jskit-ai/fixture 0.3.0, so the " +
  "app fails at load (\"does not provide an export named 'gone'\"). node_modules/@jskit-ai/fixture/CHANGELOG.md names " +
  "what replaced it: import that instead, or stay on the earlier release line, which exports it.";

test("a name the installed release no longer exports is reported with its file and line, in JavaScript, TypeScript and Vue", async () => {
  await withProject({
    ...APP,
    ...FIXTURE_PACKAGE,
    "src/server/app.js": "import { x } from \"@jskit-ai/fixture/server/x\";\nimport { gone } from \"@jskit-ai/fixture/server/x\";\n",
    "src/server/reexport.mjs": "export { x as y,\n  gone2 } from \"@jskit-ai/fixture/server/x\";\n",
    // Types are erased: neither import type nor an inline type specifier reaches Node.
    "src/client/thing.ts": "import type { Gone } from \"@jskit-ai/fixture/server/x\";\nimport { type AlsoGone, x } from \"@jskit-ai/fixture/server/x\";\nexport const value: number = x;\n",
    "src/components/Box.vue": "<template>\n  <div />\n</template>\n<script setup>\nimport { vanished } from \"@jskit-ai/fixture/server/x\";\n</script>\n",
    // Tests and dependencies are not the app's source.
    "test/app.test.js": "import { gone } from \"@jskit-ai/fixture/server/x\";\n",
    "node_modules/other/index.js": "import { gone } from \"@jskit-ai/fixture/server/x\";\n"
  }, async (root) => {
    const result = await checkMissingImports({ projectRoot: root });
    assert.equal(result.ok, false);
    assert.deepEqual(findingLines(result), [
      "src/components/Box.vue:5 imports/missing-export",
      "src/server/app.js:2 imports/missing-export",
      "src/server/reexport.mjs:2 imports/missing-export"
    ]);
    assert.equal(result.findings[1].message, GONE_MESSAGE);
    // One module read, however many files import from it.
    assert.equal(result.modules, 1);
    assert.match(formatMissingImportsReport(result), /^src\/server\/app\.js:2 {2}imports\/missing-export {2}gone is not exported/mu);

    const failure = await execFileAsync(process.execPath, [CLI_PATH, "check", "--root", root]).then(() => null, (error) => error);
    assert.equal(failure?.code, 1);
    assert.ok(failure.stderr.includes(`src/server/app.js:2  imports/missing-export  ${GONE_MESSAGE}`), failure.stderr);
  });
});

test("a subpath the installed package's exports map no longer has is reported", async () => {
  await withProject({
    ...APP,
    ...FIXTURE_PACKAGE,
    "src/server/app.js": "import { x } from \"@jskit-ai/fixture/server/x\";\nimport { removed } from \"@jskit-ai/fixture/server/removed\";\n"
  }, async (root) => {
    const result = await checkMissingImports({ projectRoot: root });
    assert.deepEqual(findingLines(result), ["src/server/app.js:2 imports/missing-subpath"]);
    assert.equal(result.findings[0].message,
      "@jskit-ai/fixture/server/removed is not exported by the installed @jskit-ai/fixture 0.3.0 (its package.json " +
      "\"exports\" has no \"./server/removed\"), so the app fails at load (ERR_PACKAGE_PATH_NOT_EXPORTED). " +
      "node_modules/@jskit-ai/fixture/CHANGELOG.md names what replaced it: import that instead, or stay on the earlier " +
      "release line, which exports it.");
  });
});

test("a Vite query or fragment import (?raw, ?url, ?inline, #...) resolves the subpath without it, and one not exported is still reported", async () => {
  await withProject({
    ...APP,
    ...FIXTURE_PACKAGE,
    "node_modules/@jskit-ai/fixture-docs/package.json": {
      name: "@jskit-ai/fixture-docs",
      version: "0.3.0",
      type: "module",
      exports: { "./docs/*": "./docs/*", "./styles/theme.css": "./styles/theme.css" }
    },
    "node_modules/@jskit-ai/fixture-docs/docs/contract.md": "# Contract\n",
    "node_modules/@jskit-ai/fixture-docs/styles/theme.css": ":root {}\n",
    "node_modules/@jskit-ai/fixture-docs/hidden/notes.md": "# Not exported\n",
    "src/client/docs.js": [
      "import contract from \"@jskit-ai/fixture-docs/docs/contract.md?raw\";",
      "import contractUrl from \"@jskit-ai/fixture-docs/docs/contract.md?url\";",
      "import theme from \"@jskit-ai/fixture-docs/styles/theme.css?inline\";",
      "import \"@jskit-ai/fixture-docs/styles/theme.css#dark\";",
      "import notes from \"@jskit-ai/fixture-docs/hidden/notes.md?raw\";",
      "import absent from \"@jskit-ai/fixture-docs/docs/absent.md?raw\";",
      "export { contract, contractUrl, theme, notes, absent };",
      ""
    ].join("\n")
  }, async (root) => {
    const result = await checkMissingImports({ projectRoot: root });
    assert.deepEqual(findingLines(result), ["src/client/docs.js:5 imports/missing-subpath", "src/client/docs.js:6 imports/missing-subpath"]);
    assert.equal(result.findings[0].message,
      "@jskit-ai/fixture-docs/hidden/notes.md?raw is not exported by the installed @jskit-ai/fixture-docs 0.3.0 (its " +
      "package.json \"exports\" has no \"./hidden/notes.md\"), so the app fails at load (ERR_PACKAGE_PATH_NOT_EXPORTED). " +
      "node_modules/@jskit-ai/fixture-docs/CHANGELOG.md names what replaced it: import that instead, or stay on the " +
      "earlier release line, which exports it.");
    assert.equal(result.findings[1].message,
      "@jskit-ai/fixture-docs/docs/absent.md?raw resolves to ./docs/absent.md, which the installed @jskit-ai/fixture-docs " +
      "0.3.0 does not have, so the app fails at load (ERR_MODULE_NOT_FOUND). Reinstall it with npm ci.");
  });
});

test("names reached through export * and export { a as b } re-exports are found; an export * from CommonJS is never reported", async () => {
  await withProject({
    ...APP,
    ...FIXTURE_PACKAGE,
    "src/server/app.js": [
      "import { deep, Deeper, b, fromBase } from \"@jskit-ai/fixture/server/star\";",
      "import { maybe, own, notThere } from \"@jskit-ai/fixture/server/cjs-star\";",
      "import { a } from \"@jskit-ai/fixture/server/star\";",
      ""
    ].join("\n")
  }, async (root) => {
    const result = await checkMissingImports({ projectRoot: root });
    // a is renamed to b on the way out, so only a is missing; behind the CommonJS file nothing is known.
    assert.deepEqual(findingLines(result), ["src/server/app.js:3 imports/missing-export"]);
    assert.match(result.findings[0].message, /^a is not exported by @jskit-ai\/fixture\/server\/star /u);
    assert.equal(result.unknown, 2);
  });
});

test("a module is read, never evaluated: its top-level side effects do not happen", async () => {
  await withProject({
    ...APP,
    ...FIXTURE_PACKAGE,
    "src/server/app.js": [
      "import { present, gone } from \"@jskit-ai/fixture/server/effects\";",
      "import { alive, missing } from \"@jskit-ai/fixture/server/throws\";",
      ""
    ].join("\n")
  }, async (root) => {
    const result = await checkMissingImports({ projectRoot: root });
    assert.deepEqual(result.findings.map(({ line, message }) => `${line} ${message.split(" ")[0]}`), ["1 gone", "2 missing"]);
    assert.equal(await exists(path.join(root, "node_modules/@jskit-ai/fixture/evaluated.txt")), false);
  });
});

test("jskit update refuses an install whose packages no longer export what the app imports, and restores the project", async () => {
  const catalog = {
    schemaVersion: 3,
    release: {
      packages: { "@jskit-ai/assistant-runtime": "0.1.7", "@jskit-ai/jskit-catalog": "0.1.9" },
      singletonPackages: []
    }
  };
  const installed = (version, source) => ({
    "node_modules/@jskit-ai/assistant-runtime/package.json": {
      name: "@jskit-ai/assistant-runtime",
      version,
      type: "module",
      exports: { "./server/x": "./src/x.js" }
    },
    "node_modules/@jskit-ai/assistant-runtime/src/x.js": source
  });
  const manifest = json({ name: "example-app", private: true, dependencies: { "@jskit-ai/assistant-runtime": "0.1.3" } });
  const lock = json({
    name: "example-app",
    lockfileVersion: 3,
    packages: {
      "": { name: "example-app", dependencies: { "@jskit-ai/assistant-runtime": "0.1.3" } },
      "node_modules/@jskit-ai/assistant-runtime": { version: "0.1.3" }
    }
  });
  await withProject({
    "package.json": manifest,
    "package-lock.json": lock,
    ...installed("0.1.3", "export const x = 1;\nexport const gone = 1;\n"),
    "src/server/app.js": "import { x, gone } from \"@jskit-ai/assistant-runtime/server/x\";\n"
  }, async (root) => {
    let rolledBack = false;
    let committed = false;
    const failure = await updateProject({
      projectRoot: root,
      catalog,
      async installProject() {
        await writeFiles(root, {
          ...installed("0.1.7", "export const x = 1;\n"),
          "package-lock.json": {
            name: "example-app",
            lockfileVersion: 3,
            packages: {
              "": { name: "example-app" },
              "node_modules/@jskit-ai/assistant-runtime": { version: "0.1.7" },
              "node_modules/@jskit-ai/jskit-catalog": { version: "0.1.9" }
            }
          }
        });
        return { async commit() { committed = true; }, async rollback() { rolledBack = true; } };
      }
    }).then(() => null, (error) => error);

    assert.ok(failure, "the update refuses");
    assert.match(failure.message, /no longer export what the application imports/u);
    assert.ok(failure.message.includes("- src/server/app.js:1  imports/missing-export  gone is not exported by " +
      "@jskit-ai/assistant-runtime/server/x in the installed @jskit-ai/assistant-runtime 0.1.7"), failure.message);
    assert.equal(rolledBack, true);
    assert.equal(committed, false);
    assert.equal(await readFile(path.join(root, "package.json"), "utf8"), manifest);
    assert.equal(await readFile(path.join(root, "package-lock.json"), "utf8"), lock);
  });
});

test("jskit --help names the import rules that fail plain jskit check", () => {
  const text = usage().replace(/\s+/gu, " ");
  for (const rule of ["imports/missing-export", "imports/missing-subpath"]) assert.ok(text.includes(`(${rule})`), rule);
});
