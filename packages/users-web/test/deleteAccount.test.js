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
const APPLE = refusal({ status: 409, code: "auth.local.account.appleReauthRequired", message: "This account signs in with Apple. Sign in with Apple again to delete it." });

/** The section over a server answering each DELETE with the next of `answers` (a refusal throws), and what it did. */
function section(answers, { reauthorizeNatively = async () => "" } = {}) {
  const sent = [];
  const reported = [];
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
    report: (message) => reported.push(message)
  });
  return { sent, reported, deletion, left: () => left };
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
