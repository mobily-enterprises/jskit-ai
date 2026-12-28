import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import { attachDeferredAuthService, createDeferredAuthService } from "../src/server/deferredAuthService.js";
import { encodeInviteTokenHash, hashInviteToken, resolveInviteTokenHash } from "../src/server/inviteTokens.js";
import {
  createMembershipIndexes,
  normalizeMembershipForAccess,
  normalizePermissions
} from "../src/server/membershipAccess.js";

test("the deferred auth service refuses use before startup and a second or invalid attach", () => {
  const handle = createDeferredAuthService();
  assert.throws(() => handle.authenticateRequest, {
    message: "Authentication service is not ready until runtime startup completes."
  });
  assert.equal("authenticateRequest" in handle, false);

  assert.throws(() => attachDeferredAuthService({}, { authenticateRequest() {} }), {
    name: "TypeError",
    message: "attachDeferredAuthService requires a deferred auth service handle."
  });
  assert.throws(() => attachDeferredAuthService(handle, "service"), {
    name: "TypeError",
    message: "attachDeferredAuthService requires an auth service object."
  });

  const service = {
    name: "local",
    whoAmI() {
      return this.name;
    }
  };
  attachDeferredAuthService(handle, service);
  assert.equal(handle.whoAmI(), "local", "a method keeps the service as this");
  assert.equal("whoAmI" in handle, true);
  assert.throws(() => attachDeferredAuthService(handle, { name: "other" }), {
    message: "Authentication service is already initialized."
  });
  assert.equal(handle.name, "local");
});

test("an invite token resolves to its hash, and an encoded hash resolves to the hash it carries", () => {
  const raw = "  raw-invite-token  ";
  const rawHash = crypto.createHash("sha256").update("raw-invite-token").digest("hex");
  assert.equal(hashInviteToken(raw), rawHash);
  assert.equal(resolveInviteTokenHash(raw), rawHash);

  const stored = "A".repeat(64);
  const encoded = encodeInviteTokenHash(` ${stored} `);
  assert.equal(encoded, `inviteh_${"a".repeat(64)}`);
  assert.equal(resolveInviteTokenHash(encoded), "a".repeat(64));

  assert.equal(encodeInviteTokenHash("not-a-sha256"), "");
  assert.equal(encodeInviteTokenHash("a".repeat(63)), "");
  assert.equal(resolveInviteTokenHash("   "), "");
  // A prefixed token whose hash is not SHA-256 is an ordinary token, hashed as given.
  const malformed = "inviteh_short";
  assert.equal(resolveInviteTokenHash(malformed), crypto.createHash("sha256").update(malformed).digest("hex"));
});

test("membership access keeps only active memberships with a role, trimmed and deduplicated permissions, and both indexes", () => {
  assert.equal(normalizeMembershipForAccess(null), null);
  assert.equal(normalizeMembershipForAccess({ roleSid: "  ", status: "active" }), null);
  assert.equal(normalizeMembershipForAccess({ roleSid: "owner", status: "pending" }), null);
  assert.equal(normalizeMembershipForAccess({ roleSid: "owner", membershipStatus: "revoked" }), null);
  assert.deepEqual(normalizeMembershipForAccess({ roleSid: " owner " }), { roleSid: "owner", status: "active" });
  assert.deepEqual(normalizeMembershipForAccess({ roleSid: "member", status: " active " }), {
    roleSid: "member",
    status: "active"
  });

  assert.deepEqual(normalizePermissions("crud.read"), []);
  assert.deepEqual(normalizePermissions([" crud.read ", "crud.read", "", null, "crud.write"]), ["crud.read", "crud.write"]);

  const acme = { id: "1", slug: "acme" };
  const beta = { id: 2, slug: " beta " };
  const nameless = { id: null, slug: "" };
  const { byId, bySlug } = createMembershipIndexes([acme, beta, nameless]);
  assert.deepEqual([...byId.entries()], [["1", acme], ["2", beta]]);
  assert.deepEqual([...bySlug.entries()], [["acme", acme], ["beta", beta]]);
});
