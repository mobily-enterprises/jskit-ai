import assert from "node:assert/strict";
import test from "node:test";
import { ActionProvider } from "@jskit-ai/kernel/server/actions";
import { EventProvider } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createCapabilityRuntime } from "@jskit-ai/kernel/shared/capabilities";
import { AuthFeature } from "@jskit-ai/auth-core/server/providers/AuthFeature";
import { HttpProvider } from "@jskit-ai/kernel/server/http";
import { AuthWebFeature } from "../src/server/AuthWebFeature.js";

function createFastifyStub() {
  return {
    hooks: [],
    routes: [],
    errorHandler: null,
    // runtime.http's route rate limiter, which it registers while an auth route has a limit, as the default limits do.
    hasDecorator(name) {
      return name === "rateLimit";
    },
    addHook(name, handler) {
      this.hooks.push({ name, handler });
    },
    async register() {},
    route(definition) {
      this.routes.push(definition);
    },
    setErrorHandler(handler) {
      this.errorHandler = handler;
    }
  };
}

function createReplyStub() {
  return {
    sent: false,
    statusCode: null,
    payload: null,
    async generateCsrf() {
      return "csrf-test";
    },
    code(value) {
      this.statusCode = value;
      return this;
    },
    send(value) {
      this.payload = value;
      this.sent = true;
      return this;
    }
  };
}

function createAuthService(events = []) {
  return {
    async register(input) {
      return {
        actor: { displayName: input.displayName, email: input.email },
        session: { access_token: "register-a", refresh_token: "register-r" },
        requiresEmailConfirmation: false
      };
    },
    async resendRegisterConfirmation() {
      return { ok: true, message: "Confirmation sent." };
    },
    async login() {
      return {
        session: { access_token: "a", refresh_token: "r" },
        actor: { displayName: "Ada", email: "ada@example.com" }
      };
    },
    async devLoginAs(input) {
      return {
        session: { access_token: "dev-a", refresh_token: "dev-r" },
        actor: { id: input.userId || "7", displayName: "Dev Ada", email: "ada@example.com" }
      };
    },
    async logout() {
      return { ok: true, clearSession: true };
    },
    async authenticateRequest() {
      return { authenticated: false };
    },
    getCapabilities() {
      return {
        provider: { id: "local", label: "Local" },
        features: {
          password: { login: true, register: true, change: true, methodToggle: false },
          passwordRecovery: { request: true, complete: true, delivery: "dev-log" },
          otp: { login: false },
          oauthLogin: { enabled: false, providers: [], defaultProvider: null },
          emailConfirmation: false,
          profileUpdate: true,
          providerLinking: { start: false, unlink: false },
          securityStatus: true,
          signOutOtherSessions: true,
          appProfileProjection: false,
          devLoginAs: false
        }
      };
    },
    writeSessionCookies(_reply, session) {
      events.push({ type: "writeSession", session });
    },
    clearSessionCookies() {
      events.push({ type: "clearSession" });
    }
  };
}

async function startAuthWeb({ env = {}, authService = null } = {}) {
  const fastify = createFastifyStub();
  const runtime = createCapabilityRuntime({
    inputs: {
      "runtime.logger": silentLogger,
      "auth.service": authService || createAuthService(),
      "runtime.config": {},
      "runtime.env": { APP_ENV: "test", ...env },
      "runtime.fastify": fastify
    },
    providers: [EventProvider, ActionProvider, HttpProvider, AuthFeature, AuthWebFeature]
  });
  await runtime.start();
  return { fastify, runtime };
}

test("AuthWebFeature registers direct action-backed login and logout routes", async () => {
  const events = [];
  const { fastify } = await startAuthWeb({ authService: createAuthService(events) });
  const loginRoute = fastify.routes.find((route) => route.method === "POST" && route.url === "/api/login");
  const loginReply = createReplyStub();
  await loginRoute.handler({ body: { email: "ada@example.com", password: "password value" } }, loginReply);
  assert.equal(loginReply.statusCode, 200);
  assert.equal(loginReply.payload.username, "Ada");

  const logoutRoute = fastify.routes.find((route) => route.method === "POST" && route.url === "/api/logout");
  const logoutReply = createReplyStub();
  await logoutRoute.handler({}, logoutReply);
  assert.deepEqual(logoutReply.payload, { ok: true });
  assert.deepEqual(events, [
    { type: "writeSession", session: { access_token: "a", refresh_token: "r" } },
    { type: "clearSession" }
  ]);
});

test("AuthWebFeature exposes dev login only when the explicit dev policy enables it", async () => {
  const disabled = await startAuthWeb();
  assert.equal(disabled.fastify.routes.some((route) => route.url === "/api/dev-auth/login-as"), false);
  const enabled = await startAuthWeb({
    env: {
      APP_ENV: "development",
      AUTH_DEV_BYPASS_ENABLED: "true",
      AUTH_DEV_BYPASS_SECRET: "test-secret"
    }
  });
  assert.equal(enabled.fastify.routes.some((route) => route.url === "/api/dev-auth/login-as"), true);
});

