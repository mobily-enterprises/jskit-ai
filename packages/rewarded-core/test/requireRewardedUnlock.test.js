import assert from "node:assert/strict";
import test from "node:test";

import { requireRewardedUnlock } from "../src/server/support/requireRewardedUnlock.js";

function createRewardedService(gateState) {
  const calls = [];
  return {
    calls,
    async getCurrentState(input, options = {}) {
      calls.push({
        input,
        options
      });
      return gateState;
    }
  };
}

const REQUEST_CONTEXT = Object.freeze({
  actor: {
    id: "7"
  }
});

test("requireRewardedUnlock allows an already unlocked gate", async () => {
  const gateState = {
    gateKey: "progress-logging",
    workspaceSlug: "alpha",
    surface: "app",
    enabled: true,
    available: true,
    blocked: false,
    reason: "already-unlocked",
    unlock: {
      id: "31"
    }
  };
  const rewardedService = createRewardedService(gateState);

  const result = await requireRewardedUnlock(
    rewardedService,
    {
      gateKey: "progress-logging",
      workspaceSlug: "alpha"
    },
    {
      context: REQUEST_CONTEXT
    }
  );

  assert.equal(result, gateState);
  assert.deepEqual(rewardedService.calls[0], {
    input: {
      gateKey: "progress-logging",
      workspaceSlug: "alpha"
    },
    options: {
      context: REQUEST_CONTEXT
    }
  });
});

test("requireRewardedUnlock bypasses missing configuration by default", async () => {
  const gateState = {
    gateKey: "progress-logging",
    workspaceSlug: "alpha",
    surface: "app",
    enabled: false,
    available: false,
    blocked: false,
    reason: "rule-not-configured",
    unlock: null
  };
  const rewardedService = createRewardedService(gateState);

  const result = await requireRewardedUnlock(
    rewardedService,
    {
      gateKey: "progress-logging",
      workspaceSlug: "alpha"
    },
    {
      context: REQUEST_CONTEXT
    }
  );

  assert.equal(result, gateState);
});

test("requireRewardedUnlock can fail closed when configuration is required", async () => {
  const gateState = {
    gateKey: "progress-logging",
    workspaceSlug: "alpha",
    surface: "app",
    enabled: false,
    available: false,
    blocked: false,
    reason: "provider-not-configured",
    unlock: null
  };
  const rewardedService = createRewardedService(gateState);

  await assert.rejects(
    () => requireRewardedUnlock(
      rewardedService,
      {
        gateKey: "progress-logging",
        workspaceSlug: "alpha"
      },
      {
        context: REQUEST_CONTEXT,
        requireConfigured: true
      }
    ),
    (error) => {
      assert.equal(error.statusCode, 503);
      assert.equal(error.code, "rewarded_not_configured");
      assert.equal(error.details.rewardedGate, gateState);
      return true;
    }
  );
});

test("requireRewardedUnlock rejects when a reward is still required", async () => {
  const gateState = {
    gateKey: "progress-logging",
    workspaceSlug: "alpha",
    surface: "app",
    enabled: true,
    available: true,
    blocked: true,
    reason: "reward-required",
    unlock: null
  };
  const rewardedService = createRewardedService(gateState);

  await assert.rejects(
    () => requireRewardedUnlock(
      rewardedService,
      {
        gateKey: "progress-logging",
        workspaceSlug: "alpha"
      },
      {
        context: REQUEST_CONTEXT,
        errorMessage: "Watch a rewarded ad before logging progress."
      }
    ),
    (error) => {
      assert.equal(error.statusCode, 423);
      assert.equal(error.code, "rewarded_unlock_required");
      assert.equal(error.message, "Watch a rewarded ad before logging progress.");
      assert.equal(error.details.rewardedGate, gateState);
      return true;
    }
  );
});

