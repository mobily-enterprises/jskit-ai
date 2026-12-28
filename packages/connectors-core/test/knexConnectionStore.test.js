import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { createCredentialProtection } from "../src/server/storage.js";

test("credential protection binds ciphertext to its record and supports key rotation", async () => {
  const oldKey = randomBytes(32);
  const nextKey = randomBytes(32);
  const old = createCredentialProtection({ keys: { old: oldKey }, activeKeyId: "old" });
  const current = createCredentialProtection({ keys: { old: oldKey, current: nextKey }, activeKeyId: "current" });
  const value = { accessToken: "a-secret-access-token", refreshToken: "a-secret-refresh-token" };
  const ciphertext = await old.seal(value, "account-1");
  assert.equal(ciphertext.includes(value.accessToken), false);
  assert.deepEqual(await current.open(ciphertext, "account-1"), value);
  await assert.rejects(current.open(ciphertext, "account-2"), { code: "connector_credentials_unavailable" });
  const parts = ciphertext.split(".");
  parts[3] = `${parts[3][0] === "A" ? "B" : "A"}${parts[3].slice(1)}`;
  await assert.rejects(current.open(parts.join("."), "account-1"), { code: "connector_credentials_unavailable" });
  const rotated = await current.seal(value, "account-1");
  await assert.rejects(old.open(rotated, "account-1"), { code: "connector_credentials_unavailable" });
});

test("credential protection refuses a key that is not 32 bytes and an active key ID it does not hold", () => {
  const refusal = { name: "TypeError", message: "Credential protection requires named 32-byte keys and an active key ID." };
  assert.throws(() => createCredentialProtection({ keys: { short: randomBytes(16) }, activeKeyId: "short" }), refusal);
  assert.throws(() => createCredentialProtection({ keys: { current: randomBytes(32), short: randomBytes(31) }, activeKeyId: "current" }), refusal);
  assert.throws(() => createCredentialProtection({ keys: { current: randomBytes(32) }, activeKeyId: "missing" }), refusal);
});
