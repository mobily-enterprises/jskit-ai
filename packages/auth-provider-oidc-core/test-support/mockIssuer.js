import http from "node:http";
import { once } from "node:events";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import Provider, { interactionPolicy } from "oidc-provider";

const REGISTRATION_TOKEN = "test-registration-token-0123456789abcdef";
const ACCOUNT = Object.freeze({ sub: "usr_test_ada", email: "ada@example.test", name: "Ada Lovelace" });

// Google's and Microsoft's prompts: `select_account` (their account chooser) is accepted, as they accept it; the fixed
// test account is the one chosen, so it asks for nothing more than the base login and consent.
function issuerPolicy() {
  const policy = interactionPolicy.base();
  policy.add(new interactionPolicy.Prompt({ name: "select_account", requestable: true }));
  return policy;
}

/**
 * A local OpenID Connect issuer (plain oidc-provider) that signs a fixed test
 * account in without a form, with registration, back-channel and RP-initiated
 * logout enabled. No real provider is ever contacted. With `consentPage`, a
 * browser signs in from a page whose Continue button posts the approval, so
 * its way back to the client starts on the issuer's page, as at a real
 * provider, rather than in the redirects of the client's own navigation.
 * With `issuer`, its address, it listens on no port of its own: whatever serves that address hands it each request
 * (`handle(req, res)`), as a browser test fixture app's server does for a site of its own.
 */
async function startMockIssuer({ blocked = false, account = ACCOUNT, staticClients = [], consentPage = false, issuer: servedAt = "" } = {}) {
  const server = servedAt ? null : http.createServer();
  if (server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }
  const issuer = servedAt || `http://127.0.0.1:${server.address().port}`;
  const { privateKey } = await generateKeyPair("RS256", { extractable: true });
  const signingJwk = { ...(await exportJWK(privateKey)), kid: "test-key", alg: "RS256", use: "sig" };

  const provider = new Provider(issuer, {
    clients: staticClients,
    findAccount: async (_ctx, sub) => ({
      accountId: sub,
      claims: async () => ({ sub, email: account.email, email_verified: account.emailVerified ?? true, name: account.name })
    }),
    claims: { openid: ["sub"], email: ["email", "email_verified"], profile: ["name"] },
    cookies: { keys: ["mock-issuer-cookie-key"] },
    jwks: { keys: [signingJwk] },
    pkce: { required: () => true },
    responseTypes: ["code"],
    ttl: { AccessToken: 600, AuthorizationCode: 60, Grant: 600, IdToken: 600, Interaction: 600, Session: 600 },
    features: {
      devInteractions: { enabled: false },
      registration: { enabled: true, initialAccessToken: REGISTRATION_TOKEN },
      registrationManagement: { enabled: true },
      backchannelLogout: { enabled: true },
      rpInitiatedLogout: { enabled: true }
    },
    interactions: { policy: issuerPolicy(), url: (_ctx, interaction) => `/interaction/${interaction.uid}` }
  });
  const callback = provider.callback();

  // Signs the test account in and grants the requested scopes, no form.
  async function finishInteraction(req, res) {
    const details = await provider.interactionDetails(req, res);
    const grant = new provider.Grant({ accountId: account.sub, clientId: details.params.client_id });
    grant.addOIDCScope(String(details.params.scope || "openid"));
    const grantId = await grant.save();
    // The account chooser, when asked for, picks the test account too.
    await provider.interactionFinished(req, res, { login: { accountId: account.sub }, consent: { grantId }, select_account: {} }, {
      mergeWithLastSubmission: false
    });
  }

  function handle(req, res) {
    // An accounts hub answers a blocked address's registration like this.
    if (blocked && req.method === "POST" && req.url.startsWith("/reg")) {
      res.statusCode = 403;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "invalid_redirect_uri", error_description: "This address is blocked by the hub's owner." }));
      return;
    }
    if (req.url.startsWith("/interaction/") && consentPage && req.method === "GET") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><title>Sign in</title><form method="post"><button>Continue</button></form>`);
      return;
    }
    if (req.url.startsWith("/interaction/")) {
      finishInteraction(req, res).catch((error) => {
        res.statusCode = 500;
        res.end(String(error?.message || error));
      });
      return;
    }
    callback(req, res);
  }
  server?.on("request", handle);

  return {
    issuer,
    account,
    provider,
    handle,
    registrationToken: REGISTRATION_TOKEN,
    // Signs any claims with the issuer's key: tampered ID tokens and logout tokens.
    sign(claims, { typ = "JWT" } = {}) {
      return new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "test-key", typ }).sign(privateKey);
    },
    async close() {
      if (!server) return;
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    }
  };
}

/**
 * Follows the browser part of an authorization request with a cookie jar,
 * and returns the callback address the issuer sent the browser back to.
 */
async function followAuthorization(url, { redirectPrefix }) {
  const jar = new Map();
  let next = url;
  for (let hop = 0; hop < 10; hop += 1) {
    if (next.startsWith(redirectPrefix)) return new URL(next);
    const response = await fetch(next, {
      redirect: "manual",
      headers: { cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; ") }
    });
    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(";");
      const index = pair.indexOf("=");
      jar.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
    }
    const location = response.headers.get("location");
    if (!location) throw new Error(`Authorization stopped at ${next} with ${response.status}: ${await response.text()}`);
    next = new URL(location, next).href;
  }
  throw new Error("Authorization redirected too many times.");
}

export { ACCOUNT, REGISTRATION_TOKEN, followAuthorization, startMockIssuer };
