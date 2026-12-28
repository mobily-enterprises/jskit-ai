import assert from "node:assert/strict";
import test from "node:test";
import { ESLint } from "eslint";
import { baseConfig } from "../base.js";
import { jskitPlugin } from "../plugin/index.js";
import { sizeLimitsConfig, typedFeaturesConfig } from "../typedFeatures.js";

const PROBE = "export function createReader({ store } = {}) {\n  return () => store.read?.();\n}\n";

async function typedFeatureFindings(config, filePath) {
  const eslint = new ESLint({ overrideConfigFile: true, overrideConfig: config });
  const [result] = await eslint.lintText(PROBE, { filePath });
  return result.messages
    .filter((message) => message.ruleId?.startsWith("jskit/"))
    .map((message) => `${message.severity === 2 ? "error" : "warn"} ${message.ruleId}`);
}

test("baseConfig warns about the typed-features rules in server source only", async () => {
  assert.deepEqual(await typedFeatureFindings(baseConfig, "packages/booking/src/server/reader.js"), [
    "warn jskit/typed-dependencies",
    "warn jskit/required-collaborators",
    "warn jskit/required-collaborators"
  ]);
  assert.deepEqual(await typedFeatureFindings(baseConfig, "packages/booking/src/client/reader.js"), []);
  assert.deepEqual(await typedFeatureFindings(baseConfig, "packages/booking/src/server/test/reader.js"), []);
  assert.deepEqual(await typedFeatureFindings(baseConfig, "packages/booking/src/server/reader.test.js"), []);
  assert.deepEqual(await typedFeatureFindings(baseConfig, "packages/booking/src/server/reader.spec.js"), []);
  assert.deepEqual(await typedFeatureFindings(baseConfig, "packages/booking/src/server/reader.vitest.js"), []);
});

test("typedFeaturesConfig makes the rules errors for the globs an application lists", async () => {
  const config = [...baseConfig, ...typedFeaturesConfig(["packages/booking/src/server/**"])];
  assert.deepEqual(await typedFeatureFindings(config, "packages/booking/src/server/reader.js"), [
    "error jskit/typed-dependencies",
    "error jskit/required-collaborators",
    "error jskit/required-collaborators"
  ]);
  assert.deepEqual(await typedFeatureFindings(config, "packages/booking/src/server/reader.spec.js"), []);
  assert.deepEqual(await typedFeatureFindings(config, "packages/invoices/src/server/reader.js"), [
    "warn jskit/typed-dependencies",
    "warn jskit/required-collaborators",
    "warn jskit/required-collaborators"
  ]);
});

test("typedFeaturesConfig checks the shared modules an application lists", async () => {
  const config = [...baseConfig, ...typedFeaturesConfig(["packages/booking/src/shared/**"])];
  assert.deepEqual(await typedFeatureFindings(baseConfig, "packages/booking/src/shared/reader.js"), []);
  assert.deepEqual(await typedFeatureFindings(config, "packages/booking/src/shared/reader.js"), [
    "error jskit/typed-dependencies",
    "error jskit/required-collaborators",
    "error jskit/required-collaborators"
  ]);
});

test("typedFeaturesConfig sets the file and function size limits", () => {
  const [entry] = typedFeaturesConfig(["src/server/**"]);
  assert.deepEqual(entry.rules["max-lines"], ["error", { max: 1200 }]);
  assert.deepEqual(entry.rules["max-lines-per-function"], ["error", { max: 600, IIFEs: true }]);
});

test("typedFeaturesConfig and sizeLimitsConfig refuse anything but a list of file globs", () => {
  assert.throws(() => typedFeaturesConfig([]), { name: "TypeError", message: "typedFeaturesConfig requires a list of file globs." });
  assert.throws(() => typedFeaturesConfig("src/server/**"), { name: "TypeError", message: "typedFeaturesConfig requires a list of file globs." });
  assert.throws(() => sizeLimitsConfig(), { name: "TypeError", message: "sizeLimitsConfig requires a list of file globs." });
  assert.throws(() => sizeLimitsConfig([]), { name: "TypeError", message: "sizeLimitsConfig requires a list of file globs." });
});

async function sizeFindings(source) {
  const eslint = new ESLint({ overrideConfigFile: true, overrideConfig: sizeLimitsConfig(["src/**"]) });
  const [result] = await eslint.lintText(source, { filePath: "src/components/LongTable.js" });
  return result.messages.map((message) => `${message.severity === 2 ? "error" : "warn"} ${message.ruleId}`);
}

const fileOfLines = (count) => `${Array.from({ length: count }, (_, index) => `export const value${index} = ${index};`).join("\n")}\n`;
const functionOfLines = (count) => `export function fill(rows) {\n${"  rows.push(1);\n".repeat(count - 2)}}\n`;

test("the size limits allow a file of 1,200 lines and a function of 600, and refuse one line more", async () => {
  assert.deepEqual(await sizeFindings(fileOfLines(1200)), []);
  assert.deepEqual(await sizeFindings(fileOfLines(1201)), ["error max-lines"]);
  assert.deepEqual(await sizeFindings(functionOfLines(600)), []);
  assert.deepEqual(await sizeFindings(functionOfLines(601)), ["error max-lines-per-function"]);
});

// The rules that read only client code, which clientFeaturesConfig turns on.
const CLIENT_ONLY_RULES = Object.freeze(["typed-inject", "collaborator-props", "fixed-result-shape", "released-listeners", "no-module-state", "no-frozen-vue-state", "selection-field", "search-on-server", "request-recovery-label",
  "no-raw-network", "no-server-path-string", "server-path-binding", "no-service-worker", "no-native-plugin-import"]);
// The rule baseConfig holds every application's Playwright configs to, outside the typed features.
const BASE_ONLY_RULES = Object.freeze(["playwright-login-unchanged"]);
// The data-access rules, which dataAccessConfig and baseConfig turn on.
const DATA_ACCESS_RULES = Object.freeze(["no-direct-knex", "no-transaction-reader", "sql-literal", "no-hand-scope", "no-hand-context", "knex-reason"]);

test("typedFeaturesConfig turns on every jskit rule but the client-only and data-access ones", () => {
  const [entry] = typedFeaturesConfig(["src/server/**"]);
  const notTyped = [...CLIENT_ONLY_RULES, ...BASE_ONLY_RULES, ...DATA_ACCESS_RULES];
  assert.deepEqual(Object.keys(jskitPlugin.rules).filter((rule) => !notTyped.includes(rule) && entry.rules[`jskit/${rule}`] !== "error"), []);
  assert.deepEqual(notTyped.filter((rule) => entry.rules[`jskit/${rule}`]), []);
});
