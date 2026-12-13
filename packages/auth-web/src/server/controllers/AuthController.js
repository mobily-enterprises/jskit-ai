import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { normalizeAuthDenied } from "@jskit-ai/auth-core/shared/authDenied";
import { AUTH_TEXTS, authMessageFields, authText } from "@jskit-ai/auth-core/server/authTexts";
import { AUTH_ACTION_IDS } from "../constants/authActionIds.js";

/** The auth routes' handlers over AuthWebService. */
class AuthController {
  /** @param {{ service: import("../services/AuthWebService.js").AuthWebService }} dependencies */
  constructor({ service }) {
    this.service = service;
  }

  getOAuthProviderCatalogPayload() {
    return this.service.getOAuthProviderCatalogPayload();
  }

  async register(request, reply) {
    const payload = request.body || {};
    const result = await this.service.register(request, payload);

    this.service.writeSessionCookies(reply, result.session);

    if (result.requiresEmailConfirmation) {
      reply.code(201).send({
        ok: true,
        requiresEmailConfirmation: true,
        // The handle of the waiting registration, for this browser alone: it confirms with the emailed code and
        // reads the registration's status with it.
        ...(result.pendingRegistration ? { pendingRegistration: result.pendingRegistration } : {}),
        message: "Check your email to confirm the account before logging in.",
        messageCode: "auth.register.confirmEmail",
        messageParams: {},
        // In development without an email sender, the link to open and the code to type instead.
        ...(result.confirmationUrl ? { confirmationUrl: result.confirmationUrl } : {}),
        ...(result.confirmationCode ? { confirmationCode: result.confirmationCode } : {})
      });
      return;
    }

    reply.code(201).send({
      ok: true,
      username: result.actor.displayName,
      requiresEmailConfirmation: false
    });
  }

  async resendRegisterConfirmation(request, reply) {
    const payload = request.body || {};
    const result = await this.service.resendRegisterConfirmation(request, payload);
    reply.code(200).send(result);
  }

  /** Creates the account a registration waited to create, and signs the person in. */
  async confirmRegistration(request, reply) {
    const payload = request.body || {};
    const result = await this.service.confirmRegistration(request, payload);
    this.service.writeSessionCookies(reply, result.session);
    reply.code(200).send({
      ok: true,
      email: result.actor.email,
      username: result.actor.displayName,
      message: "Your email is confirmed.",
      messageCode: "auth.register.confirmed",
      messageParams: {}
    });
  }

  /** Whether the registration this browser made still waits, was confirmed, or expired. */
  async getRegistrationStatus(request, reply) {
    reply.code(200).send(await this.service.getRegistrationStatus(request, request.body || {}));
  }

  /** Which email a confirmation link confirms, and whether it still can. */
  async inspectRegistrationConfirmation(request, reply) {
    reply.code(200).send(await this.service.inspectRegistrationConfirmation(request, request.body || {}));
  }

  async login(request, reply) {
    const payload = request.body || {};
    const result = await this.service.login(request, payload);

    this.service.writeSessionCookies(reply, result.session);

    reply.code(200).send({
      ok: true,
      username: result.actor.displayName
    });
  }

  async requestOtpLogin(request, reply) {
    const payload = request.body || {};
    const result = await this.service.requestOtpLogin(request, payload);
    reply.code(200).send(result);
  }

  async verifyOtpLogin(request, reply) {
    const payload = request.body || {};
    const result = await this.service.verifyOtpLogin(request, payload);

    this.service.writeSessionCookies(reply, result.session);
    reply.code(200).send({
      ok: true,
      username: result.actor.displayName,
      email: result.actor.email
    });
  }

  async oauthStart(request, reply) {
    const provider = request.params?.provider;
    const returnTo = request.query?.returnTo;
    const invitationToken = request.query?.invitationToken;
    const setupCode = request.query?.setupCode;
    let result;
    try {
      result = await this.service.oauthStart(request, {
        provider,
        returnTo,
        ...(invitationToken ? { invitationToken } : {}),
        ...(setupCode ? { setupCode } : {})
      });
    } catch (error) {
      // An app asked for JSON, so it is answered in JSON; only a browser's navigation is redirected.
      if (!(error instanceof AppError) || error.statusCode === 500 || request.authCredentials === "app") {
        throw error;
      }
      // The browser navigated here, so the login page explains instead of a JSON body,
      // with the error's code and params so it can show the explanation translated.
      const explained = new URLSearchParams({ error: "sign_in_unavailable", error_description: error.message });
      if (error.code) {
        explained.set("error_code", String(error.code));
      }
      if (error.params && Object.keys(error.params).length > 0) {
        explained.set("error_params", JSON.stringify(error.params));
      }
      reply.redirect(`/auth/login?${explained}`);
      return;
    }
    if (request.authCredentials === "app") {
      reply.code(200).send({ provider: result.provider, returnTo: result.returnTo, url: result.url, attempt: result.attempt });
      return;
    }
    this.service.writeOAuthStartCookies(reply, result);
    reply.redirect(result.url);
  }

