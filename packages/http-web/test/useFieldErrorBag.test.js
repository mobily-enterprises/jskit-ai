import assert from "node:assert/strict";
import test from "node:test";
import { useFieldErrorBag } from "../src/client/composables/runtime/useFieldErrorBag.js";

test("a bag with fixed keys holds only its fields, and a new set of errors blanks the ones it leaves out", () => {
  const bag = useFieldErrorBag([" title ", "author", ""]);
  assert.deepEqual({ ...bag.errors }, { title: "", author: "" });

  bag.apply({ title: "Title is required.", author: "Author is required.", isbn: "Unknown field." });
  assert.deepEqual({ ...bag.errors }, { title: "Title is required.", author: "Author is required." });

  // The next save's errors replace the last: author now passes, and the field outside the form is never held.
  bag.apply({ title: "Title is too long." });
  assert.deepEqual({ ...bag.errors }, { title: "Title is too long.", author: "" });

  bag.set("isbn", "Unknown field.");
  bag.set(" author ", "Author is taken.");
  bag.set("", "No field.");
  assert.deepEqual({ ...bag.errors }, { title: "Title is too long.", author: "Author is taken." });

  bag.clear();
  assert.deepEqual({ ...bag.errors }, { title: "", author: "" });
});

test("a bag without fixed keys holds any field the errors name, and each new set replaces the last", () => {
  const bag = useFieldErrorBag();
  assert.deepEqual({ ...bag.errors }, {});

  bag.apply({ title: "Title is required.", " isbn ": "Unknown ISBN.", "": "No field." });
  assert.deepEqual({ ...bag.errors }, { title: "Title is required.", isbn: "Unknown ISBN." });

  bag.apply({ author: "Author is required." });
  assert.deepEqual({ ...bag.errors }, { title: "", isbn: "", author: "Author is required." });

  bag.set("pages", 12);
  assert.equal(bag.errors.pages, "12");
  bag.apply(null);
  assert.deepEqual({ ...bag.errors }, { title: "", isbn: "", author: "", pages: "" });
});
