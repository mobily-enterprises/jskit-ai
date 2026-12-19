import * as client from "openid-client";
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { normalizeEmail } from "@jskit-ai/auth-core/server/utils";
import { APPLE_ISSUER, createAppleClientSecret } from "./appleSignIn.js";

const OIDC_SCOPE = "openid email profile";
const GITHUB_SCOPE = "read:user user:email";
// Apple shares the name and email only when asked for these, and then answers by form_post.
const APPLE_SCOPE = "name email";
// Personal Microsoft accounts sign in through this tenant; their address is the account itself.
const MICROSOFT_CONSUMER_TENANT_ID = "9188040d-6c67-4c5b-b112-36a304b66dad";

// The providers that show their account chooser when asked (`prompt=select_account`): without it, a browser signed in to
// one of their accounts goes straight in as that account, so a person with a home and a work account can't pick. Apple
// and GitHub take no such parameter.
const ACCOUNT_CHOOSER_PROVIDERS = new Set(["google", "microsoft"]);

// Google and Microsoft speak OpenID Connect (discovery from `issuer`); GitHub
// speaks plain OAuth 2.0 and its API names the person.
const OAUTH_PROVIDER_DEFINITIONS = Object.freeze([
  Object.freeze({ id: "google", label: "Google", envPrefix: "AUTH_GOOGLE", issuer: "https://accounts.google.com" }),
  Object.freeze({
    id: "microsoft",
    label: "Microsoft",
    envPrefix: "AUTH_MICROSOFT",
    issuer: "https://login.microsoftonline.com/common/v2.0"
  }),
  Object.freeze({
    id: "github",
    label: "GitHub",
    envPrefix: "AUTH_GITHUB",
    authorizationEndpoint: "https://github.com/login/oauth/authorize",
    tokenEndpoint: "https://github.com/login/oauth/access_token",
    apiUrl: "https://api.github.com"
  })
]);

// Sign in with Apple: OpenID Connect from appleid.apple.com, with a client secret signed from the team's .p8 key
// instead of a fixed one, so it is configured by four settings together.
const APPLE_DEFINITION = Object.freeze({ id: "apple", label: "Apple", envPrefix: "AUTH_APPLE", issuer: APPLE_ISSUER });
const APPLE_SETTINGS = Object.freeze({
  clientId: "AUTH_APPLE_CLIENT_ID",
  teamId: "AUTH_APPLE_TEAM_ID",
  keyId: "AUTH_APPLE_KEY_ID",
  privateKey: "AUTH_APPLE_PRIVATE_KEY"
});

/** The Apple provider when its four settings are set, null when none is; some but not all stops startup. */
function resolveAppleProvider(env) {
  const values = Object.fromEntries(Object.entries(APPLE_SETTINGS).map(([field, name]) => [field, String(env[name] || "").trim()]));
  const set = Object.values(values).filter(Boolean).length;
  if (set === 0) {
    return null;
  }
  if (set < Object.keys(APPLE_SETTINGS).length) {
    throw new Error(`${Object.values(APPLE_SETTINGS).join(", ")} must be set together.`);
  }
  // An environment variable often carries the .p8 key's line breaks as \n.
  return Object.freeze({
    ...APPLE_DEFINITION,
    ...values,
    privateKey: values.privateKey.replace(/\\n/gu, "\n"),
    clientSecret: ""
  });
}

/** Apple first when it is configured, then the providers whose client id and secret are both set, in catalog order. */
function resolveOAuthProviders(env = {}) {
  const apple = resolveAppleProvider(env);
  const providers = apple ? [apple] : [];
  for (const definition of OAUTH_PROVIDER_DEFINITIONS) {
    const clientId = String(env[`${definition.envPrefix}_CLIENT_ID`] || "").trim();
    const clientSecret = String(env[`${definition.envPrefix}_CLIENT_SECRET`] || "").trim();
    if (!clientId && !clientSecret) {
      continue;
    }
    if (!clientId || !clientSecret) {
      throw new Error(`${definition.envPrefix}_CLIENT_ID and ${definition.envPrefix}_CLIENT_SECRET must be set together.`);
    }
    providers.push(Object.freeze({ ...definition, clientId, clientSecret }));
  }
  return Object.freeze(providers);
}