  async oauthComplete(request, reply) {
    const payload = request.body || {};
    const result = await this.service.oauthComplete(request, payload);
    this.service.clearOAuthStartCookies(reply);
    this.service.writeSessionCookies(reply, result.session);

    reply.code(200).send({
      ok: true,
      provider: result.provider,
      username: result.actor.displayName,
      email: result.actor.email,
      ...(result.returnTo ? { returnTo: result.returnTo } : {})
    });
  }

  async devLoginAs(request, reply) {
    const payload = request.body || {};
    const result = await this.service.devLoginAs(request, payload);
    this.service.writeSessionCookies(reply, result.session);
    reply.code(200).send({
      ok: true,
      userId: result.actor.id,
      username: result.actor.displayName,
      email: result.actor.email
    });
  }

  /**
   * @param {import("fastify").FastifyRequest} request
   * @param {import("fastify").FastifyReply} reply
   */
  async logout(request, reply) {
    let clearSession = true;
    try {
      ({ clearSession } = await this.service.logout(request));
    } catch (error) {
      request.log.warn({ err: error }, "Auth logout fallback: clearing local session cookies.");
    }

    if (clearSession) {
      this.service.clearSessionCookies(reply);
    }

    reply.code(200).send({
      ok: true
    });
  }

  async session(request, reply) {
    const csrfToken = await reply.generateCsrf();
    const oauthCatalogPayload = this.getOAuthProviderCatalogPayload();
    const authResult = await this.service.session(request);

    if (authResult.clearSession) {
      this.service.clearSessionCookies(reply);
    }
    if (authResult.session) {
      this.service.writeSessionCookies(reply, authResult.session);
    }

    if (authResult.transientFailure) {
      reply.code(503).send({
        error: authText(AUTH_TEXTS.sessionUnavailable),
        code: AUTH_TEXTS.sessionUnavailable.code,
        params: {},
        csrfToken,
        ...oauthCatalogPayload
      });
      return;
    }

    if (!authResult.authenticated) {
      const authDenied = normalizeAuthDenied(authResult.authDenied);
      reply.code(200).send({
        authenticated: false,
        csrfToken,
        ...(authDenied ? { authDenied } : {}),
        ...oauthCatalogPayload
      });
      return;
    }

    reply.code(200).send({
      authenticated: true,
      username: authResult.actor.displayName,
      email: authResult.actor.email,
      permissions: Array.isArray(authResult.permissions) ? authResult.permissions : [],
      csrfToken,
      ...oauthCatalogPayload
    });
  }

  /** An app's new tokens for its refresh token, which rotates (a spent one revokes the session). */
  async refreshAppSession(request, reply) {
    const tokens = await this.service.refreshAppSession(request, request.body.refreshToken);
    reply.code(200).send(tokens);
  }

  /** A nonce for one sign-in from the phone's own Apple or Google sheet. */
  async nativeSignInNonce(_request, reply) {
    reply.code(200).send(await this.service.nativeSignInNonce());
  }

  /** Signs an app in with the identity token the phone's Apple or Google sheet gave it; its tokens go in the body. */
  async nativeSignIn(request, reply) {
    const result = await this.service.nativeSignIn(request, request.body);
    this.service.writeSessionCookies(reply, result.session);
    reply.code(200).send({ ok: true, provider: result.provider, username: result.actor.displayName, email: result.actor.email });
  }

  /** Ends an app's session: its sign-out. */
  async revokeAppSession(request, reply) {
    const result = await this.service.revokeAppSession(request.body.refreshToken);
    reply.code(200).send(result);
  }

  async requestPasswordReset(request, reply) {
    const payload = request.body || {};
    const result = await this.service.requestPasswordReset(request, payload);
    reply.code(200).send(result);
  }

  async completePasswordRecovery(request, reply) {
    const payload = request.body || {};
    const result = await this.service.completePasswordRecovery(request, payload);
    this.service.writeSessionCookies(reply, result.session);
    reply.code(200).send({
      ok: true
    });
  }

  async resetPassword(request, reply) {
    const payload = request.body || {};
    await this.service.resetPassword(request, payload);
    this.service.clearSessionCookies(reply);
    reply.code(200).send({
      ok: true,
      ...authMessageFields(AUTH_TEXTS.passwordUpdatedSignIn)
    });
  }
}

export { AuthController, AUTH_ACTION_IDS };
