import assert from "node:assert/strict";
import test from "node:test";
import {
  NDJSON_CONTENT_TYPE,
  endNdjson,
  mapStreamError,
  setNdjsonHeaders,
  writeNdjson
} from "../src/server/lib/ndjson.js";

function fakeReply({ raw = true } = {}) {
  const headers = {};
  const rawHeaders = {};
  const written = [];
  const reply = {
    headers,
    rawHeaders,
    written,
    ends: 0,
    header(name, value) { headers[name] = value; }
  };
  if (raw) {
    reply.raw = {
      writableEnded: false,
      setHeader(name, value) { rawHeaders[name] = value; },
      write(body) { written.push(body); },
      end() { reply.ends += 1; this.writableEnded = true; }
    };
  }
  return reply;
}

test("a refused 4xx stream keeps its own message, code, params and message code", () => {
  assert.deepEqual({ ...mapStreamError({
    status: 409,
    code: "assistant_turn_busy",
    message: "A turn is already running.",
    params: { conversationId: "c1" },
    messageCode: "assistant.turn.busy",
    messageParams: { count: 2 }
  }) }, {
    code: "assistant_turn_busy",
    message: "A turn is already running.",
    status: 409,
    params: { conversationId: "c1" },
    messageCode: "assistant.turn.busy",
    messageParams: { count: 2 }
  });
});

test("a 4xx with a message and no message code sends the message for the client to show", () => {
  assert.deepEqual({ ...mapStreamError({ statusCode: 422, message: "Bad input.", params: ["not", "a", "record"] }) }, {
    code: "assistant_stream_failed",
    message: "Bad input.",
    status: 422,
    params: {}
  });
});

test("a 4xx with no message names the generic request refusal", () => {
  assert.deepEqual({ ...mapStreamError({ status: 400, code: "  " }) }, {
    code: "assistant_stream_failed",
    message: "Request failed.",
    status: 400,
    params: {},
    messageCode: "assistant.stream.requestFailed",
    messageParams: {}
  });
});

test("a 5xx hides its message, params and message code behind the stream failure", () => {
  assert.deepEqual({ ...mapStreamError({
    status: 503,
    code: "provider_down",
    message: "secret upstream detail",
    params: { host: "internal" },
    messageCode: "assistant.provider.secret"
  }) }, {
    code: "provider_down",
    message: "Assistant stream failed.",
    status: 503,
    params: {},
    messageCode: "assistant.stream.failed",
    messageParams: {}
  });
});

test("a status outside 400 to 599, or none, becomes a hidden 500", () => {
  for (const error of [{ status: 302, message: "Moved" }, { status: 600, message: "Odd" }, { status: 404.5, message: "Half" }, new Error("thrown")]) {
    const mapped = mapStreamError(error);
    assert.equal(mapped.status, 500, JSON.stringify(error));
    assert.equal(mapped.message, "Assistant stream failed.");
    assert.equal(mapped.messageCode, "assistant.stream.failed");
  }
  assert.equal(Object.isFrozen(mapStreamError(null)), true);
});

test("the stream headers are set on the reply and on its raw response", () => {
  const reply = fakeReply();
  setNdjsonHeaders(reply);
  const expected = {
    "Content-Type": NDJSON_CONTENT_TYPE,
    "Cache-Control": "no-cache",
    "X-Accel-Buffering": "no"
  };
  assert.equal(NDJSON_CONTENT_TYPE, "application/x-ndjson; charset=utf-8");
  assert.deepEqual(reply.headers, expected);
  assert.deepEqual(reply.rawHeaders, expected);

  const withoutRaw = fakeReply({ raw: false });
  setNdjsonHeaders(withoutRaw);
  assert.deepEqual(withoutRaw.headers, expected);
});

test("each payload is one JSON line, and the stream ends once", () => {
  const reply = fakeReply();
  writeNdjson(reply, { type: "delta", text: "a\nb" });
  writeNdjson(reply);
  assert.deepEqual(reply.written, ["{\"type\":\"delta\",\"text\":\"a\\nb\"}\n", "{}\n"]);
  endNdjson(reply);
  endNdjson(reply);
  assert.equal(reply.ends, 1);
  endNdjson(null);
  endNdjson(fakeReply({ raw: false }));
});