/** Errors that name a provider carry its label as the provider param. */
function signInError(statusCode, message, { code, provider = null }) {
  return new AppError(statusCode, message, {
    code,
    ...(provider ? { params: { provider: provider.label } } : {})
  });
}

function unverifiedSignIn() {
  return signInError(401, "Your sign-in could not be verified. Start again.", { code: "auth.local.oauth.unverified" });
}

function displayNameFrom(source = {}) {
  return String(source.name || [source.given_name, source.family_name].filter(Boolean).join(" ") || "").trim();
}

/** Apple's first-sign-in name, the JSON it posts once as `user` ({ name: { firstName, lastName } }). */
function appleFirstSignInName(user) {
  try {
    const name = JSON.parse(String(user || "{}"))?.name || {};
    return [name.firstName, name.lastName].filter(Boolean).join(" ").trim();
  } catch {
    return "";
  }
}

// Each reader returns { subject, email, emailVerified, name } from what the provider vouches for.
const IDENTITY_READERS = Object.freeze({
  // Apple's ID token says "true" or true; the name comes only once, from the form Apple posted.
  async apple(_configuration, tokens, _provider, extra) {
    const claims = tokens.claims() || {};
    return {
      subject: claims.sub,
      email: claims.email,
      emailVerified: claims.email_verified === true || claims.email_verified === "true",
      name: appleFirstSignInName(extra.user)
    };
  },
  async google(configuration, tokens) {
    const claims = tokens.claims() || {};
    const source = claims.email || !tokens.access_token
      ? claims
      : await client.fetchUserInfo(configuration, tokens.access_token, claims.sub);
    return { subject: claims.sub, email: source.email, emailVerified: source.email_verified === true, name: displayNameFrom(source) };
  },
  // A work or school account's email claim is whatever its tenant typed, so it
  // counts only when Microsoft verified the tenant's domain (xms_edov).
  async microsoft(_configuration, tokens) {
    const claims = tokens.claims() || {};
    return {
      subject: claims.sub,
      email: claims.email,
      emailVerified: claims.tid === MICROSOFT_CONSUMER_TENANT_ID || claims.xms_edov === true,
      name: displayNameFrom(claims)
    };
  },
  async github(configuration, tokens, provider) {
    async function read(path) {
      const response = await client.fetchProtectedResource(
        configuration,
        tokens.access_token,
        new URL(path, provider.apiUrl),
        "GET",
        undefined,
        new Headers({ accept: "application/vnd.github+json" })
      );
      if (!response.ok) {
        throw unverifiedSignIn();
      }
      return response.json();
    }
    const user = await read("/user");
    const emails = await read("/user/emails");
    const primary = (Array.isArray(emails) ? emails : []).find((entry) => entry?.primary === true);
    return {
      subject: user?.id == null ? "" : String(user.id),
      email: primary?.email,
      emailVerified: primary?.verified === true,
      name: String(user?.name || user?.login || "").trim()
    };
  }
});

/**
 * The authorization-code (PKCE) client for each configured provider. Provider
 * tokens are used once to learn who signed in and are never kept.
 * @param {{ logger: import("@jskit-ai/kernel/server/types").RuntimeLogger }} dependencies
 */