test("auth session route returns provider capabilities", async () => {
  const { fastify } = await startAuthWeb();
  const sessionRoute = fastify.routes.find((route) => route.method === "GET" && route.url === "/api/session");
  const reply = createReplyStub();
  await sessionRoute.handler({}, reply);
  assert.equal(reply.statusCode, 200);
  assert.equal(reply.payload.authenticated, false);
  assert.equal(reply.payload.authCapabilities.provider.id, "local");
  assert.equal(reply.payload.authCapabilities.features.password.register, true);
});

// GET /api/session over a provider whose authenticateRequest answers `result`, and whose OAuth sign-in is `oauthLogin`.
async function readSession(result, { oauthLogin = null } = {}) {
  const events = [];
  const base = createAuthService(events);
  const authService = {
    ...base,
    async authenticateRequest() {
      return result;
    },
    getCapabilities() {
      const capabilities = base.getCapabilities();
      return oauthLogin ? { ...capabilities, features: { ...capabilities.features, oauthLogin } } : capabilities;
    }
  };
  const { fastify } = await startAuthWeb({ authService });
  const sessionRoute = fastify.routes.find((route) => route.method === "GET" && route.url === "/api/session");
  const reply = createReplyStub();
  await sessionRoute.handler({}, reply);
  const { authCapabilities, ...body } = reply.payload;
  return { status: reply.statusCode, body, authCapabilities, events };
}

test("a session the provider cannot decide now answers 503 with the reason, a CSRF token and the sign-in options", async () => {
  const answer = await readSession({ authenticated: false, transientFailure: true });
  assert.deepEqual([answer.status, answer.body], [503, {
    error: "Authentication service temporarily unavailable. Please retry.",
    code: "auth.session.unavailable",
    params: {},
    csrfToken: "csrf-test",
    oauthProviders: [],
    oauthDefaultProvider: null
  }]);
  assert.equal(answer.authCapabilities.provider.id, "local");
  assert.deepEqual(answer.events, []);
});

test("a signed-out session says why it was denied and clears the cookies the provider asks it to", async () => {
  const denied = await readSession({
    authenticated: false,
    clearSession: true,
    authDenied: { code: "Blocked", message: "This account is blocked." }
  });
  assert.deepEqual([denied.status, denied.body], [200, {
    authenticated: false,
    csrfToken: "csrf-test",
    authDenied: { code: "blocked", message: "This account is blocked." },
    oauthProviders: [],
    oauthDefaultProvider: null
  }]);
  assert.deepEqual(denied.events, [{ type: "clearSession" }]);

  // A denial without a valid code is no denial; a refreshed session is written.
  const plain = await readSession({ authenticated: false, authDenied: { code: "!" }, session: { access_token: "a2", refresh_token: "r2" } });
  assert.deepEqual(plain.body, { authenticated: false, csrfToken: "csrf-test", oauthProviders: [], oauthDefaultProvider: null });
  assert.deepEqual(plain.events, [{ type: "writeSession", session: { access_token: "a2", refresh_token: "r2" } }]);
});

test("the session answer lists the OAuth providers and the default one only while OAuth sign-in is enabled", async () => {
  const providers = [{ id: "google", label: "Google" }, { id: "github", label: "GitHub" }];
  const signedIn = { authenticated: true, actor: { displayName: "Ada", email: "ada@example.com" }, permissions: ["read"] };
  const enabled = await readSession(signedIn, { oauthLogin: { enabled: true, providers, defaultProvider: "github" } });
  assert.deepEqual([enabled.status, enabled.body], [200, {
    authenticated: true,
    username: "Ada",
    email: "ada@example.com",
    permissions: ["read"],
    csrfToken: "csrf-test",
    oauthProviders: providers,
    oauthDefaultProvider: "github"
  }]);

  const disabled = await readSession({ authenticated: false }, { oauthLogin: { enabled: false, providers, defaultProvider: "github" } });
  assert.deepEqual(disabled.body, { authenticated: false, csrfToken: "csrf-test", oauthProviders: [], oauthDefaultProvider: null });
  assert.deepEqual(disabled.authCapabilities.features.oauthLogin, { enabled: false, providers, defaultProvider: "github" });
});

