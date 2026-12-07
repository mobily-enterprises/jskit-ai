// readable-check: allow no-direct-knex - infrastructure: the OpenID provider's encrypted ID token signing keys (oidc_issuer_signing_keys), rotated and published in its JWKS

import { isDuplicateEntryError } from "@jskit-ai/database-runtime/shared/duplicateEntry";
import { isDeadlockError } from "@jskit-ai/database-runtime/shared/repositoryOptions";
import { exportJWK, generateKeyPair } from "jose";
import { HubConfigError } from "./config.js";
import { decrypt, deriveKey, encrypt, randomToken } from "./crypto.js";

const SIGNING_KEYS_TABLE = "oidc_issuer_signing_keys";
const ALGORITHM = "ES256";
/** ID tokens live one hour; a retiring key keeps verifying for that long plus one hour. */
const RETIRE_GRACE_SECONDS = 3600 + 3600;
/** The active key's `active_slot`, unique in the table (migrations/oidc_issuer_one_active_key.cjs). */
const ACTIVE_SLOT = "active";
/** Attempts at a rotation that another server's rotation beat or deadlocked before this one gives up. */
const ROTATE_ATTEMPTS = 3;

/**
 * ES256 signing keys, stored encrypted with a key derived from
 * OIDC_HUB_SECRET. The active key signs; retiring keys stay in the JWKS until
 * every token they signed has expired; retired keys leave the JWKS. The database keeps one active key: servers
 * that start on an empty table, or rotate, at the same moment cannot each make one.
 * @param {object} dependencies
 * @param {import("@jskit-ai/database-runtime/server/types").RuntimeKnex} dependencies.knex
 * @param {string} dependencies.secret OIDC_HUB_SECRET, which the keys' encryption key is derived from.
 * @param {import("./types.js").HubClock} dependencies.now
 */
function createSigningKeyStore({ knex, secret, now }) {
  const encryptionKey = deriveKey(secret, "signing-keys");
  const table = () => knex(SIGNING_KEYS_TABLE);

  /** A new active key's row, sealed with the encryption key. */
  async function newActiveKey() {
    const { privateKey } = await generateKeyPair(ALGORITHM, { extractable: true });
    const kid = `k_${randomToken(12)}`;
    const jwk = { ...(await exportJWK(privateKey)), kid, alg: ALGORITHM, use: "sig" };
    return {
      kid,
      alg: ALGORITHM,
      private_jwk_encrypted: encrypt(encryptionKey, JSON.stringify(jwk)),
      state: "active",
      active_slot: ACTIVE_SLOT,
      created_at: now(),
      retire_after: null
    };
  }

  async function retireExpired() {
    return table().where({ state: "retiring" }).andWhere("retire_after", "<=", now()).update({ state: "retired" });
  }

  /** Makes the first active key, unless one exists; another server that made it first wins. */
  async function ensureActiveKey() {
    if (await table().where({ state: "active" }).first()) return;
    try {
      await table().insert(await newActiveKey());
    } catch (error) {
      if (!isDuplicateEntryError(error, { client: knex })) throw error;
    }
  }

  /**
   * Retires the active key and makes a new one in one transaction. When another server's rotation commits first or
   * deadlocks with this one, this one rotates again, from the key that rotation made.
   */
  async function rotate() {
    const key = await newActiveKey();
    for (let attempt = 1; ; attempt += 1) {
      try {
        await knex.transaction(async (trx) => {
          await trx(SIGNING_KEYS_TABLE).where({ state: "active" }).update({
            state: "retiring",
            active_slot: null,
            retire_after: new Date(now().getTime() + RETIRE_GRACE_SECONDS * 1000)
          });
          await trx(SIGNING_KEYS_TABLE).insert(key);
        });
        return key.kid;
      } catch (error) {
        const lostRace = isDuplicateEntryError(error, { client: knex }) || isDeadlockError(error);
        if (attempt >= ROTATE_ATTEMPTS || !lostRace) throw error;
      }
    }
  }

  /** The JWKS for oidc-provider: the active key first, so it is the one that signs. */
  async function jwks() {
    await retireExpired();
    const rows = await table().whereIn("state", ["active", "retiring"]).orderBy("created_at", "desc");
    rows.sort((left, right) => (left.state === "active" ? -1 : 0) - (right.state === "active" ? -1 : 0));
    try {
      return { keys: rows.map((row) => JSON.parse(decrypt(encryptionKey, row.private_jwk_encrypted))) };
    } catch {
      throw new HubConfigError(
        "The stored signing keys were sealed with a different OIDC_HUB_SECRET. Set OIDC_HUB_SECRET back to the value they were made with."
      );
    }
  }

  async function summary() {
    return (await table().whereNot({ state: "retired" }).orderBy("created_at", "desc"))
      .map((row) => ({ kid: row.kid, state: row.state, createdAt: row.created_at, retireAfter: row.retire_after }));
  }

  /** A fingerprint of the published keys, to notice rotation by another process. */
  async function fingerprint() {
    const rows = await table().whereIn("state", ["active", "retiring"]).orderBy("kid");
    return rows.map((row) => `${row.kid}:${row.state}`).join(",");
  }

  return Object.freeze({
    ensureActiveKey,
    rotate,
    retireExpired,
    jwks,
    summary,
    fingerprint
  });
}

export { SIGNING_KEYS_TABLE, createSigningKeyStore };
