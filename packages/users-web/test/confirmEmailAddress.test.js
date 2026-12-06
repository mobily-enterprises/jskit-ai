import assert from "node:assert/strict";
import test from "node:test";
import { ref } from "vue";
import { useConfirmEmailAddress } from "../src/client/composables/useConfirmEmailAddress.js";

// Asking for a link that confirms the signed-in person's email address, from the Security section: offered only where
// the security status says the address isn't confirmed, one request however often the button is pressed, the address
// the link went to said once sent, the link itself kept where the server gives it (development), and a refusal in the
// snackbar in the server's words.

const refusal = (fields) => Object.assign(new Error(fields.message || ""), fields);
const ALREADY_CONFIRMED = refusal({
  status: 409,
  code: "auth.local.addressConfirmation.alreadyConfirmed",
  message: "Your email address is already confirmed."
});

function confirmation(answers = [{ ok: true, email: "ada@example.com" }], securityStatus = { emailConfirmed: false }) {
  const sent = [];
  const reported = [];
  const announced = [];
  const confirm = useConfirmEmailAddress({
    request: async () => {
      sent.push(true);
      const answer = answers[sent.length - 1];
      if (answer instanceof Error) throw answer;
      return answer;
    },
    securityStatus: ref(securityStatus),
    report: (message) => reported.push(message),
    announce: (message) => announced.push(message)
  });
  return { sent, reported, announced, confirm };
}

test("the link is offered only where the security status says the address isn't confirmed", () => {
  assert.equal(confirmation([], { emailConfirmed: false }).confirm.needed.value, true);
  assert.equal(confirmation([], { emailConfirmed: true }).confirm.needed.value, false);
  // A provider that says nothing about it, and a status not yet known, offer nothing.
  assert.equal(confirmation([], { authMethods: [] }).confirm.needed.value, false);
  assert.equal(confirmation([], null).confirm.needed.value, false);
});

test("a sent link is announced with the address it went to, and no development link where none was given", async () => {
  const { sent, reported, announced, confirm } = confirmation();
  await confirm.sendLink();
  assert.equal(sent.length, 1);
  assert.deepEqual(announced, ["A confirmation link was sent to ada@example.com."]);
  assert.deepEqual(reported, []);
  assert.equal(confirm.confirmationUrl.value, "");
});

test("in development the answer's link is kept to show, since no email is sent", async () => {
  const { announced, confirm } = confirmation([
    { ok: true, email: "ada@example.com", confirmationUrl: "http://localhost:3000/auth/confirm?token=t" }
  ]);
  await confirm.sendLink();
  assert.deepEqual(announced, ["A confirmation link was sent to ada@example.com."]);
  assert.equal(confirm.confirmationUrl.value, "http://localhost:3000/auth/confirm?token=t");
});

test("Send a confirmation link pressed twice while it runs sends one request", async () => {
  const { sent, confirm } = confirmation([{ ok: true, email: "ada@example.com" }, { ok: true, email: "ada@example.com" }]);
  await Promise.all([confirm.sendLink(), confirm.sendLink()]);
  assert.equal(sent.length, 1);
  assert.equal(confirm.sending.value, false);
});

test("a refusal goes to the snackbar in the server's words and announces nothing", async () => {
  const { reported, announced, confirm } = confirmation([ALREADY_CONFIRMED]);
  await confirm.sendLink();
  assert.deepEqual(reported, ["Your email address is already confirmed."]);
  assert.deepEqual(announced, []);
  assert.equal(confirm.sending.value, false);
});
