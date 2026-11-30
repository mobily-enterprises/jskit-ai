import assert from "node:assert/strict";
import test from "node:test";
import { personInitials } from "../src/client/lib/personInitials.js";

// The initials an avatar shows without a picture: the first letter of a one-word name, the first letters of the first
// and last words of a longer one, upper-cased; nothing for no name, so the caller shows its own fallback.
test("a person's initials are the first letters of their name's first and last words", () => {
  assert.equal(personInitials("Ada"), "A");
  assert.equal(personInitials("ada lovelace"), "AL");
  assert.equal(personInitials("  Augusta  Ada   King "), "AK");
  assert.equal(personInitials("ana.ferreira"), "A");
  assert.equal(personInitials("ada@example.com"), "A");
  assert.equal(personInitials("Émile Zola"), "ÉZ");
  assert.equal(personInitials("𝒜da Lovelace"), "𝒜L");
  assert.equal(personInitials(""), "");
  assert.equal(personInitials("   "), "");
  assert.equal(personInitials(undefined), "");
});
