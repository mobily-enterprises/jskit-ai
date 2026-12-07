// readable-check: allow no-direct-knex - infrastructure: node-oidc-provider's storage adapter, which keeps the provider's protocol models (interactions, sessions, grants, codes and tokens) in oidc_issuer_models through the library's adapter interface

import { errors } from "oidc-provider";

const MODELS_TABLE = "oidc_issuer_models";

function toDate(value) {
  if (value == null) return null;
  return value instanceof Date ? value : new Date(value);
}

function isExpired(row, now) {
  const expiresAt = toDate(row.expires_at);
  return Boolean(expiresAt && expiresAt.getTime() <= now().getTime());
}

/**
 * Persistent oidc-provider adapter: every model (sessions, interactions,
 * codes, grants, clients, registration tokens) is one row, so codes and
 * sessions survive a hub restart. The hub's own records (hub sessions and
 * settings) use the same table under their own kinds.
 * @param {object} dependencies
 * @param {import("@jskit-ai/database-runtime/server/types").RuntimeKnex} dependencies.knex
 * @param {import("./types.js").HubClock} dependencies.now
 */
function createKnexAdapterClass({ knex, now }) {
  /** Deletes the grant and every record issued under it, as oidc-provider revokes a replayed code's grant. */
  async function revokeGrant(grantId) {
    await knex(MODELS_TABLE).where({ grant_id: grantId }).orWhere({ kind: "Grant", id: grantId }).delete();
  }

  return class KnexAdapter {
    constructor(kind) {
      this.kind = kind;
    }

    async upsert(id, payload, expiresIn) {
      const row = {
        id,
        kind: this.kind,
        payload: JSON.stringify(payload),
        grant_id: payload.grantId || null,
        user_code: payload.userCode || null,
        uid: payload.uid || null,
        account_id: payload.accountId || null,
        expires_at: expiresIn ? new Date(now().getTime() + expiresIn * 1000) : null,
        consumed_at: null
      };
      await knex(MODELS_TABLE).insert(row).onConflict(["kind", "id"]).merge();
    }

    async #findWhere(where) {
      const row = await knex(MODELS_TABLE).where({ kind: this.kind, ...where }).first();
      if (!row || isExpired(row, now)) return undefined;
      const payload = JSON.parse(row.payload);
      const consumedAt = toDate(row.consumed_at);
      return consumedAt ? { ...payload, consumed: Math.floor(consumedAt.getTime() / 1000) } : payload;
    }

    find(id) {
      return this.#findWhere({ id });
    }

    findByUserCode(userCode) {
      return this.#findWhere({ user_code: userCode });
    }

    findByUid(uid) {
      return this.#findWhere({ uid });
    }

    /**
     * Marks a code or token used, once: the server whose update finds it unconsumed wins. Another server that found
     * it unconsumed at the same moment updates no row, and is refused as a later replay is: oidc-provider answers
     * invalid_grant, and the grant is revoked with every token issued from it.
     */
    async consume(id) {
      const consumed = await knex(MODELS_TABLE).where({ kind: this.kind, id }).whereNull("consumed_at").update({ consumed_at: now() });
      if (consumed) return;
      const row = await knex(MODELS_TABLE).where({ kind: this.kind, id }).first("grant_id");
      if (row?.grant_id) await revokeGrant(row.grant_id);
      throw new errors.InvalidGrant(`${this.kind} already consumed`);
    }

    async destroy(id) {
      await knex(MODELS_TABLE).where({ kind: this.kind, id }).delete();
    }

    async revokeByGrantId(grantId) {
      await knex(MODELS_TABLE).where({ grant_id: grantId }).delete();
    }
  };
}

/**
 * Deletes every short-lived record whose time is up.
 * @param {object} dependencies
 * @param {import("@jskit-ai/database-runtime/server/types").RuntimeKnex} dependencies.knex
 * @param {import("./types.js").HubClock} dependencies.now
 */
async function deleteExpiredModels({ knex, now }) {
  return knex(MODELS_TABLE).whereNotNull("expires_at").where("expires_at", "<=", now()).delete();
}

export { MODELS_TABLE, createKnexAdapterClass, deleteExpiredModels };
