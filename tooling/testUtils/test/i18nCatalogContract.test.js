import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { evaluateI18nCatalogContract } from "../../test-support/i18nCatalogContract.mjs";
import { makeTestDirectory } from "../../test-support/testDirectory.mjs";

async function writeFiles(root, files) {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), typeof content === "string" ? content : JSON.stringify(content));
  }
}

test("the i18n catalog contract names each refusal of a package's catalog against its source", async (t) => {
  const repoRoot = await makeTestDirectory("jskit-i18n-contract-");
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeFiles(repoRoot, {
    "packages/demo/locales/en.json": {
      jskit: {
        demo: {
          greeting: "Hello {name}.",
          broken: "Hello {name",
          linked: "See @:jskit.demo.greeting",
          // vue-i18n reads the escape in the literal as "A"; JSKIT's formatter keeps it as written.
          escaped: "Grade {'\\u0041'}",
          unused: "Nobody says this.",
          shared: "Also elsewhere.",
          denied: "You can't do that."
        },
        errors: {
          demo_gone: "That is gone."
        }
      },
      demo: {
        stray: "Stray."
      }
    },
    "packages/other/locales/en.json": { jskit: { demo: { shared: "Also elsewhere." } } },
    "packages/demo/src/messages.js": [
      'export const keys = ["jskit.demo.greeting", "jskit.demo.broken", "jskit.demo.linked", "jskit.demo.escaped",',
      '  "jskit.demo.shared", "jskit.demo.absent", "jskit.demo.injectionKey"];',
      'export const denied = { code: "demo.denied", message: "Nope, not you." };',
      'export const vanished = { code: "demo.vanished" };',
      'export const notAllowed = () => new AppError(403, "That is not allowed.", { code: "not_allowed" });',
      'export const gone = () => new AppError(410, "Something else happened.", { code: "demo_gone" });',
      'export const provider = () => new AppError(502, "The provider said no.", { code: "provider_failed" });',
      ""
    ].join("\n"),
    // Tests, and the package's own test files beside its source, are not its source.
    "packages/demo/test/messages.js": 'export const key = "jskit.demo.onlyInTests";\n',
    "packages/demo/src/messages.test.js": 'export const key = "jskit.demo.onlyInATest";\n'
  });

  const { keys, problems } = evaluateI18nCatalogContract({
    repoRoot,
    packageDir: path.join(repoRoot, "packages", "demo"),
    nonMessageLiterals: ["jskit.demo.injectionKey"],
    variableCodes: ["provider_failed"]
  });

  assert.equal(keys["jskit.demo.greeting"], "Hello {name}.");
  assert.deepEqual(problems, [
    "jskit.demo.broken: Unterminated closing brace",
    "jskit.demo.linked uses a linked message; JSKIT catalogs do not",
    'jskit.demo.escaped renders differently through vue-i18n: "Grade A"',
    "demo.stray is outside the jskit namespace",
    "jskit.demo.absent is used but missing from locales/en.json",
    "code demo.vanished is thrown but jskit.demo.vanished is missing from locales/en.json",
    "jskit.demo.unused is not used by the package",
    "demo.stray is not used by the package",
    "jskit.demo.shared is also defined by packages/other",
    'code demo.denied is sent with "Nope, not you.", not its catalog English "You can\'t do that."',
    'code not_allowed is sent with the fixed English "That is not allowed." but jskit.errors.not_allowed is missing; ' +
      "catalog it, give the site a messageCode, or list the code in variableCodes",
    'code demo_gone is sent with "Something else happened.", not jskit.errors.demo_gone\'s English; give the site a messageCode'
  ]);
});