function createOAuthClients({ logger }) {
  const configurations = new Map();

  async function createConfiguration(provider) {
    const clientAuthentication = provider.id === "apple"
      // Each token request carries a freshly signed client secret.
      ? async (_server, _client, body) => {
        body.set("client_id", provider.clientId);
        body.set("client_secret", await createAppleClientSecret(provider));
      }
      : client.ClientSecretPost(provider.clientSecret);
    const address = new URL(provider.issuer || provider.authorizationEndpoint);
    // Real providers are https; only a local test provider is plain http.
    const insecure = address.protocol === "http:";
    if (!provider.issuer) {
      const configuration = new client.Configuration(
        {
          issuer: address.origin,
          authorization_endpoint: provider.authorizationEndpoint,
          token_endpoint: provider.tokenEndpoint
        },
        provider.clientId,
        undefined,
        clientAuthentication
      );
      if (insecure) client.allowInsecureRequests(configuration);
      return configuration;
    }
    const configuration = await client.discovery(
      address,
      provider.clientId,
      undefined,
      clientAuthentication,
      insecure ? { execute: [client.allowInsecureRequests] } : undefined
    );
    // Verify ID token signatures against the provider's published keys (JWKS).
    client.enableNonRepudiationChecks(configuration);
    return configuration;
  }

  async function configurationFor(provider) {
    if (!configurations.has(provider.id)) {
      configurations.set(provider.id, createConfiguration(provider).catch((error) => {
        configurations.delete(provider.id);
        logger.warn({ err: error, provider: provider.id }, "OAuth provider discovery failed.");
        throw signInError(503, `${provider.label} can't be reached right now. Try again in a moment.`,
          { code: "auth.local.oauth.providerUnreachable", provider });
      }));
    }
    return configurations.get(provider.id);
  }

  async function authorizationUrl(provider, { redirectUri, state, nonce, codeVerifier }) {
    const configuration = await configurationFor(provider);
    return client.buildAuthorizationUrl(configuration, {
      redirect_uri: redirectUri,
      scope: provider.id === "apple" ? APPLE_SCOPE : provider.issuer ? OIDC_SCOPE : GITHUB_SCOPE,
      ...(provider.id === "apple" ? { response_mode: "form_post" } : {}),
      state,
      ...(provider.issuer ? { nonce } : {}),
      ...(ACCOUNT_CHOOSER_PROVIDERS.has(provider.id) ? { prompt: "select_account" } : {}),
      code_challenge: await client.calculatePKCECodeChallenge(codeVerifier),
      code_challenge_method: "S256"
    }).href;
  }

  /**
   * Exchanges the code and returns the person's provider subject and verified
   * email, or refuses: wrong state, nonce, issuer, audience, signature or an
   * unverified email never reach an account.
   */
  async function verifiedIdentity(provider, { callbackUrl, attempt, user = "" }) {
    const configuration = await configurationFor(provider);
    let tokens;
    try {
      tokens = await client.authorizationCodeGrant(configuration, callbackUrl, {
        pkceCodeVerifier: attempt.codeVerifier,
        expectedState: attempt.state,
        ...(provider.issuer ? { expectedNonce: attempt.nonce, idTokenExpected: true } : {})
      });
    } catch (error) {
      logger.warn({ err: { name: error?.name, code: error?.code, message: error?.message }, provider: provider.id },
        "OAuth sign-in was rejected.");
      throw unverifiedSignIn();
    }
    const identity = await IDENTITY_READERS[provider.id](configuration, tokens, provider, { user });
    const email = normalizeEmail(identity.email);
    if (!email || !identity.subject) {
      throw signInError(401, `${provider.label} did not share an email address.`,
        { code: "auth.local.oauth.emailMissing", provider });
    }
    if (!identity.emailVerified) {
      throw signInError(401, `${provider.label} has not confirmed your email address, so this account can't sign in here.`,
        { code: "auth.local.oauth.emailUnverified", provider });
    }
    return { provider: provider.id, providerSubject: String(identity.subject), email, name: identity.name.slice(0, 160) };
  }

  return Object.freeze({
    authorizationUrl,
    verifiedIdentity
  });
}

export { createOAuthClients, resolveOAuthProviders };
