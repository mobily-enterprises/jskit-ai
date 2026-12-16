import assert from "node:assert/strict";
import test from "node:test";
import { hostNoteText, runAfterCompaction } from "../src/server/conversation/afterCompaction.js";

const details = { conversationId: "c1", turnId: "t1", trigger: "auto" };

test("afterCompaction's text is steered once as a host note; empty text, no option or a throw steer nothing", async () => {
  const calls = [];
  const steered = [];
  const steer = (note) => steered.push(note);
  assert.equal(await runAfterCompaction({ ...details, steer,
    afterCompaction: (input) => { calls.push(input); return "  Re-read the plan.  "; } }), true);
  assert.deepEqual(calls, [details]);
  assert.deepEqual(steered, [hostNoteText("Re-read the plan.")]);
  assert.match(steered[0], /^\[Note from the application, not from the person\]\nRe-read the plan\.$/u);

  assert.equal(await runAfterCompaction({ ...details, steer, afterCompaction: async () => "" }), false);
  assert.equal(await runAfterCompaction({ ...details, steer, afterCompaction: undefined }), false);
  const warnings = [];
  const logger = { debug() {}, info() {}, warn: (...args) => warnings.push(args), error() {} };
  assert.equal(await runAfterCompaction({ ...details, steer, logger,
    afterCompaction: () => { throw new Error("host down"); } }), false);
  assert.equal(steered.length, 1, "nothing more was steered");
  assert.equal(warnings[0][0].error.message, "host down");
  assert.deepEqual([warnings[0][0].conversationId, warnings[0][0].turnId, warnings[0][0].trigger], ["c1", "t1", "auto"]);
  assert.match(warnings[0][1], /afterCompaction failed; the turn goes on untouched/u);
});