test("requireRewardedUnlock rejects cooldown and daily-limit states", async () => {
  const cooldownService = createRewardedService({
    gateKey: "progress-logging",
    workspaceSlug: "alpha",
    surface: "app",
    enabled: true,
    available: false,
    blocked: false,
    reason: "cooldown-active",
    unlock: null
  });
  const dailyLimitService = createRewardedService({
    gateKey: "progress-logging",
    workspaceSlug: "alpha",
    surface: "app",
    enabled: true,
    available: false,
    blocked: false,
    reason: "daily-limit-reached",
    unlock: null
  });

  await assert.rejects(
    () => requireRewardedUnlock(
      cooldownService,
      {
        gateKey: "progress-logging",
        workspaceSlug: "alpha"
      },
      {
        context: REQUEST_CONTEXT
      }
    ),
    (error) => {
      assert.equal(error.statusCode, 423);
      assert.equal(error.code, "rewarded_cooldown_active");
      return true;
    }
  );

  await assert.rejects(
    () => requireRewardedUnlock(
      dailyLimitService,
      {
        gateKey: "progress-logging",
        workspaceSlug: "alpha"
      },
      {
        context: REQUEST_CONTEXT
      }
    ),
    (error) => {
      assert.equal(error.statusCode, 423);
      assert.equal(error.code, "rewarded_daily_limit_reached");
      return true;
    }
  );
});

test("requireRewardedUnlock fails closed when the rewarded service returns an invalid gate state", async () => {
  const rewardedService = createRewardedService({
    gateKey: "progress-logging",
    workspaceSlug: "alpha"
  });

  await assert.rejects(
    () => requireRewardedUnlock(
      rewardedService,
      {
        gateKey: "progress-logging",
        workspaceSlug: "alpha"
      },
      {
        context: REQUEST_CONTEXT
      }
    ),
    (error) => {
      assert.equal(error.message, "Rewarded gate returned an invalid state.");
      assert.equal(error.statusCode, undefined);
      assert.equal(error.code, undefined);
      return true;
    }
  );
});

test("requireRewardedUnlock fails closed when a non-blocking gate state has no explicit reason", async () => {
  const rewardedService = createRewardedService({
    gateKey: "progress-logging",
    workspaceSlug: "alpha",
    enabled: false,
    blocked: false
  });

  await assert.rejects(
    () => requireRewardedUnlock(
      rewardedService,
      {
        gateKey: "progress-logging",
        workspaceSlug: "alpha"
      },
      {
        context: REQUEST_CONTEXT
      }
    ),
    (error) => {
      assert.equal(error.message, "Rewarded gate returned an invalid state.");
      assert.equal(error.statusCode, undefined);
      assert.equal(error.code, undefined);
      return true;
    }
  );
});

test("requireRewardedUnlock refuses a blocked gate with a reason it does not know with the generic 423", async () => {
  const gateState = { gateKey: "progress-logging", enabled: true, available: true, blocked: true, reason: "ad-network-paused", unlock: null };
  await assert.rejects(requireRewardedUnlock(createRewardedService(gateState), { gateKey: "progress-logging" }, { context: REQUEST_CONTEXT }), (error) => {
    assert.deepEqual([error.status, error.code, error.message], [423, "rewarded_unlock_blocked", "Rewarded unlock is required before this action can continue."]);
    assert.equal(error.details.rewardedGate, gateState);
    return true;
  });
});

test("requireRewardedUnlock uses the caller's error code and message in place of the reason's", async () => {
  const gateState = { gateKey: "progress-logging", enabled: true, available: true, blocked: true, reason: "reward-required", unlock: null };
  const service = createRewardedService(gateState);
  await assert.rejects(requireRewardedUnlock(service, { gateKey: "progress-logging" }, { context: REQUEST_CONTEXT, errorCode: "progress.rewardRequired" }), {
    status: 423, code: "progress.rewardRequired", message: "Rewarded unlock required."
  });
  await assert.rejects(requireRewardedUnlock(service, { gateKey: "progress-logging" }, { context: REQUEST_CONTEXT, errorCode: "progress.rewardRequired", errorMessage: "Watch an ad to log progress." }), {
    status: 423, code: "progress.rewardRequired", message: "Watch an ad to log progress."
  });
});
