import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { registerJskitMessages, setJskitI18n, useJskitText } from "@jskit-ai/kernel/client/i18n";
import { createI18n } from "vue-i18n";
import english from "../locales/en.json" with { type: "json" };
import { createWorkspaceOwnerDeletionCheck } from "../src/server/workspaceOwnerDeletionCheck.js";
import { evaluateI18nCatalogContract } from "../../../tooling/test-support/i18nCatalogContract.mjs";

const TEST_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIRECTORY, "..", "..", "..");

test("workspaces-core English catalog matches its source", () => {
  const { problems } = evaluateI18nCatalogContract({
    repoRoot: REPO_ROOT,
    packageDir: path.join(REPO_ROOT, "packages", "workspaces-core")
  });
  assert.deepEqual(problems, []);
});

test("the owner's deletion refusal renders from jskit.workspaces.owner.deletionRefused, which an app's own English rewords", async (t) => {
  // The client shows a server code from its key only when the English sent is the catalog's: the refusal's sentence and
  // the key's English are one text, so an app's `en` message under that key is what the person reads, with the shared
  // workspace's name as {workspace}.
  const check = createWorkspaceOwnerDeletionCheck({
    workspaces: { queryAll: async () => [{ id: "1", name: "Solo" }, { id: "2", name: "Acme" }] },
    workspaceMemberships: { query: async () => ({ records: [{ id: "9", workspaceId: "2" }] }) },
    systemOptions: { context: {} }
  });
  const refusal = await check.handle({ type: "account.deletion-check", userId: "7" }).then(() => null, (error) => error);
  assert.equal(refusal?.code, "workspaces.owner.deletionRefused");
  assert.equal(refusal.message, english.jskit.workspaces.owner.deletionRefused);
  assert.deepEqual(refusal.params, { workspace: "Acme" });

  registerJskitMessages(english);
  const { serverMessage } = useJskitText();
  assert.equal(serverMessage(refusal), english.jskit.workspaces.owner.deletionRefused);
  const reworded = "Give {workspace} to someone else before you leave.";
  setJskitI18n(createI18n({
    legacy: false,
    locale: "en",
    messages: { en: { jskit: { workspaces: { owner: { deletionRefused: reworded } } } } },
    missingWarn: false
  }));
  t.after(() => setJskitI18n(null));
  assert.equal(serverMessage(refusal), "Give Acme to someone else before you leave.");
});
