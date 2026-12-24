import assert from "node:assert/strict";
import test from "node:test";
import { useDeleteAccount } from "../src/client/composables/useDeleteAccount.js";

// Deleting one's own account, driven as the person drives it: one request however often Confirm is pressed, each
// refusal where it belongs and with a way on (the password field, the authenticator code, the Apple sheet), and Cancel
// leaving nothing behind.

const refusal = (fields) => Object.assign(new Error(fields.message || ""), fields);
const SECOND_FACTOR = refusal({ status: 403, code: "auth.secondFactor.required", message: "Confirm it's you with a code from your authenticator app." });
const WRONG_PASSWORD = refusal({
  status: 400,
  code: "auth.local.account.passwordInvalid",
  message: "That password isn't right.",
  details: { fieldErrors: { password: "That password isn't right." } }
});
const OWNER = refusal({ status: 409, code: "workspaces.owner.deletionRefused", message: "You own a workspace other people are in. Hand it over, or remove its members, before deleting your account." });
const APPLE = refusal({ status: 409, code: "auth.local.account.appleReauthRequired", message: "This account signs in with Apple. Sign in with Apple again to delete it." });

/** The section over a server answering each DELETE with the next of `answers` (a refusal throws), and what it did. */
function section(answers, { reauthorizeNatively = async () => "" } = {}) {
  const sent = [];
  const reported = [];
  const refused = [];
  let left = 0;
  const deletion = useDeleteAccount({
    request: async (body) => {
      sent.push(body);
      const answer = answers[sent.length - 1];
      if (answer instanceof Error) throw answer;
      return answer;
    },
    reauthorizeNatively,
    forgetAppCredentials: async () => {},
    leave: () => { left += 1; },
    report: (message) => reported.push(message),
    refused: (answer) => refused.push(answer)
  });
  return { sent, reported, refused, deletion, left: () => left };
}

test("Confirm pressed twice while the account is being deleted sends one request", async () => {
  const { sent, deletion, left } = section([{ ok: true }, { ok: true }]);
  deletion.start();
  deletion.password.value = "secret";
  await Promise.all([deletion.deleteAccount(), deletion.deleteAccount()]);
  assert.equal(sent.length, 1);
  assert.equal(left(), 1);
});

test("a wrong password shows beside the password field, which keeps what was typed", async () => {
  const { deletion, reported } = section([WRONG_PASSWORD]);
  deletion.start();
  deletion.password.value = "wrong";
  await deletion.deleteAccount();
  assert.deepEqual([deletion.passwordError.value, reported, deletion.password.value], ["That password isn't right.", [], "wrong"]);
});

test("an account with an authenticator app is asked for its code, and deleted once it is confirmed", async () => {
  const { sent, reported, deletion, left } = section([SECOND_FACTOR, { ok: true }]);
  deletion.start();
  const deleting = deletion.deleteAccount();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(deletion.secondFactor.open.value, true, "the code dialog opens");
  deletion.secondFactor.verified();
  await deleting;
  assert.deepEqual([sent.length, left(), reported], [2, 1, []]);
});

test("cancelling the code leaves the account, and says it was not deleted", async () => {
  const { deletion, reported, left } = section([SECOND_FACTOR]);
  deletion.start();
  const deleting = deletion.deleteAccount();
  await new Promise((resolve) => setImmediate(resolve));
  deletion.secondFactor.cancel();
  await deleting;
  assert.deepEqual([left(), reported], [0, ["Confirm it's you with a code from your authenticator app."]]);
});

test("an Apple sheet that fails or is closed shows the server's own words, never the sheet's", async () => {
  const sheet = async () => { throw new Error("The operation couldn't be completed. (com.apple.AuthenticationServices.AuthorizationError error 1001.)"); };
  const { deletion, reported, left } = section([APPLE], { reauthorizeNatively: sheet });
  deletion.start();
  await deletion.deleteAccount();
  assert.deepEqual([left(), reported], [0, ["This account signs in with Apple. Sign in with Apple again to delete it."]]);
});

test("Cancel forgets the password and the refusal, so opening it again starts clean", async () => {
  const { deletion } = section([WRONG_PASSWORD]);
  deletion.start();
  deletion.password.value = "wrong";
  await deletion.deleteAccount();
  deletion.cancel();
  deletion.start();
  assert.deepEqual([deletion.password.value, deletion.passwordError.value], ["", ""]);
});

test("a refusal is told to the page with its code and the words shown, a wrong password's included", async () => {
  const owner = section([OWNER]);
  owner.deletion.start();
  await owner.deletion.deleteAccount();
  assert.deepEqual(owner.refused, [{
    status: 409,
    code: "workspaces.owner.deletionRefused",
    message: "You own a workspace other people are in. Hand it over, or remove its members, before deleting your account.",
    field: "",
    error: OWNER
  }]);
  assert.deepEqual(owner.reported, [owner.refused[0].message], "the snackbar still says it");

  const wrong = section([WRONG_PASSWORD]);
  wrong.deletion.start();
  wrong.deletion.password.value = "wrong";
  await wrong.deletion.deleteAccount();
  assert.deepEqual(wrong.refused.map(({ code, field, message }) => [code, field, message]), [["auth.local.account.passwordInvalid", "password", "That password isn't right."]]);

  const deleted = section([{ ok: true }]);
  deleted.deletion.start();
  await deleted.deletion.deleteAccount();
  assert.deepEqual(deleted.refused, [], "a deletion that goes through tells no refusal");
});
