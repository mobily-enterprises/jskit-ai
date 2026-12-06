import assert from "node:assert/strict";
import test from "node:test";
import { ref } from "vue";
import { passwordFormMode, useChangePassword } from "../src/client/composables/useChangePassword.js";

// Changing the signed-in person's password, driven as the person drives it: a mismatch caught before anything is sent,
// one request however often Change password is pressed, each refusal on its field or else in the snackbar, and the
// success said once the fields are cleared.

const refusal = (fields) => Object.assign(new Error(fields.message || ""), fields);
// Local auth's wrong current password: a 401 with its code, no field.
const WRONG_CURRENT = refusal({ status: 401, code: "auth.local.password.currentInvalid", message: "Current password is invalid." });
// A validation refusal, with the message of each field.
const TOO_SHORT = refusal({
  status: 400,
  message: "Validation failed.",
  details: { fieldErrors: { newPassword: "New password must be at least 8 characters." } }
});
const SUPABASE_WRONG_CURRENT = refusal({
  status: 400,
  message: "Validation failed.",
  details: { fieldErrors: { currentPassword: "Current password is incorrect." } }
});
const UNAVAILABLE = refusal({ status: 503, message: "The sign-in service is unavailable." });

function form(answers = [{ message: "Password updated." }], securityStatus = null) {
  const sent = [];
  const reported = [];
  const announced = [];
  const change = useChangePassword({
    request: async (body) => {
      sent.push(body);
      const answer = answers[sent.length - 1];
      if (answer instanceof Error) throw answer;
      return answer;
    },
    securityStatus: ref(securityStatus),
    report: (message) => reported.push(message),
    announce: (message) => announced.push(message)
  });
  return { sent, reported, announced, change };
}

function fill(change, { current = "old password", next = "new password", confirm = next } = {}) {
  change.currentPassword.value = current;
  change.newPassword.value = next;
  change.confirmPassword.value = confirm;
}

test("a confirmation that does not match shows on its field and sends nothing", async () => {
  const { sent, change } = form();
  fill(change, { confirm: "something else" });
  await change.changePassword();
  assert.equal(sent.length, 0);
  assert.equal(change.errors.confirmPassword, "The new passwords don't match.");
});

test("a change sends the three fields, clears them and says the password changed and other devices were signed out", async () => {
  const { sent, reported, announced, change } = form([{ message: "Password updated.", otherSessionsSignedOut: true }]);
  fill(change);
  await change.changePassword();
  assert.deepEqual(sent, [{ currentPassword: "old password", newPassword: "new password", confirmPassword: "new password" }]);
  assert.deepEqual([change.currentPassword.value, change.newPassword.value, change.confirmPassword.value], ["", "", ""]);
  assert.deepEqual(announced, ["Your password was changed, and your other devices were signed out."]);
  assert.deepEqual(reported, []);
});

test("Change password pressed twice while it runs sends one request", async () => {
  const { sent, change } = form([{}, {}]);
  fill(change);
  await Promise.all([change.changePassword(), change.changePassword()]);
  assert.equal(sent.length, 1);
  assert.equal(change.saving.value, false);
});

test("a wrong current password shows beside the current password field, and the fields keep what was typed", async () => {
  for (const wrong of [WRONG_CURRENT, SUPABASE_WRONG_CURRENT]) {
    const { reported, announced, change } = form([wrong]);
    fill(change);
    await change.changePassword();
    assert.equal(change.errors.currentPassword, wrong.details?.fieldErrors.currentPassword || "Current password is invalid.");
    assert.deepEqual([reported, announced, change.currentPassword.value, change.newPassword.value], [[], [], "old password", "new password"]);
  }
});

test("the server's field errors show on their fields, and a new attempt clears them", async () => {
  const { reported, change } = form([TOO_SHORT, {}]);
  fill(change, { next: "short" });
  await change.changePassword();
  assert.equal(change.errors.newPassword, "New password must be at least 8 characters.");
  assert.deepEqual(reported, []);
  fill(change);
  await change.changePassword();
  assert.deepEqual({ ...change.errors }, { currentPassword: "", newPassword: "", confirmPassword: "" });
});

test("any other refusal goes to the snackbar in the server's words, and the fields keep what was typed", async () => {
  const { reported, announced, change } = form([UNAVAILABLE]);
  fill(change);
  await change.changePassword();
  assert.deepEqual([reported, announced, change.newPassword.value], [["The sign-in service is unavailable."], [], "new password"]);
});

test("the form shows only where the account signs in with its password", () => {
  const status = (password) => ({ authMethods: [{ id: "oauth:google", kind: "oauth", enabled: true }, ...(password ? [{ id: "password", kind: "password", ...password }] : [])] });
  // Before the status is known the form shows: the server refuses what it can't do.
  assert.equal(passwordFormMode(null), "change");
  assert.equal(passwordFormMode(status(null)), "unavailable");
  assert.equal(passwordFormMode(status({ configured: false, enabled: false })), "notSet");
  assert.equal(passwordFormMode(status({ configured: true, enabled: false })), "disabled");
  // Every provider checks the current password on this route, so the form asks for it whatever requiresCurrentPassword says.
  assert.equal(passwordFormMode(status({ configured: true, enabled: true, requiresCurrentPassword: false })), "change");
  assert.equal(form([], status({ configured: false, enabled: false })).change.mode.value, "notSet");
});

test("a provider that signs out no other session is not said to have signed them out", async () => {
  const { announced, change } = form([{ message: "Password updated." }]);
  fill(change);
  await change.changePassword();
  assert.deepEqual(announced, ["Your password was changed."]);
});
