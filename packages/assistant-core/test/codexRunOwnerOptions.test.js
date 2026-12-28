import assert from "node:assert/strict";
import { test } from "node:test";
import { createCodexAppServerRunOwner } from "../src/server/conversation/codexTurn.js";

test("a run owner refuses a commentary persistence policy that is not a boolean", () => {
  for (const persistCommentary of ["false", 0, 1, null]) {
    assert.throws(() => createCodexAppServerRunOwner({ persistCommentary }),
      { name: "TypeError", message: "Invalid Codex commentary persistence policy." }, String(persistCommentary));
  }
  for (const persistCommentary of [true, false]) assert.doesNotThrow(() => createCodexAppServerRunOwner({ persistCommentary }));
});
