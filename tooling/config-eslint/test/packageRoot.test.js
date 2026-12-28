import assert from "node:assert/strict";
import test from "node:test";

test("importing the package root refuses, naming the explicit entrypoints", async () => {
  await assert.rejects(import("@jskit-ai/config-eslint"), {
    message: "Use explicit entrypoint import for @jskit-ai/config-eslint: /server or /client."
  });
});
