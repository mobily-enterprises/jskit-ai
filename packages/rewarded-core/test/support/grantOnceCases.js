import assert from "node:assert/strict";
import test from "node:test";
import { createTestResourceRuntime } from "@jskit-ai/resource-runtime/test";
import providerConfigsMigration from "../../migrations/rewarded_provider_configs_initial.cjs";
import rulesMigration from "../../migrations/rewarded_rules_initial.cjs";
import watchSessionsMigration from "../../migrations/rewarded_watch_sessions_initial.cjs";
import unlockReceiptsMigration from "../../migrations/rewarded_unlock_receipts_initial.cjs";
import { rewardedProviderConfigTableResource } from "../../src/shared/rewardedProviderConfigResource.js";
import { rewardedRuleTableResource } from "../../src/shared/rewardedRuleResource.js";
import { rewardedWatchSessionTableResource } from "../../src/shared/rewardedWatchSessionResource.js";
import { rewardedUnlockReceiptTableResource } from "../../src/shared/rewardedUnlockReceiptResource.js";
import { createService } from "../../src/server/service.js";

const RESOURCES = [
  rewardedProviderConfigTableResource,
  rewardedRuleTableResource,
  rewardedWatchSessionTableResource,
  rewardedUnlockReceiptTableResource
];
// The shipped migrations' ON UPDATE defaults are MySQL's; SQLite and PostgreSQL build the tables from the resources.
const MIGRATIONS = [providerConfigsMigration, rulesMigration, watchSessionsMigration, unlockReceiptsMigration];
const ROUNDS = 8;

const context = Object.freeze({ actor: { id: "7" }, scopeValues: { workspaceId: "1", userId: "7" } });

/**
 * One server's rewarded service: its own resource runtime on the shared database, as each copy of an app has.
 * @param {import("knex").Knex} knex
 * @param {boolean} createTables
 */
async function startServer(knex, createTables) {
  const runtime = await createTestResourceRuntime({ knex, createTables });
  const repositories = await runtime.own("rewarded.test", RESOURCES);
  const service = createService({
    rewardedProviderConfigsRepository: repositories.rewardedProviderConfigs,
    rewardedRulesRepository: repositories.rewardedRules,
    rewardedWatchSessionsRepository: repositories.rewardedWatchSessions,
    rewardedUnlockReceiptsRepository: repositories.rewardedUnlockReceipts,
    grantPolicy: { authorizeGrant: async () => true }
  });
  return { repositories, service };
}

/**
 * The test's database with the rewarded tables, two servers on it, a provider and a gate for each round.
 * @param {import("knex").Knex} knex
 */
async function startTwoServers(knex) {
  const mysql = String(knex.client.config.client) === "mysql2";
  for (const table of ["users", "workspaces"]) {
    await knex.schema.createTable(table, (builder) => {
      builder.bigInteger("id").unsigned().primary();
    });
  }
  await knex("users").insert({ id: 7 });
  await knex("workspaces").insert({ id: 1 });
  if (mysql) {
    for (const migration of MIGRATIONS) await migration.up(knex);
  }
  const first = await startServer(knex, !mysql);
  const second = await startServer(knex, false);
  await first.repositories.rewardedProviderConfigs.create({
    surface: "app", enabled: true, placement: "/test/rewarded", provider: "google-publisher-tag"
  }, { context });
  // A gate of each round's own, as a granted one stays unlocked for its unlockMinutes.
  await first.repositories.rewardedRules.createMany(Array.from({ length: ROUNDS }, (_, round) => ({
    gateKey: `progress-${round}`, surface: "app", enabled: true, unlockMinutes: 30, cooldownMinutes: 0,
    dailyLimit: null, title: "Log progress", description: "Grant once test"
  })), { context });
  return { first, second };
}

/**
 * Two servers granting the reward of one watch at the same moment: one receipt, and both answer with it.
 * @param {(t: import("node:test").TestContext) => Promise<import("knex").Knex>} openKnex The test's own database.
 * @param {{ skip?: string | false }} [options]
 */
function grantOnceCases(openKnex, { skip = false } = {}) {
  test("two servers granting one watch at once write one receipt and answer with it", { skip }, async (t) => {
    const knex = await openKnex(t);
    const { first, second } = await startTwoServers(knex);

    for (let round = 0; round < ROUNDS; round += 1) {
      const gate = { workspaceSlug: "alpha", gateKey: `progress-${round}` };
      const { session } = await first.service.startGate(gate, { context });
      const grant = { ...gate, sessionId: session.id };
      const results = await Promise.all([first, second].map(({ service }) => service.grantReward(grant, { context })));

      const receipts = await knex("rewarded_unlock_receipts").where({ watch_session_id: session.id }).select("id");
      assert.equal(receipts.length, 1, `round ${round}: one watch is rewarded once`);
      for (const result of results) {
        assert.equal(result.unlocked, true);
        assert.equal(result.session.status, "rewarded");
        assert.equal(String(result.unlock?.id), String(receipts[0].id), `round ${round}: both answer with the one receipt`);
      }
    }
    assert.equal((await knex("rewarded_unlock_receipts").count({ total: "*" }))[0].total * 1, ROUNDS);
  });

  test("a grant and a close of one watch at once leave it rewarded with its receipt or closed without one", { skip }, async (t) => {
    const knex = await openKnex(t);
    const { first, second } = await startTwoServers(knex);

    for (let round = 0; round < ROUNDS; round += 1) {
      const gate = { workspaceSlug: "alpha", gateKey: `progress-${round}` };
      const { session } = await first.service.startGate(gate, { context });
      const request = { ...gate, sessionId: session.id };
      const [granted, closed] = await Promise.allSettled([
        first.service.grantReward(request, { context }),
        second.service.closeSession(request, { context })
      ]);

      const stored = await knex("rewarded_watch_sessions").where({ id: session.id }).first();
      const receipts = await knex("rewarded_unlock_receipts").where({ watch_session_id: session.id }).select("id");
      assert.equal(closed.status, "fulfilled", `round ${round}: close answers`);
      if (stored.status === "rewarded") {
        assert.equal(receipts.length, 1, `round ${round}: a rewarded watch has its receipt`);
        assert.equal(granted.status, "fulfilled");
        assert.equal(closed.value.closed, false);
        const replay = await second.service.grantReward(request, { context });
        assert.equal(String(replay.unlock?.id), String(receipts[0].id), `round ${round}: a replay answers with the receipt`);
      } else {
        assert.equal(stored.status, "closed", `round ${round}: the watch is rewarded or closed`);
        assert.equal(stored.rewarded_at, null, `round ${round}: a closed watch was not rewarded`);
        assert.equal(receipts.length, 0, `round ${round}: a closed watch has no receipt`);
        assert.equal(granted.status, "rejected");
        assert.equal(granted.reason.code, "rewarded.session.closed");
        assert.equal(closed.value.closed, true);
      }
    }
  });
}

export { grantOnceCases };
