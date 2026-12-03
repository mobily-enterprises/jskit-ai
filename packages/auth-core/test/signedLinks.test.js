import assert from "node:assert/strict";
import test from "node:test";
import { createSignedLinks } from "../src/server/lib/signedLinks.js";

test("a signed link opens its own path for its session and user until it expires, and nothing else", () => {
  let clock = 1_000_000;
  const links = createSignedLinks({ secret: "test-link-secret", now: () => clock });
  const url = links.sign({ path: "/api/invoices/7/pdf", sessionId: "ses_1", userId: "usr_1", ttlSeconds: 300 });
  const token = new URL(url, "https://app.example.com").searchParams.get("jskit_link");
  assert.match(url, /^\/api\/invoices\/7\/pdf\?jskit_link=/u);
  assert.deepEqual(links.verify(token, "/api/invoices/7/pdf"), { sessionId: "ses_1", userId: "usr_1" });
  assert.equal(links.verify(token, "/api/invoices/8/pdf"), null, "another path is refused");
  const [payload, signature] = token.split(".");
  const tampered = `${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url")), u: "usr_2" })).toString("base64url")}.${signature}`;
  assert.equal(links.verify(tampered, "/api/invoices/7/pdf"), null, "a changed user breaks the signature");
  assert.equal(createSignedLinks({ secret: "another-secret", now: () => clock }).verify(token, "/api/invoices/7/pdf"), null);
  clock += 301_000;
  assert.equal(links.verify(token, "/api/invoices/7/pdf"), null, "expired");
  const withQuery = links.sign({ path: "/api/x?y=1", sessionId: "s", userId: "u", ttlSeconds: 99999 });
  assert.equal(withQuery.includes("&jskit_link="), true);
  const queryToken = new URL(withQuery, "https://a.b").searchParams.get("jskit_link");
  assert.deepEqual(links.verify(queryToken, "/api/x?y=1"), { sessionId: "s", userId: "u" }, "the link signs its query too");
  assert.equal(links.verify(queryToken, "/api/x?y=2"), null, "a changed query is refused");
  assert.equal(links.verify(queryToken, "/api/x"), null);
  const capped = links.sign({ path: "/api/x", sessionId: "s", userId: "u", ttlSeconds: 99999 });
  const cappedPayload = JSON.parse(Buffer.from(new URL(capped, "https://a.b").searchParams.get("jskit_link").split(".")[0], "base64url"));
  assert.equal(cappedPayload.e - Math.floor(clock / 1000), 3600, "at most an hour");
  assert.throws(() => links.sign({ path: "https://evil.example/x", sessionId: "s", userId: "u" }), /server path/u);
});
