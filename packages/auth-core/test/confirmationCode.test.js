import assert from "node:assert/strict";
import test from "node:test";
import { CONFIRMATION_CODE_ALPHABET, CONFIRMATION_CODE_LENGTH, typedConfirmationCode } from "../src/shared/confirmationCode.js";

// A sign-up confirmation code is eight characters of Crockford's base32, and typing it is forgiving.

test("the confirmation code's alphabet is the digits and the capitals without I, L, O and U, eight of them a code", () => {
  assert.equal(CONFIRMATION_CODE_ALPHABET, "0123456789ABCDEFGHJKMNPQRSTVWXYZ");
  assert.equal(CONFIRMATION_CODE_LENGTH, 8);
});

test("a typed confirmation code ignores case, spaces and dashes, and reads O as 0 and I and L as 1", () => {
  for (const [typed, code] of [
    ["7KQ2M9XD", "7KQ2M9XD"],
    ["7kq2m9xd", "7KQ2M9XD"],
    ["7KQ2-M9XD", "7KQ2M9XD"],
    [" 7kq2 - m9xd ", "7KQ2M9XD"],
    ["O0Il-1abc", "00111ABC"]
  ]) {
    assert.equal(typedConfirmationCode(typed), code, typed);
  }
  for (const typed of ["482913", "7KQ2M9X", "7KQ2M9XDZ", "7KQ2M9XU", "7KQ2_M9XD", "", null, undefined]) {
    assert.equal(typedConfirmationCode(typed), "", String(typed));
  }
});
