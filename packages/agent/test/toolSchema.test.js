import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { toolSchema } from "../src/server/schema.js";

// A tool offered on every turn has its schema made once; the model's form of it is made once too, not on every model
// call (zod's conversion of a hundred tools took 30 ms or more of each turn).

test("a schema is converted to the model's form once, and each schema keeps its own form", () => {
  const notes = z.object({ notes: z.array(z.string().min(1)).max(30) });
  const todos = z.object({ items: z.array(z.string()).min(1) });
  const first = toolSchema(notes);
  assert.equal(toolSchema(notes), first, "the same schema gives the very form it gave before");
  assert.notEqual(toolSchema(todos), first);
  assert.deepEqual(toolSchema(z.object({ notes: z.array(z.string().min(1)).max(30) })), first, "an equal schema made again converts to an equal form");
});
