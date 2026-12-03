import assert from "node:assert/strict";
import test from "node:test";
import { createConsoleOwnerDeletionCheck } from "../src/server/consoleOwnerDeletionCheck.js";

test("the console's owner cannot delete their account, which would leave the console to the next person to sign in", async () => {
  const check = createConsoleOwnerDeletionCheck({ isConsoleOwnerUserId: async (userId) => userId === "1" });
  assert.equal(check.matches({ type: "account.deletion-check", userId: "1" }), true);
  assert.equal(check.matches({ type: "account.deleting", userId: "1" }), false);
  await assert.rejects(check.handle({ type: "account.deletion-check", userId: "1" }), { status: 409, code: "console.owner.deletionRefused" });
  await check.handle({ type: "account.deletion-check", userId: "2" });
});
