import { createSchema } from "json-rest-schema";
import { deepFreeze } from "@jskit-ai/kernel/shared/support/deepFreeze";
import { AUTH_FIELD_MESSAGES, createCommandMessages } from "./authCommandValidators.js";

// What a connection that cannot send headers asks for first: a ticket for one stream (an EventSource or a WebSocket),
// or a signed link that opens one server path as the signed-in person for a few minutes (a download, an <img>).

const AUTH_CONNECTION_MESSAGES = createCommandMessages({
  fields: {
    purpose: { required: AUTH_FIELD_MESSAGES.ticketPurposeInvalid, default: AUTH_FIELD_MESSAGES.ticketPurposeInvalid },
    path: { required: AUTH_FIELD_MESSAGES.linkPathInvalid, default: AUTH_FIELD_MESSAGES.linkPathInvalid },
    to: { required: AUTH_FIELD_MESSAGES.linkPathInvalid, default: AUTH_FIELD_MESSAGES.linkPathInvalid },
    ttlSeconds: { default: AUTH_FIELD_MESSAGES.linkTtlInvalid }
  }
});

const authSessionTicketCommand = deepFreeze({
  command: "auth.session.ticket",
  operation: {
    method: "POST",
    body: deepFreeze({
      schema: createSchema({
        purpose: { type: "string", required: true, enum: ["events", "socket"] }
      }),
      mode: "create",
      messages: AUTH_CONNECTION_MESSAGES
    }),
    response: deepFreeze({
      schema: createSchema({ ticket: { type: "string", required: true, minLength: 1 } }),
      mode: "replace"
    }),
    messages: AUTH_CONNECTION_MESSAGES,
    idempotent: false,
    invalidates: []
  }
});

const authSessionLinkCommand = deepFreeze({
  command: "auth.session.link",
  operation: {
    method: "POST",
    body: deepFreeze({
      schema: createSchema({
        path: { type: "string", required: true, minLength: 1, maxLength: 2048, pattern: "^/(?![/\\\\])[^\\\\]*$" },
        ttlSeconds: { type: "integer", required: false, min: 1, max: 3600 }
      }),
      mode: "create",
      messages: AUTH_CONNECTION_MESSAGES
    }),
    response: deepFreeze({
      schema: createSchema({ url: { type: "string", required: true, minLength: 1 } }),
      mode: "replace"
    }),
    messages: AUTH_CONNECTION_MESSAGES,
    idempotent: false,
    invalidates: []
  }
});

// A frame's own session: the signed link's request goes on to `to`, a path on the server's own site.
const authSessionFrameCommand = deepFreeze({
  command: "auth.session.frame",
  operation: {
    method: "GET",
    query: deepFreeze({
      schema: createSchema({
        to: { type: "string", required: true, minLength: 1, maxLength: 2048, pattern: "^/(?![/\\\\])[^\\\\]*$" }
      }),
      mode: "patch",
      messages: AUTH_CONNECTION_MESSAGES
    }),
    messages: AUTH_CONNECTION_MESSAGES,
    idempotent: false,
    invalidates: []
  }
});

export { authSessionFrameCommand, authSessionLinkCommand, authSessionTicketCommand };
