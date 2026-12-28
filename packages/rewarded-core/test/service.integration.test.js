import assert from "node:assert/strict";
import test from "node:test";
import { createPackageTestKnex } from "@jskit-ai/database-runtime/server/testDatabases";
import { createTestResourceRuntime } from "@jskit-ai/resource-runtime/test";
import providerConfigsMigration from "../migrations/rewarded_provider_configs_initial.cjs";
import rulesMigration from "../migrations/rewarded_rules_initial.cjs";
import watchSessionsMigration from "../migrations/rewarded_watch_sessions_initial.cjs";
import unlockReceiptsMigration from "../migrations/rewarded_unlock_receipts_initial.cjs";
import { rewardedProviderConfigTableResource as providerConfigsResource } from "../src/shared/rewardedProviderConfigResource.js";
import { rewardedRuleTableResource as rulesResource } from "../src/shared/rewardedRuleResource.js";
import { rewardedWatchSessionTableResource as watchSessionsResource } from "../src/shared/rewardedWatchSessionResource.js";
import { rewardedUnlockReceiptTableResource as unlockReceiptsResource } from "../src/shared/rewardedUnlockReceiptResource.js";
import { createService } from "../src/server/service.js";

const RESOURCES = [
  ["rewardedProviderConfigs", providerConfigsResource, providerConfigsMigration],
  ["rewardedRules", rulesResource, rulesMigration],
  ["rewardedWatchSessions", watchSessionsResource, watchSessionsMigration],
  ["rewardedUnlockReceipts", unlockReceiptsResource, unlockReceiptsMigration]
];

function actorContext(workspaceId = "1", userId = "7", testCase = "") {
  return {
    actor: { id: userId },
    scopeValues: { workspaceId, userId },
    testCase
  };
}

