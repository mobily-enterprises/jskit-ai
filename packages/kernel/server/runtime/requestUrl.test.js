import assert from "node:assert/strict";
import test from "node:test";
import { resolveClientIpAddress, safePathnameFromRequest, safeRequestUrl } from "./requestUrl.js";

test("safeRequestUrl reads the raw URL, then the request's, against localhost", () => {
  assert.equal(safeRequestUrl({ raw: { url: "/raw/path?tab=1" }, url: "/fastify/path" }).href, "http://localhost/raw/path?tab=1");
  assert.equal(safeRequestUrl({ url: "/fastify/path?x=2" }).href, "http://localhost/fastify/path?x=2");
  assert.equal(safePathnameFromRequest({ url: "/books/12?edit=1" }), "/books/12");
});

test("a request without a URL, or with one that does not parse, falls back to /", () => {
  for (const request of [undefined, null, {}, { raw: {} }, { url: "" }, { url: "http://[bad" }, { raw: { url: "https://:80" } }]) {
    assert.equal(safeRequestUrl(request).href, "http://localhost/", JSON.stringify(request));
    assert.equal(safePathnameFromRequest(request), "/", JSON.stringify(request));
  }
});

test("resolveClientIpAddress takes request.ip, then the socket's address, then answers unknown", () => {
  const socket = { remoteAddress: "10.0.0.7" };
  assert.equal(resolveClientIpAddress({ ip: " 203.0.113.5 ", socket }), "203.0.113.5");
  assert.equal(resolveClientIpAddress({ ip: "", socket }), "10.0.0.7");
  assert.equal(resolveClientIpAddress({ ip: "  ", raw: { socket: { remoteAddress: "10.0.0.8" } } }), "10.0.0.8");
  assert.equal(resolveClientIpAddress({ socket: { remoteAddress: "" }, raw: { socket } }), "10.0.0.7");
  for (const request of [undefined, {}, { ip: "", socket: { remoteAddress: " " } }]) {
    assert.equal(resolveClientIpAddress(request), "unknown", JSON.stringify(request));
  }
});
