import assert from "node:assert/strict";

const PASSWORD = "correct horse battery staple";

/**
 * Checks one refusal of an email address over its sign-in attempts: status 429 under the code the sign-in page
 * branches on for a paused address, its own sentence (messageCode), the wait in minutes and seconds, and Retry-After.
 * @param {number} seconds
 */
function attemptsRefusedFor(seconds) {
  return (error) => {
    const minutes = Math.ceil(seconds / 60);
    const params = { count: minutes, retryAfterSeconds: seconds };
    assert.equal(error.status, 429);
    assert.equal(error.code, "auth.local.login.locked");
    assert.equal(error.messageCode, "auth.local.login.rateLimited");
    assert.deepEqual(error.params, params);
    assert.deepEqual(error.messageParams, params);
    assert.equal(error.headers["retry-after"], String(seconds));
    assert.equal(error.message, `Password sign-in for this email address is paused for ${minutes} minute${minutes === 1 ? "" : "s"} ` +
      "after too many attempts. Try again after that.", "it names the address, never an account");
    return true;
  };
}

/**
 * The per-account limit on sign-in attempts, over one server or several sharing their rate-limit counts: attempts go
 * to each server in turn, `limit` of them are let through (right passwords count too), the next is refused on
 * whichever server takes it, another account signs in all along, and the window's end lets the account in again. Run
 * with Date mocked through `t.mock.timers`.
 * @param {import("node:test").TestContext} t
 * @param {import("@jskit-ai/auth-core/server/types").AuthService[]} servers
 * @param {{ limit: number, windowSeconds: number }} expected
 */
async function exerciseSignInAttempts(t, servers, { limit, windowSeconds }) {
  await servers[0].register({ email: "ada@example.com", password: PASSWORD, displayName: "Ada" });
  await servers[0].register({ email: "bob@example.com", password: PASSWORD, displayName: "Bob" });
  const server = (attempt) => servers[attempt % servers.length];
  const signIn = (attempt, email = "ada@example.com") => server(attempt).login({ email, password: PASSWORD });

  for (let attempt = 0; attempt < limit; attempt += 1) {
    assert.equal((await signIn(attempt)).actor.email, "ada@example.com", `attempt ${attempt + 1} of ${limit}`);
  }
  await assert.rejects(signIn(limit), attemptsRefusedFor(windowSeconds), `attempt ${limit + 1} is refused`);
  t.mock.timers.tick(1000);
  await assert.rejects(signIn(limit + 1), attemptsRefusedFor(windowSeconds - 1), "and on the other server too");

  assert.equal((await signIn(limit, "bob@example.com")).actor.email, "bob@example.com", "another account has its own count");

  t.mock.timers.tick((windowSeconds - 1) * 1000);
  assert.equal((await signIn(limit)).actor.email, "ada@example.com", "the window ended");
}

export { attemptsRefusedFor, exerciseSignInAttempts };