test("registration confirmation by code: the register answer carries the browser's handle, and status and inspect answer what the provider says", async () => {
  const events = [];
  const authService = {
    ...createAuthService(events),
    async register(input) {
      return {
        actor: null,
        session: null,
        requiresEmailConfirmation: true,
        email: input.email,
        pendingRegistration: "handle-1",
        confirmationUrl: "http://localhost:5173/auth/login?confirmation_token=dev-token",
        confirmationCode: "7KQ2M9XD"
      };
    },
    async confirmRegistration(input, request) {
      events.push({ type: "confirm", input, hasRequest: Boolean(request) });
      return {
        actor: { displayName: "Ada", email: "ada@example.com" },
        session: { access_token: "confirm-a", refresh_token: "confirm-r" }
      };
    },
    async getRegistrationStatus(input) {
      events.push({ type: "status", input });
      return { ok: true, status: "pending" };
    },
    async inspectRegistrationConfirmation(input) {
      events.push({ type: "inspect", input });
      return { ok: true, status: "pending", email: "ada@example.com" };
    }
  };
  const { fastify } = await startAuthWeb({ authService });
  const route = (url) => fastify.routes.find((entry) => entry.method === "POST" && entry.url === url);

  const registerReply = createReplyStub();
  await route("/api/register").handler({ body: { email: "ada@example.com", password: "correct horse battery staple" } }, registerReply);
  assert.deepEqual(registerReply.payload, {
    ok: true,
    requiresEmailConfirmation: true,
    pendingRegistration: "handle-1",
    message: "Check your email to confirm the account before logging in.",
    messageCode: "auth.register.confirmEmail",
    messageParams: {},
    confirmationUrl: "http://localhost:5173/auth/login?confirmation_token=dev-token",
    confirmationCode: "7KQ2M9XD"
  });

  const confirmReply = createReplyStub();
  const code = { email: "ada@example.com", pendingRegistration: "handle-1", code: "482 913" };
  await route("/api/register/confirm").handler({ body: code }, confirmReply);
  assert.equal(confirmReply.payload.messageCode, "auth.register.confirmed");

  const statusRoute = route("/api/register/confirmation/status");
  assert.deepEqual(statusRoute.config.rateLimit, { max: 30, timeWindow: 60_000 });
  const statusReply = createReplyStub();
  await statusRoute.handler({ body: { email: "ada@example.com", pendingRegistration: "handle-1" } }, statusReply);
  assert.deepEqual([statusReply.statusCode, statusReply.payload], [200, { ok: true, status: "pending" }]);

  const inspectRoute = route("/api/register/confirmation/inspect");
  assert.deepEqual(inspectRoute.config.rateLimit, { max: 20, timeWindow: 60_000 });
  const inspectReply = createReplyStub();
  await inspectRoute.handler({ body: { token: "dev-token" } }, inspectReply);
  assert.deepEqual([inspectReply.statusCode, inspectReply.payload], [200, { ok: true, status: "pending", email: "ada@example.com" }]);

  assert.deepEqual(events.filter((entry) => ["confirm", "status", "inspect"].includes(entry.type)), [
    { type: "confirm", input: code, hasRequest: true },
    { type: "status", input: { email: "ada@example.com", pendingRegistration: "handle-1" } },
    { type: "inspect", input: { token: "dev-token" } }
  ]);
});

test("registration confirmation: the register answer carries the development link, and confirming signs the person in", async () => {
  const events = [];
  const authService = {
    ...createAuthService(events),
    async register(input) {
      return {
        actor: null,
        session: null,
        requiresEmailConfirmation: true,
        email: input.email,
        confirmationUrl: "http://localhost:5173/auth/login?confirmation_token=dev-token"
      };
    },
    async confirmRegistration(input) {
      events.push({ type: "confirm", token: input.token, password: input.password });
      return {
        actor: { displayName: "Ada", email: "ada@example.com" },
        session: { access_token: "confirm-a", refresh_token: "confirm-r" }
      };
    }
  };
  const { fastify } = await startAuthWeb({ authService });
  const route = (url) => fastify.routes.find((entry) => entry.method === "POST" && entry.url === url);

  const registerReply = createReplyStub();
  await route("/api/register").handler(
    { body: { email: "ada@example.com", password: "correct horse battery staple" } },
    registerReply
  );
  assert.equal(registerReply.statusCode, 201);
  assert.deepEqual(registerReply.payload, {
    ok: true,
    requiresEmailConfirmation: true,
    message: "Check your email to confirm the account before logging in.",
    messageCode: "auth.register.confirmEmail",
    messageParams: {},
    confirmationUrl: "http://localhost:5173/auth/login?confirmation_token=dev-token"
  });

  const confirmRoute = route("/api/register/confirm");
  assert.deepEqual(confirmRoute.config.rateLimit, { max: 10, timeWindow: 60_000 });
  const confirmReply = createReplyStub();
  await confirmRoute.handler({ body: { token: "dev-token", password: "correct horse battery staple" } }, confirmReply);
  assert.equal(confirmReply.statusCode, 200);
  assert.deepEqual(confirmReply.payload, {
    ok: true,
    email: "ada@example.com",
    username: "Ada",
    message: "Your email is confirmed.",
    messageCode: "auth.register.confirmed",
    messageParams: {}
  });
  // Registering wrote no session; confirming wrote the new one.
  assert.deepEqual(
    events.filter((entry) => entry.type === "confirm" || (entry.type === "writeSession" && entry.session)),
    [
      { type: "confirm", token: "dev-token", password: "correct horse battery staple" },
      { type: "writeSession", session: { access_token: "confirm-a", refresh_token: "confirm-r" } }
    ]
  );
});
