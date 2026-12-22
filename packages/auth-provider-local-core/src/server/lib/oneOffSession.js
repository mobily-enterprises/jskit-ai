import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { accountDisabledError } from "./accounts.js";

// How long a one-off session may last: long enough for a server to open one page as the person and read it.
const ONE_OFF_DEFAULT_SECONDS = 60;
const ONE_OFF_MAX_SECONDS = 120;
const PURPOSE = /^[a-z0-9][a-z0-9-]{0,63}$/u;

/**
 * A server's one-off session for one person (auth.service `oneOffSession`): for a server that must open the app's own
 * pages as that person with no request of theirs, as a headless browser drawing a screen they see. No route reaches
 * it. It signs in an existing, enabled account for `ttlSeconds` (60 by default, at most 120) with an access-token
 * cookie alone, which nothing renews; `end()` revokes it at once. Each one is a sign-in event (`method: "one-off"`,
 * with its `purpose`), and a refused one, for a disabled account, too.
 * @param {object} dependencies
 * @param {import("../types.js").AuthLocalBackend} dependencies.backend
 * @param {import("../types.js").AuthLocalSessions} dependencies.sessions
 */
function createLocalOneOffSessions({ backend, sessions }) {
  /**
   * @param {{ userId: string, purpose: string, ttlSeconds?: number }} input
   * @returns {Promise<{ cookies: Array<{ name: string, value: string, path: string, httpOnly: boolean, sameSite: string,
   *   secure: boolean, expires: number }>, expiresAt: string, end: () => Promise<void> }>}
   */
  async function oneOffSession({ userId, purpose, ttlSeconds = ONE_OFF_DEFAULT_SECONDS } = {}) {
    if (typeof purpose !== "string" || !PURPOSE.test(purpose)) {
      throw new TypeError("oneOffSession: purpose names why the session is made, in lowercase letters, digits and dashes " +
        "(\"screen-picture\").");
    }
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > ONE_OFF_MAX_SECONDS) {
      throw new TypeError(`oneOffSession: ttlSeconds is a whole number of seconds from 1 to ${ONE_OFF_MAX_SECONDS}.`);
    }
    const id = String(userId ?? "").trim();
    const user = id ? await backend.withTransaction((tx) => tx.users.findById(id)) : null;
    if (!user) {
      throw new AppError(404, "No account has that id.", { code: "auth.local.oneOff.userMissing" });
    }
    if (user.disabled) {
      sessions.recordSignInEvent("failed", { method: "one-off", purpose, reason: "disabled", userId: user.id, email: user.email }, null);
      throw accountDisabledError(user);
    }
    const { sessionId, cookies } = await sessions.startOneOffSession(user, ttlSeconds);
    sessions.recordSignInEvent("signedIn", { method: "one-off", purpose, userId: user.id, email: user.email }, null);
    let ended = null;
    return Object.freeze({
      cookies,
      expiresAt: new Date(cookies[0].expires * 1000).toISOString(),
      end: () => (ended ??= sessions.endOneOffSession(sessionId))
    });
  }

  return Object.freeze({ oneOffSession });
}

export { ONE_OFF_MAX_SECONDS, createLocalOneOffSessions };