// On the run's database (DB_CLIENT): a lettered copy of TEST_DB_NAME on MySQL and MariaDB, built by the shipped
// migrations; a schema of the test's own on PostgreSQL and SQLite in memory otherwise, built from the resources.
test("rewarded grants use real resources and atomic transactions", async (t) => {
  const knex = await createPackageTestKnex(t, { environment: process.env });
  const mysql = String(knex.client.config.client) === "mysql2";
  for (const table of ["users", "workspaces"]) {
    await knex.schema.createTable(table, (builder) => {
      builder.bigInteger("id").unsigned().primary();
    });
  }
  await knex("users").insert([{ id: 7 }, { id: 8 }]);
  await knex("workspaces").insert([{ id: 1 }, { id: 2 }]);

  if (mysql) {
    for (const [, , migration] of RESOURCES) {
      await migration.up(knex);
    }
  }
  // Each write of a test case reports itself from its resource's afterWrite hook, in the write's transaction.
  const transactions = new Map();
  const writes = [];
  let authorize = true;
  let failReceipt = false;
  const receiptFailure = new Error("Receipt storage hook failed");
  const owns = RESOURCES.map(([name, resource]) => ({
    resource,
    hooks: {
      async afterWrite({ operation, ids, options }) {
        const testCase = options.context?.testCase;
        if (!testCase) return;
        assert.equal(options.trx, transactions.get(testCase));
        writes.push({ testCase, operation, name });
        if (name === "rewardedUnlockReceipts" && failReceipt) {
          assert.ok(await repositories.rewardedUnlockReceipts.get(ids[0], {}, options),
            "The receipt write must occur before injecting the rollback failure.");
          throw receiptFailure;
        }
      }
    }
  }));
  // The shipped ON UPDATE defaults are MySQL-specific; SQLite builds the tables from the resource schemas.
  const runtime = await createTestResourceRuntime({ knex, createTables: !mysql });
  const repositories = await runtime.own("rewarded.test", owns);

  const context = actorContext();
  const provider = await repositories.rewardedProviderConfigs.create({
    surface: "app", enabled: true, placement: "/test/rewarded", provider: "google-publisher-tag"
  }, { context });
  await repositories.rewardedRules.create({
    gateKey: "progress", surface: "app", enabled: true,
    unlockMinutes: 30, cooldownMinutes: 0, dailyLimit: null,
    title: "Log progress", description: "Rewarded workflow test"
  }, { context });

  const service = createService({
    rewardedProviderConfigsRepository: repositories.rewardedProviderConfigs,
    rewardedRulesRepository: repositories.rewardedRules,
    rewardedWatchSessionsRepository: repositories.rewardedWatchSessions,
    rewardedUnlockReceiptsRepository: repositories.rewardedUnlockReceipts,
    grantPolicy: {
      async authorizeGrant({ session, context: grantContext, options }) {
        transactions.set(grantContext.testCase, options.trx);
        const stored = await repositories.rewardedWatchSessions.get(session.id, {}, options);
        assert.equal(stored.id, session.id);
        assert.equal(writes.some((entry) => entry.testCase === grantContext.testCase), false);
        return authorize;
      }
    }
  });
  const gate = { workspaceSlug: "alpha", gateKey: "progress" };
  let successfulSession;

  await t.test("grant commits the session and receipt with one shared hook transaction", async () => {
    const started = await service.startGate(gate, { context });
    successfulSession = started.session.id;
    assert.equal(started.session.providerConfigId, provider.id);
    const result = await service.grantReward({ ...gate, sessionId: successfulSession }, {
      context: actorContext("1", "7", "success")
    });
    assert.equal(result.unlocked, true);
    assert.equal(result.session.status, "rewarded");
    assert.equal(result.unlock.watchSessionId, successfulSession);
    assert.equal(result.unlock.providerConfigId, provider.id);
    assert.ok(Date.parse(result.unlock.unlockedUntil) > Date.parse(result.unlock.grantedAt));
    assert.deepEqual(writes.filter((entry) => entry.testCase === "success").map(({ operation, name }) => [operation, name]), [
      ["patch", "rewardedWatchSessions"],
      ["create", "rewardedUnlockReceipts"]
    ]);
    assert.equal(transactions.get("success").isCompleted(), true);
    assert.equal((await knex("rewarded_watch_sessions").where({ id: successfulSession }).first()).status, "rewarded");
    assert.equal((await knex("rewarded_unlock_receipts").where({ watch_session_id: successfulSession }).select()).length, 1);
    assert.equal((await service.getCurrentState(gate, { context })).reason, "already-unlocked");
  });

  await t.test("replaying a grant returns its existing receipt without another write", async () => {
    const before = await knex("rewarded_unlock_receipts").where({ watch_session_id: successfulSession }).first();
    const replay = await service.grantReward({ ...gate, sessionId: successfulSession }, {
      context: actorContext("1", "7", "replay")
    });
    assert.equal(replay.unlock.id, String(before.id));
    assert.equal((await knex("rewarded_unlock_receipts").select()).length, 1);
    assert.deepEqual(writes.filter((entry) => entry.testCase === "replay"), []);
  });

  await t.test("another user or workspace cannot grant or discover the owner's unlock", async () => {
    for (const [workspaceId, userId] of [["1", "8"], ["2", "7"]]) {
      const scopedContext = actorContext(workspaceId, userId, `denied-${workspaceId}-${userId}`);
      await assert.rejects(service.grantReward({ ...gate, sessionId: successfulSession }, {
        context: scopedContext
      }), { statusCode: 404, code: "rewarded.session.notFound" });
      assert.equal(transactions.has(scopedContext.testCase), false, "Ownership denial must precede grant authorization.");
      assert.equal((await repositories.rewardedUnlockReceipts.query({ page: { size: 10 } }, { context: scopedContext })).records.length, 0);
    }
    assert.equal((await knex("rewarded_unlock_receipts").select()).length, 1);
  });

  await t.test("a receipt failure rolls back both persisted writes and allows a clean retry", async () => {
    const session = await repositories.rewardedWatchSessions.create({
      gateKey: "progress", providerConfigId: provider.id, status: "started",
      startedAt: new Date().toISOString()
    }, { context });
    const grant = { ...gate, sessionId: session.id };
    authorize = false;
    // The transaction rolls back, and the work's own refusal reaches the caller.
    await assert.rejects(service.grantReward(grant, { context: actorContext("1", "7", "unauthorized") }), {
      statusCode: 403, code: "rewarded.session.grantNotAuthorized"
    });
    assert.equal((await knex("rewarded_watch_sessions").where({ id: session.id }).first()).status, "started");
    authorize = true;
    failReceipt = true;
    // The rows below prove the rollback; the hook's own failure reaches the caller.
    await assert.rejects(service.grantReward(grant, { context: actorContext("1", "7", "rollback") }), /Receipt storage hook failed/u);
    const stored = await knex("rewarded_watch_sessions").where({ id: session.id }).first();
    assert.equal(stored.status, "started");
    assert.equal(stored.rewarded_at, null);
    assert.equal(stored.completed_at, null);
    assert.equal((await knex("rewarded_unlock_receipts").where({ watch_session_id: session.id }).select()).length, 0);
    assert.deepEqual(writes.filter((entry) => entry.testCase === "rollback").map(({ operation, name }) => [operation, name]), [
      ["patch", "rewardedWatchSessions"],
      ["create", "rewardedUnlockReceipts"]
    ]);
    assert.equal(transactions.get("rollback").isCompleted(), true);
    failReceipt = false;
    const retry = await service.grantReward(grant, { context: actorContext("1", "7", "retry") });
    assert.equal(retry.session.status, "rewarded");
    assert.equal((await knex("rewarded_unlock_receipts").where({ watch_session_id: session.id }).select()).length, 1);
  });

  await t.test("an unlock granted before 25 newer, expired receipts still unlocks the gate", async () => {
    await repositories.rewardedRules.create({
      gateKey: "long", surface: "app", enabled: true,
      unlockMinutes: 30, cooldownMinutes: 0, dailyLimit: null,
      title: "Long", description: "Long unlock test"
    }, { context });
    const hourAgo = new Date(Date.now() - 3600000);
    const unlocking = await repositories.rewardedUnlockReceipts.create({
      gateKey: "long", grantedAt: new Date(hourAgo.getTime() - 60000).toISOString(),
      unlockedUntil: new Date(Date.now() + 86400000).toISOString()
    }, { context });
    await repositories.rewardedUnlockReceipts.createMany(Array.from({ length: 25 }, (_, index) => ({
      gateKey: "long", grantedAt: new Date(hourAgo.getTime() + index * 1000).toISOString(), unlockedUntil: hourAgo.toISOString()
    })), { context });

    const state = await service.getCurrentState({ workspaceSlug: "alpha", gateKey: "long" }, { context });
    assert.equal(state.reason, "already-unlocked");
    assert.equal(String(state.unlock.id), String(unlocking.id));
  });

  await t.test("a daily limit above one page of receipts is counted exactly and reached", async () => {
    await repositories.rewardedRules.create({
      gateKey: "daily", surface: "app", enabled: true,
      unlockMinutes: 30, cooldownMinutes: 0, dailyLimit: 120,
      title: "Daily", description: "Daily limit test"
    }, { context });
    const dayStart = new Date(new Date().setUTCHours(0, 0, 0, 0));
    // Expired receipts: today's count against the limit, yesterday's and another user's do not.
    const receipts = (count, grantedAt) => Array.from({ length: count }, () => ({
      gateKey: "daily", grantedAt: grantedAt.toISOString(), unlockedUntil: dayStart.toISOString()
    }));
    await repositories.rewardedUnlockReceipts.createMany(receipts(119, dayStart), { context });
    await repositories.rewardedUnlockReceipts.createMany(receipts(5, new Date(dayStart.getTime() - 3600000)), { context });
    await repositories.rewardedUnlockReceipts.createMany(receipts(5, dayStart), { context: actorContext("1", "8") });
    const dailyGate = { workspaceSlug: "alpha", gateKey: "daily" };

    const open = await service.getCurrentState(dailyGate, { context });
    assert.equal(open.reason, "reward-required");
    assert.equal(open.dailyLimitRemaining, 1);
    await repositories.rewardedUnlockReceipts.create(receipts(1, dayStart)[0], { context });
    const reached = await service.getCurrentState(dailyGate, { context });
    assert.equal(reached.reason, "daily-limit-reached");
    assert.equal(reached.dailyLimitRemaining, 0);
  });

  await t.test("start on an unlocked gate answers no session and stores none", async () => {
    const before = (await knex("rewarded_watch_sessions").select("id")).length;
    const started = await service.startGate(gate, { context });
    assert.equal(started.reason, "already-unlocked");
    assert.equal(started.session, null);
    assert.equal((await knex("rewarded_watch_sessions").select("id")).length, before);
  });

  await t.test("the gate is the action context's workspace's, whatever workspaceSlug names", async () => {
    const other = await service.getCurrentState({ workspaceSlug: "other", gateKey: "progress" }, { context });
    assert.equal(other.reason, "already-unlocked");
    assert.equal(other.workspaceSlug, "other");
    const secondWorkspace = await service.getCurrentState(gate, { context: actorContext("2", "7") });
    assert.equal(secondWorkspace.reason, "rule-not-configured");
  });

  await t.test("a daily limit of one refuses the second of two watches started while blocked", async () => {
    await repositories.rewardedRules.create({
      gateKey: "once-a-day", surface: "app", enabled: true,
      unlockMinutes: 30, cooldownMinutes: 0, dailyLimit: 1,
      title: "Once a day", description: "Daily limit at grant test"
    }, { context });
    const onceGate = { workspaceSlug: "alpha", gateKey: "once-a-day" };
    const first = await service.startGate(onceGate, { context });
    const second = await service.startGate(onceGate, { context });
    assert.ok(first.session && second.session);
    await service.grantReward({ ...onceGate, sessionId: first.session.id }, { context });
    await assert.rejects(service.grantReward({ ...onceGate, sessionId: second.session.id }, { context }), {
      statusCode: 409, code: "rewarded.session.dailyLimitReached"
    });
    assert.equal((await knex("rewarded_unlock_receipts").where({ gate_key: "once-a-day" }).select("id")).length, 1);
    assert.equal((await knex("rewarded_watch_sessions").where({ id: second.session.id }).first()).status, "started");
  });

  await t.test("a cooldown refuses a watch started before it began", async () => {
    await repositories.rewardedRules.create({
      gateKey: "cooling", surface: "app", enabled: true,
      unlockMinutes: 0, cooldownMinutes: 60, dailyLimit: null,
      title: "Cooling", description: "Cooldown at grant test"
    }, { context });
    const coolingGate = { workspaceSlug: "alpha", gateKey: "cooling" };
    const first = await service.startGate(coolingGate, { context });
    const second = await service.startGate(coolingGate, { context });
    await service.grantReward({ ...coolingGate, sessionId: first.session.id }, { context });
    await assert.rejects(service.grantReward({ ...coolingGate, sessionId: second.session.id }, { context }), {
      statusCode: 409, code: "rewarded.session.cooldownActive"
    });
    assert.equal((await knex("rewarded_unlock_receipts").where({ gate_key: "cooling" }).select("id")).length, 1);
  });

  await t.test("an expired receipt inside the cooldown cools the gate down until the cooldown ends", async () => {
    await repositories.rewardedRules.create({
      gateKey: "cooldown", surface: "app", enabled: true,
      unlockMinutes: 5, cooldownMinutes: 60, dailyLimit: 3,
      title: "Cooldown", description: "Cooldown state test"
    }, { context });
    // Whole seconds, as MySQL stores them.
    const now = Math.floor(Date.now() / 1000) * 1000;
    // Ten minutes ago, or the start of the UTC day when that was yesterday, so the receipt counts today.
    const grantedAt = new Date(Math.max(now - 600000, new Date(now).setUTCHours(0, 0, 0, 0)));
    await repositories.rewardedUnlockReceipts.create({
      gateKey: "cooldown", grantedAt: grantedAt.toISOString(), unlockedUntil: new Date(now - 1000).toISOString()
    }, { context });

    const state = await service.getCurrentState({ workspaceSlug: "alpha", gateKey: "cooldown" }, { context });
    assert.equal(state.reason, "cooldown-active");
    assert.equal(state.blocked, false);
    assert.equal(state.cooldownUntil, new Date(grantedAt.getTime() + 3600000).toISOString());
    assert.equal(state.dailyLimitRemaining, 2);
  });

  await t.test("an unlocked gate reports the receipts left today, not the rule's limit", async () => {
    await repositories.rewardedRules.create({
      gateKey: "remaining", surface: "app", enabled: true,
      unlockMinutes: 30, cooldownMinutes: 0, dailyLimit: 3,
      title: "Remaining", description: "Remaining count test"
    }, { context });
    const now = Date.now();
    const dayStart = new Date(new Date(now).setUTCHours(0, 0, 0, 0));
    await repositories.rewardedUnlockReceipts.createMany([
      { gateKey: "remaining", grantedAt: dayStart.toISOString(), unlockedUntil: dayStart.toISOString() },
      { gateKey: "remaining", grantedAt: new Date(now).toISOString(), unlockedUntil: new Date(now + 3600000).toISOString() }
    ], { context });

    const state = await service.getCurrentState({ workspaceSlug: "alpha", gateKey: "remaining" }, { context });
    assert.equal(state.reason, "already-unlocked");
    assert.equal(state.dailyLimitRemaining, 1);
  });

  await t.test("close closes the owner's started watch, which then cannot be granted", async () => {
    await repositories.rewardedRules.create({
      gateKey: "closing", surface: "app", enabled: true,
      unlockMinutes: 30, cooldownMinutes: 0, dailyLimit: null,
      title: "Closing", description: "Close test"
    }, { context });
    const closingGate = { workspaceSlug: "alpha", gateKey: "closing" };
    const { session } = await service.startGate(closingGate, { context });
    for (const [workspaceId, userId] of [["1", "8"], ["2", "7"]]) {
      await assert.rejects(service.closeSession({ ...closingGate, sessionId: session.id }, {
        context: actorContext(workspaceId, userId)
      }), { statusCode: 404, code: "rewarded.session.notFound" });
    }
    assert.equal((await knex("rewarded_watch_sessions").where({ id: session.id }).first()).status, "started");

    const result = await service.closeSession({ ...closingGate, sessionId: session.id }, { context });
    assert.equal(result.closed, true);
    assert.equal(result.gateKey, "closing");
    assert.equal(result.session.status, "closed");
    assert.ok(Date.parse(result.session.closedAt) > 0);
    assert.equal((await knex("rewarded_watch_sessions").where({ id: session.id }).first()).status, "closed");
    await assert.rejects(service.grantReward({ ...closingGate, sessionId: session.id }, { context }), {
      statusCode: 409, code: "rewarded.session.closed"
    });
  });

  await t.test("close leaves a rewarded watch rewarded", async () => {
    const result = await service.closeSession({ ...gate, sessionId: successfulSession }, { context });
    assert.equal(result.closed, false);
    assert.equal(result.reason, "already-rewarded");
    assert.equal(result.session.status, "rewarded");
    assert.equal((await knex("rewarded_watch_sessions").where({ id: successfulSession }).first()).status, "rewarded");
  });

  await t.test("a grant of a rewarded watch that was later marked closed answers with its receipt", async () => {
    const now = new Date().toISOString();
    const session = await repositories.rewardedWatchSessions.create({
      gateKey: "closing", providerConfigId: provider.id, status: "closed",
      startedAt: now, rewardedAt: now, completedAt: now, closedAt: now
    }, { context });
    const receipt = await repositories.rewardedUnlockReceipts.create({
      gateKey: "closing", watchSessionId: session.id, grantedAt: now, unlockedUntil: now
    }, { context });
    const replay = await service.grantReward({ workspaceSlug: "alpha", gateKey: "closing", sessionId: session.id }, { context });
    assert.equal(replay.unlocked, true);
    assert.equal(String(replay.unlock.id), String(receipt.id));
  });
  await t.test("a gate whose workspace has a rule but no enabled provider is off, and starts no watch", async () => {
    const otherWorkspace = actorContext("2", "7");
    await repositories.rewardedRules.create({
      gateKey: "unprovided", surface: "app", enabled: true,
      unlockMinutes: 30, cooldownMinutes: 0, dailyLimit: null,
      title: "Unprovided", description: "No provider test"
    }, { context: otherWorkspace });
    await repositories.rewardedProviderConfigs.create({
      surface: "app", enabled: false, placement: "/test/off", provider: "google-publisher-tag"
    }, { context: otherWorkspace });
    const unprovidedGate = { workspaceSlug: "beta", gateKey: "unprovided" };
    const state = await service.getCurrentState(unprovidedGate, { context: otherWorkspace });
    assert.deepEqual([state.reason, state.enabled, state.available, state.blocked, state.providerConfig, state.rule.gateKey],
      ["provider-not-configured", false, false, false, null, "unprovided"]);
    const sessionsBefore = (await knex("rewarded_watch_sessions").select("id")).length;
    const started = await service.startGate(unprovidedGate, { context: otherWorkspace });
    assert.deepEqual([started.reason, started.session], ["provider-not-configured", null]);
    assert.equal((await knex("rewarded_watch_sessions").select("id")).length, sessionsBefore);
  });

  await t.test("a watch whose rule was disabled after it started is refused, and no receipt is written", async () => {
    const rule = await repositories.rewardedRules.create({
      gateKey: "withdrawn", surface: "app", enabled: true,
      unlockMinutes: 30, cooldownMinutes: 0, dailyLimit: null,
      title: "Withdrawn", description: "Rule disabled test"
    }, { context });
    const withdrawnGate = { workspaceSlug: "alpha", gateKey: "withdrawn" };
    const { session } = await service.startGate(withdrawnGate, { context });
    await repositories.rewardedRules.patch(rule.id, { enabled: false }, { context });
    await assert.rejects(service.grantReward({ ...withdrawnGate, sessionId: session.id }, { context }), {
      statusCode: 409, code: "rewarded.session.ruleMissing", message: "No rewarded rule is configured for this session."
    });
    assert.equal((await knex("rewarded_unlock_receipts").where({ gate_key: "withdrawn" }).select("id")).length, 0);
    assert.equal((await knex("rewarded_watch_sessions").where({ id: session.id }).first()).status, "started");
  });

  await t.test("reading a gate's state takes the same queries at a few receipts and at many", async () => {
    await repositories.rewardedRules.create({
      gateKey: "counted", surface: "app", enabled: true,
      unlockMinutes: 30, cooldownMinutes: 0, dailyLimit: 500,
      title: "Counted", description: "Query count test"
    }, { context });
    const countedGate = { workspaceSlug: "alpha", gateKey: "counted" };
    const dayStart = new Date(new Date().setUTCHours(0, 0, 0, 0));
    // Expired receipts granted today: each counts against the daily limit and unlocks nothing.
    const receipts = (count) => Array.from({ length: count }, () => ({
      gateKey: "counted", grantedAt: dayStart.toISOString(), unlockedUntil: dayStart.toISOString()
    }));
    async function readCounted() {
      const statements = [];
      const record = ({ sql }) => statements.push(sql);
      knex.on("query", record);
      try {
        return { state: await service.getCurrentState(countedGate, { context }), statements };
      } finally {
        knex.off("query", record);
      }
    }
    await repositories.rewardedUnlockReceipts.createMany(receipts(3), { context });
    const few = await readCounted();
    await repositories.rewardedUnlockReceipts.createMany(receipts(300), { context });
    const many = await readCounted();
    assert.deepEqual([few.state.reason, few.state.dailyLimitRemaining], ["reward-required", 497]);
    assert.deepEqual([many.state.reason, many.state.dailyLimitRemaining], ["reward-required", 197]);
    assert.equal(many.statements.length, few.statements.length, many.statements.join("\n"));
  });
});
