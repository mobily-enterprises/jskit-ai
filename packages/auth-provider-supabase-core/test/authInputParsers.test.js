import assert from "node:assert/strict";
import test from "node:test";
import { normalizeOAuthProviderInput } from "../src/server/lib/authInputParsers.js";

test("normalizeOAuthProviderInput uses the configured default provider", () => {
  const provider = normalizeOAuthProviderInput("", {
    providerIds: ["github", "google"],
    defaultProvider: "github"
  });

  assert.equal(provider, "github");
});
