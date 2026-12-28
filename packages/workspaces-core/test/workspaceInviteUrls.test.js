import assert from "node:assert/strict";
import test from "node:test";
import { createWorkspaceInviteUrlBuilder } from "../src/server/workspaceMembers/workspaceInviteUrls.js";

const urlFor = (appConfig, env = {}, token = "abc") => createWorkspaceInviteUrlBuilder({ appConfig, env })({ token });

test("the invitation URL's base is inviteBaseUrl, else appPublicUrl, else APP_PUBLIC_URL, else none", () => {
  const env = { APP_PUBLIC_URL: "https://env.example.test" };
  assert.equal(
    urlFor({ workspaceInvitations: { inviteBaseUrl: "https://invites.example.test" }, appPublicUrl: "https://app.example.test" }, env),
    "https://invites.example.test/invite/abc"
  );
  assert.equal(urlFor({ appPublicUrl: "https://app.example.test" }, env), "https://app.example.test/invite/abc");
  assert.equal(urlFor({}, env), "https://env.example.test/invite/abc");
  assert.equal(urlFor({}, {}), "/invite/abc");
  assert.equal(urlFor({ workspaceInvitations: "not an object", appPublicUrl: "https://app.example.test" }), "https://app.example.test/invite/abc");
});

test("a base with a trailing slash gives one slash, and a base that is not http or https gives the relative path", () => {
  assert.equal(urlFor({ appPublicUrl: "https://app.example.test/" }), "https://app.example.test/invite/abc");
  assert.equal(urlFor({ appPublicUrl: "  http://app.example.test:8080  " }), "http://app.example.test:8080/invite/abc");
  assert.equal(urlFor({ workspaceInvitations: { inviteBaseUrl: "ftp://files.example.test" } }), "/invite/abc");
  assert.equal(urlFor({ appPublicUrl: "not a url" }), "/invite/abc");
});

test("the invite path replaces :token or [token], else appends the token, and encodes it", () => {
  const withPath = (invitePath, token) => urlFor({ workspaceInvitations: { invitePath } }, {}, token);
  assert.equal(withPath("/join/:token/accept"), "/join/abc/accept");
  assert.equal(withPath("/join/[token]"), "/join/abc");
  assert.equal(withPath("/join/"), "/join/abc");
  assert.equal(withPath("/join"), "/join/abc");
  assert.equal(withPath("join/:token"), "/join/abc");
  assert.equal(withPath("   "), "/invite/abc");
  assert.equal(withPath("/join/:token", " a/b c?&= "), "/join/a%2Fb%20c%3F%26%3D");
  assert.equal(
    urlFor({ appPublicUrl: "https://app.example.test", workspaceInvitations: { invitePath: "/join/[token]" } }, {}, "x y"),
    "https://app.example.test/join/x%20y"
  );
});
