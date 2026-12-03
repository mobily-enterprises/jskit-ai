// The form bodies some auth routes take (a pass, Apple's form_post), each in a Fastify scope of its own.
const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";

/** Fastify's content-type parser for a form body: its fields as an object. */
function parseForm(_request, body, done) {
  done(null, Object.fromEntries(new URLSearchParams(String(body || ""))));
}

export { FORM_CONTENT_TYPE, parseForm };
