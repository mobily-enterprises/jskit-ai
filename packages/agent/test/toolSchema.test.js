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

// The form every evaluation was measured with: limits moved into "constraints: ..." descriptions, a format standing
// for its pattern, a whole number's implicit range left out, named-field objects closed, optional described fields
// written description first, and a record stating that nothing is required.
test("a schema is shown in the model's form, exactly", () => {
  const form = toolSchema(z.object({
    title: z.string().min(1).max(200).describe("The title"),
    email: z.string().email().optional().describe("Where to write"),
    code: z.string().regex(/^[A-Z]{3}$/u),
    count: z.number().int().min(1).max(10),
    whole: z.number().int(),
    ratio: z.number().gt(0).lt(1),
    tags: z.array(z.string()).min(1).max(5),
    extra: z.record(z.string(), z.number()),
    note: z.string().optional().describe("A note")
  }));
  assert.deepEqual(form, {
    $schema: "http://json-schema.org/draft-07/schema#",
    type: "object",
    properties: {
      title: { type: "string", description: "The title\nconstraints: minimum length 1, maximum length 200" },
      email: { description: "Where to write\nconstraints: a valid email", type: "string" },
      code: { type: "string", description: "constraints: input must match this regex ^[A-Z]{3}$" },
      count: { type: "integer", description: "constraints: greater than or equal to 1, lower than or equal to 10" },
      whole: { type: "integer" },
      ratio: { type: "number", description: "constraints: greater than 0, lower than 1" },
      tags: { type: "array", items: { type: "string" }, description: "constraints: minimum length 1, maximum length 5" },
      extra: { type: "object", propertyNames: { type: "string" }, additionalProperties: { type: "number" }, required: [] },
      note: { description: "A note", type: "string" }
    },
    required: ["title", "code", "count", "whole", "ratio", "tags", "extra"],
    additionalProperties: false
  });
  assert.deepEqual(Object.keys(form.properties.email), ["description", "type"], "an optional described field is written description first");
  assert.deepEqual(Object.keys(form.properties.note), ["description", "type"]);
  assert.deepEqual(Object.keys(form.properties.title).at(-1), "description", "a required one keeps its description last");
});
