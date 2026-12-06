import { createSchema } from "json-rest-schema";
import { deepFreeze } from "@jskit-ai/kernel/shared/support/deepFreeze";
import {
  AUTH_FIELD_MESSAGES,
  createCommandMessages,
  oauthProviderFieldDefinition,
  oauthReturnToFieldDefinition
} from "./authCommandValidators.js";

const AUTH_LOGIN_OAUTH_START_MESSAGES = createCommandMessages({
  fields: {
    provider: {
      required: AUTH_FIELD_MESSAGES.oauthProviderRequired,
      pattern: AUTH_FIELD_MESSAGES.oauthProviderInvalid,
      default: AUTH_FIELD_MESSAGES.oauthProviderInvalid
    },
    returnTo: {
      pattern: AUTH_FIELD_MESSAGES.returnToInvalid,
      default: AUTH_FIELD_MESSAGES.returnToInvalid
    },
    setupCode: {
      default: AUTH_FIELD_MESSAGES.setupCodeInvalid
    }
  }
});

const authLoginOAuthStartParamsValidator = deepFreeze({
  schema: createSchema({
    provider: { ...oauthProviderFieldDefinition, required: true }
  }),
  mode: "patch",
  messages: AUTH_LOGIN_OAUTH_START_MESSAGES
});

const authLoginOAuthStartQueryValidator = deepFreeze({
  schema: createSchema({
    returnTo: { ...oauthReturnToFieldDefinition, required: false },
    // The invitation the sign-in starts from, which the provider's sign-in hands to its end (local auth does).
    invitationToken: { type: "string", required: false, minLength: 1, maxLength: 2048 },
    // The first account's setup code, while the app has no account: the provider's sign-in keeps its hash, and its end
    // makes the first account only with it (local auth does).
    setupCode: { type: "string", required: false, minLength: 1, maxLength: 64 }
  }),
  mode: "patch",
  messages: AUTH_LOGIN_OAUTH_START_MESSAGES
});

const authLoginOAuthStartOutputValidator = deepFreeze({
  schema: createSchema({
    provider: { ...oauthProviderFieldDefinition, required: true },
    returnTo: { ...oauthReturnToFieldDefinition, required: true },
    url: { type: "string", required: true, minLength: 1, maxLength: 4096 }
  }),
  mode: "replace"
});

// An app's start: no redirect, since the app opens the provider in the phone's sign-in sheet itself, and the
// attempt's key, which the app holds instead of a cookie and sends back to complete.
const authLoginOAuthStartAppOutputValidator = deepFreeze({
  schema: createSchema({
    provider: { ...oauthProviderFieldDefinition, required: true },
    returnTo: { ...oauthReturnToFieldDefinition, required: true },
    url: { type: "string", required: true, minLength: 1, maxLength: 4096 },
    attempt: { type: "string", required: true, minLength: 1, maxLength: 256 }
  }),
  mode: "replace"
});

const authLoginOAuthStartCommand = deepFreeze({
  command: "auth.login.oauth.start",
  operation: {
    method: "GET",
    params: authLoginOAuthStartParamsValidator,
    query: authLoginOAuthStartQueryValidator,
    response: authLoginOAuthStartOutputValidator,
    appResponse: authLoginOAuthStartAppOutputValidator,
    messages: AUTH_LOGIN_OAUTH_START_MESSAGES,
    idempotent: true,
    invalidates: []
  }
});

export {
  authLoginOAuthStartParamsValidator,
  authLoginOAuthStartQueryValidator,
  authLoginOAuthStartOutputValidator,
  authLoginOAuthStartAppOutputValidator,
  AUTH_LOGIN_OAUTH_START_MESSAGES,
  authLoginOAuthStartCommand
};
