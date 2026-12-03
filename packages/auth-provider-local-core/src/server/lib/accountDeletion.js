import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { AUTH_TEXTS, createAuthError } from "@jskit-ai/auth-core/server/authTexts";
import { hasPassword } from "./accounts.js";
import { revokeAppleAuthorization } from "./appleSignIn.js";

// A sign-in this recent stands in for the password of an account that has none (it signs in with Google, Apple...).
const RECENT_SIGN_IN_MS = 10 * 60 * 1000;

/**
 * Deleting the signed-in person's own account (App Store guideline 5.1.1(v)). The person proves it is them first: the
 * password when the account has one, else a sign-in within the last ten minutes. An account linked to Apple also
 * brings a fresh Apple authorization code, which revokes its Sign in with Apple. Only then does `beforeDelete` run
 * (the application's own records go), and then the account, its sessions and app tokens, identities and second factor.
 * @param {object} dependencies
 * @param {import("../types.js").AuthLocalBackend} dependencies.backend
 * @param {import("../types.js").AuthLocalConfig} dependencies.config
 * @param {{ verifyPassword: (password: string, record: unknown) => Promise<boolean> }} dependencies.passwords
 * @param {import("../types.js").AuthLocalSessions} dependencies.sessions
 * @param {Map<string, Record<string, any>>} dependencies.oauthProvidersById
 * @param {typeof fetch} dependencies.fetchImpl
 * @param {() => number} dependencies.now
 */
function createLocalAccountDeletion({ backend, config, passwords, sessions, oauthProvidersById, fetchImpl, now }) {
  async function proveIdentity(user, signedInAt, password) {
    if (hasPassword(user)) {
      if (!password || !(await passwords.verifyPassword(password, user.password))) {
        throw new AppError(400, "That password isn't right.", {
          code: "auth.local.account.passwordInvalid",
          details: {
            fieldErrors: { password: "That password isn't right." },
            fieldErrorCodes: { password: { code: "auth.local.account.passwordInvalid", params: {} } }
          }
        });
      }
      return;
    }
    if (!(now() - Date.parse(signedInAt || "") <= RECENT_SIGN_IN_MS)) {
      throw new AppError(403, "An account without a password can be deleted only within ten minutes of signing in. Sign in again, then delete it.", { code: "auth.local.account.recentSignInRequired" });
    }
  }

  /**
   * @param {object} request
   * @param {{ password?: string, appleAuthorizationCode?: string }} input
   * @param {{ beforeDelete?: (account: { userId: string, email: string }) => Promise<unknown> }} [hooks]
   */
  async function deleteAccount(request, { password = "", appleAuthorizationCode = "" } = {}, { beforeDelete } = {}) {
    const auth = await sessions.authenticateRequest(request);
    if (!auth.authenticated || !auth.sessionId) throw createAuthError(AUTH_TEXTS.sessionRequired);
    const { user, identities } = await backend.withTransaction(async (tx) => {
      const session = await tx.sessions.findById(auth.sessionId);
      const owner = session ? await tx.users.findById(session.userId) : null;
      return { user: owner, identities: owner ? await tx.identities.listForUser(owner.id) : [] };
    });
    if (!user) throw createAuthError(AUTH_TEXTS.sessionRequired);
    await proveIdentity(user, auth.signIn?.at, password);

    const apple = oauthProvidersById.get("apple");
    if (apple && identities.some((identity) => identity.provider === "apple")) {
      if (!appleAuthorizationCode) {
        throw new AppError(409, "This account signs in with Apple. Sign in with Apple again to delete it.", { code: "auth.local.account.appleReauthRequired" });
      }
      await revokeAppleAuthorization({ apple, clientIds: config.nativeSignInAudiences.apple, authorizationCode: appleAuthorizationCode, fetchImpl });
    }

    if (beforeDelete) await beforeDelete({ userId: user.id, email: user.email });
    await backend.withTransaction((tx) => tx.users.delete(user.id));
    return Object.freeze({
      ok: true,
      session: null
    });
  }

  return Object.freeze({ deleteAccount });
}

export { createLocalAccountDeletion };
