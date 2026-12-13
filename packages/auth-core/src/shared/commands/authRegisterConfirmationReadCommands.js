import { createSchema } from "json-rest-schema";
import { deepFreeze } from "@jskit-ai/kernel/shared/support/deepFreeze";
import {
  authEmailFieldDefinition,
  authRecoveryTokenValidator,
  AUTH_FIELD_MESSAGES,
  createCommandMessages,
  pendingRegistrationFieldDefinition
} from "./authCommandValidators.js";

// What a waiting tab or a confirmation link's page reads about a registration waiting for its email. Both are POSTs,
// so the handle and the link's code stay out of addresses and their logs.

const AUTH_REGISTER_CONFIRMATION_STATUS_MESSAGES = createCommandMessages({
  fields: {
    email: {
      required: AUTH_FIELD_MESSAGES.emailRequired,
      minLength: AUTH_FIELD_MESSAGES.emailRequired,
      pattern: AUTH_FIELD_MESSAGES.emailAddressInvalid,
      default: AUTH_FIELD_MESSAGES.emailAddressInvalid
    },
    pendingRegistration: {
      required: AUTH_FIELD_MESSAGES.pendingRegistrationRequired,
      minLength: AUTH_FIELD_MESSAGES.pendingRegistrationRequired,
      default: AUTH_FIELD_MESSAGES.pendingRegistrationRequired
    }
  }
});

const AUTH_REGISTER_CONFIRMATION_INSPECT_MESSAGES = createCommandMessages({
  fields: {
    token: {
      required: AUTH_FIELD_MESSAGES.confirmationCodeRequired,
      minLength: AUTH_FIELD_MESSAGES.confirmationCodeRequired,
      default: AUTH_FIELD_MESSAGES.confirmationCodeRequired
    }
  }
});

// "pending" while the registration this browser made still waits; "confirmed" once its email got its account;
// "expired" otherwise, and for any handle or email that is not this browser's, so nothing is told about other emails.
const registerConfirmationStatusOutputValidator = deepFreeze({
  schema: createSchema({
    ok: { type: "boolean", required: true },
    status: { type: "string", required: true, enum: ["pending", "confirmed", "expired"] }
  }),
  mode: "replace"
});

// "pending" while a registration waits for this link; "used" once its email got its account after the link was sent;
// "expired" otherwise, unknown links included. `email` is the one the link was sent to, absent for an unknown link.
const registerConfirmationInspectOutputValidator = deepFreeze({
  schema: createSchema({
    ok: { type: "boolean", required: true },
    status: { type: "string", required: true, enum: ["pending", "used", "expired"] },
    email: { ...authEmailFieldDefinition, required: false }
  }),
  mode: "replace"
});

const authRegisterConfirmationStatusCommand = deepFreeze({
  command: "auth.register.confirmation.status",
  operation: {
    method: "POST",
    body: deepFreeze({
      schema: createSchema({
        email: { ...authEmailFieldDefinition, required: true },
        pendingRegistration: { ...pendingRegistrationFieldDefinition, required: true }
      }),
      mode: "create",
      messages: AUTH_REGISTER_CONFIRMATION_STATUS_MESSAGES
    }),
    response: registerConfirmationStatusOutputValidator,
    messages: AUTH_REGISTER_CONFIRMATION_STATUS_MESSAGES,
    idempotent: true,
    invalidates: []
  }
});

const authRegisterConfirmationInspectCommand = deepFreeze({
  command: "auth.register.confirmation.inspect",
  operation: {
    method: "POST",
    body: deepFreeze({
      schema: createSchema({
        token: { ...authRecoveryTokenValidator, required: true }
      }),
      mode: "create",
      messages: AUTH_REGISTER_CONFIRMATION_INSPECT_MESSAGES
    }),
    response: registerConfirmationInspectOutputValidator,
    messages: AUTH_REGISTER_CONFIRMATION_INSPECT_MESSAGES,
    idempotent: true,
    invalidates: []
  }
});

export { authRegisterConfirmationInspectCommand, authRegisterConfirmationStatusCommand };
