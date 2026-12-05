import { createSchema } from "json-rest-schema";
import { deepFreeze } from "@jskit-ai/kernel/shared/support/deepFreeze";
import { AUTH_FIELD_MESSAGES, createCommandMessages } from "./authCommandValidators.js";

// What a connection that cannot send headers asks for first: a ticket for one stream (an EventSource or a WebSocket),
// or a signed link that opens one server path as the signed-in person for a few minutes (a download, an <img>).

const AUTH_CONNECTION_MESSAGES = createCommandMessages({
  fields: {
    purpose: { required: AUTH_FIELD_MESSAGES.ticketPurposeInvalid, default: AUTH_FIELD_MESSAGES.ticketPurposeInvalid },
    path: { required: AUTH_FIELD_MESSAGES.linkPathInvalid, default: AUTH_FIELD_MESSAGES.linkPathInvalid },
    paths: { required: AUTH_FIELD_MESSAGES.linkPathInvalid, default: AUTH_FIELD_MESSAGES.linkPathInvalid },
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

/** The most paths one request to SESSION_LINKS signs. */
const SESSION_LINKS_MAX_PATHS = 100;
const SIGNED_PATH = { type: "string", required: true, minLength: 1, maxLength: 2048, pattern: "^/(?![/\\\\])[^\\\\]*$" };

// Many signed links at once, each path checked as SESSION_LINK checks its one; answered as each path's link.
const authSessionLinksCommand = deepFreeze({
  command: "auth.session.links",
  operation: {
    method: "POST",
    body: deepFreeze({
      schema: createSchema({
        paths: {
          type: "array",
          required: true,
          items: SIGNED_PATH,
          minItems: 1,
          maxItems: SESSION_LINKS_MAX_PATHS
        },
        ttlSeconds: { type: "integer", required: false, min: 1, max: 3600 }
      }),
      mode: "create",
      messages: AUTH_CONNECTION_MESSAGES
    }),
    response: deepFreeze({
      schema: createSchema({ urls: { type: "object", required: true, additionalProperties: true } }),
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

export { SESSION_LINKS_MAX_PATHS, authSessionFrameCommand, authSessionLinkCommand, authSessionLinksCommand, authSessionTicketCommand };
