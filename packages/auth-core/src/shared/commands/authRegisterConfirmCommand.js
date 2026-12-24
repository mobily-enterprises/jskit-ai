import { createSchema } from "json-rest-schema";
import { deepFreeze } from "@jskit-ai/kernel/shared/support/deepFreeze";
import {
  authEmailFieldDefinition,
  authLoginPasswordFieldDefinition,
  authRecoveryTokenValidator,
  AUTH_FIELD_MESSAGES,
  confirmationCodeFieldDefinition,
  createCommandMessages,
  pendingRegistrationFieldDefinition,
  registerConfirmOutputValidator
} from "./authCommandValidators.js";

const AUTH_REGISTER_CONFIRM_MESSAGES = createCommandMessages({
  fields: {
    token: {
      required: AUTH_FIELD_MESSAGES.confirmationCodeRequired,
      minLength: AUTH_FIELD_MESSAGES.confirmationCodeRequired,
      default: AUTH_FIELD_MESSAGES.confirmationCodeRequired
    },
    password: {
      required: AUTH_FIELD_MESSAGES.passwordRequired,
      minLength: AUTH_FIELD_MESSAGES.passwordRequired,
      default: AUTH_FIELD_MESSAGES.passwordRequired
    },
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
    },
    code: {
      required: AUTH_FIELD_MESSAGES.confirmationCodeRequired,
      minLength: AUTH_FIELD_MESSAGES.confirmationCodeRequired,
      default: AUTH_FIELD_MESSAGES.confirmationCodeRequired
    }
  }
});

// A registration's confirmation, which creates the account and signs the person in, in one of two shapes. The code
// from its link (`token`) with the password the registration was made with: the link proves the email, the password
// that the registration is the confirming person's own. Or the 8-character code its email carries (`code`,
// confirmationCode.js) with the email and the pending-registration handle the register answer gave the browser that
// registered: the code proves the email, the handle the registration. Which fields a shape needs is the confirm
// action's checkInput: the schema has no "one of".
const authRegisterConfirmBodyValidator = deepFreeze({
  schema: createSchema({
    token: { ...authRecoveryTokenValidator, required: false },
    password: { ...authLoginPasswordFieldDefinition, required: false },
    email: { ...authEmailFieldDefinition, required: false },
    pendingRegistration: { ...pendingRegistrationFieldDefinition, required: false },
    code: { ...confirmationCodeFieldDefinition, required: false }
  }),
  mode: "create",
  messages: AUTH_REGISTER_CONFIRM_MESSAGES
});

const authRegisterConfirmCommand = deepFreeze({
  command: "auth.register.confirm",
  operation: {
    method: "POST",
    body: authRegisterConfirmBodyValidator,
    response: registerConfirmOutputValidator,
    messages: AUTH_REGISTER_CONFIRM_MESSAGES,
    idempotent: false,
    invalidates: ["auth.session.read"]
  }
});

export { authRegisterConfirmBodyValidator, AUTH_REGISTER_CONFIRM_MESSAGES, authRegisterConfirmCommand };
