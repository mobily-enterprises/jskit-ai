import { createSchema } from "json-rest-schema";
import { deepFreeze } from "@jskit-ai/kernel/shared/support/deepFreeze";
import {
  AUTH_FIELD_MESSAGES,
  authRefreshTokenFieldDefinition,
  createCommandMessages,
  oauthProviderFieldDefinition,
  okOutputValidator
} from "./authCommandValidators.js";

// An app's session, which it keeps itself instead of in cookies: its refresh token buys new tokens (and rotates), or
// ends the session at sign-out.

const AUTH_APP_SESSION_MESSAGES = createCommandMessages({
  fields: {
    refreshToken: {
      required: AUTH_FIELD_MESSAGES.refreshTokenInvalid,
      default: AUTH_FIELD_MESSAGES.refreshTokenInvalid
    }
  }
});

const authAppSessionBodyValidator = deepFreeze({
  schema: createSchema({
    refreshToken: { ...authRefreshTokenFieldDefinition, required: true }
  }),
  mode: "create",
  messages: AUTH_APP_SESSION_MESSAGES
});

const authAppSessionTokensOutputValidator = deepFreeze({
  schema: createSchema({
    accessToken: { type: "string", required: true, minLength: 1 },
    refreshToken: { type: "string", required: true, minLength: 1 },
    expiresIn: { type: "number", required: true }
  }),
  mode: "replace"
});

const authAppSessionRefreshCommand = deepFreeze({
  command: "auth.app.session.refresh",
  operation: {
    method: "POST",
    body: authAppSessionBodyValidator,
    response: authAppSessionTokensOutputValidator,
    messages: AUTH_APP_SESSION_MESSAGES,
    idempotent: false,
    invalidates: []
  }
});

const authAppSessionRevokeCommand = deepFreeze({
  command: "auth.app.session.revoke",
  operation: {
    method: "POST",
    body: authAppSessionBodyValidator,
    response: okOutputValidator,
    messages: AUTH_APP_SESSION_MESSAGES,
    idempotent: true,
    invalidates: ["auth.session.read"]
  }
});

const authAppNativeNonceOutputValidator = deepFreeze({
  schema: createSchema({
    nonce: { type: "string", required: true, minLength: 1, maxLength: 256 }
  }),
  mode: "replace"
});

const authAppNativeSignInBodyValidator = deepFreeze({
  schema: createSchema({
    provider: { ...oauthProviderFieldDefinition, required: true },
    idToken: { type: "string", required: true, minLength: 1, maxLength: 8192 },
    nonce: { type: "string", required: true, minLength: 1, maxLength: 256 },
    // Apple's sheet gives the name on the first sign-in only.
    name: { type: "string", required: false, minLength: 1, maxLength: 160 }
  }),
  mode: "create",
  messages: AUTH_APP_SESSION_MESSAGES
});

const authAppNativeSignInOutputValidator = deepFreeze({
  schema: createSchema({
    ok: { type: "boolean", required: true },
    provider: { ...oauthProviderFieldDefinition, required: true },
    username: { type: "string", required: true },
    email: { type: "string", required: true }
  }),
  mode: "replace"
});

const authAppNativeNonceCommand = deepFreeze({
  command: "auth.app.native.nonce",
  operation: {
    method: "POST",
    response: authAppNativeNonceOutputValidator,
    messages: AUTH_APP_SESSION_MESSAGES,
    idempotent: false,
    invalidates: []
  }
});

const authAppNativeSignInCommand = deepFreeze({
  command: "auth.app.native.signIn",
  operation: {
    method: "POST",
    body: authAppNativeSignInBodyValidator,
    response: authAppNativeSignInOutputValidator,
    messages: AUTH_APP_SESSION_MESSAGES,
    idempotent: false,
    invalidates: ["auth.session.read"]
  }
});

export { authAppNativeNonceCommand, authAppNativeSignInCommand, authAppSessionRefreshCommand, authAppSessionRevokeCommand };
