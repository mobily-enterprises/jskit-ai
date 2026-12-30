import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ESLint } from "eslint";
import { baseConfig } from "../base.js";
import { nodeConfig } from "../node.js";

// A JSKIT starter keeps its Playwright specs, and helpers they import, as TypeScript: tests/e2e/*.spec.ts. With no
// TypeScript parser in the preset, `eslint .` matched no configuration for them and skipped every one in silence.
const files = {
  "tests/e2e/confirmEmail.ts": [
    "import type { Page } from \"@playwright/test\";",
    "",
    "interface Mailbox {",
    "  latest(address: string): Promise<{ link: string }>;",
    "}",
    "",
    "export async function confirmEmail(page: Page, mailbox: Mailbox, address: string): Promise<void> {",
    "  const { link } = await mailbox.latest(address);",
    "  await page.goto(link as string);",
    "}",
    ""
  ].join("\n"),
  "tests/e2e/signUp.spec.ts": [
    "import { expect, test } from \"@playwright/test\";",
    "import { confirmEmail } from \"./confirmEmail\";",
    "",
    "const labels: Record<string, string> = { email: \"Email\" };",
    "",
    "test(\"a person signs up\", async ({ page }) => {",
    "  const unused = labels.email;",
    "  await page.goto(\"/sign-up\");",
    "  await expect(page.getByLabel(labels.email)).toBeVisible();",
    "  await confirmEmail(page, { latest: async () => ({ link: \"/confirm\" }) }, \"ada@example.test\");",
    "});",
    ""
  ].join("\n")
};

test("an app's TypeScript specs and helpers are linted with the same rules as its JavaScript", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "config-eslint-typescript-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  const eslint = new ESLint({ cwd: root, overrideConfigFile: true, overrideConfig: [...baseConfig, ...nodeConfig] });
  const results = await eslint.lintFiles(["."]);
  const reported = results.flatMap((result) => result.messages.map((message) =>
    `${path.relative(root, result.filePath)}:${message.line} ${message.ruleId}`));
  // The helper's type-only import, interface and annotations are TypeScript, not findings; the spec's unused local is,
  // through typescript-eslint's no-unused-vars, which reads TypeScript's scopes.
  assert.deepEqual(reported, ["tests/e2e/signUp.spec.ts:7 @typescript-eslint/no-unused-vars"]);
});
