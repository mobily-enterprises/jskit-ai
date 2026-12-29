import { codexAuthOutputRequiresReconnect } from "./codexAccountReader.js";
import { assertCodexAuthPreflightReady } from "./codexAuthPreflight.js";
import { tailTextFile } from "./codexProcess.js";

/** @typedef {import("./codexProvider.js").CodexAppServerAgentProvider} CodexAppServerAgentProvider */

// Without an application preparing external sign-in, a provider uses Codex's native sign-in.
function prepareNativeAuth() {
  return "native";
}

function codexPlanUsage(limits) {
  if (limits?.limitId && limits.limitId !== "codex") return { status: "unavailable", windows: [], checkedAt: Date.now() };
  const windows = ["primary", "secondary"].flatMap((id) => {
    const value = limits?.[id];
    if (typeof value?.usedPercent !== "number" || !Number.isFinite(value.usedPercent) || value.usedPercent < 0) return [];
    return [{
      id,
      remainingPercent: Math.max(0, 100 - Math.min(100, value.usedPercent)),
      windowDurationMins: Number.isInteger(value.windowDurationMins) && value.windowDurationMins > 0 ? value.windowDurationMins : null,
      resetsAt: Number.isSafeInteger(value.resetsAt) && value.resetsAt > 0 ? value.resetsAt : null
    }];
  });
  return { status: windows.length ? "available" : "unavailable", windows, checkedAt: Date.now() };
}

/**
 * The provider's authentication: the runtime's sign-in checks and the account's plan usage.
 * @param {object} dependencies
 * @param {CodexAppServerAgentProvider} dependencies.provider
 */
export function createCodexProviderAuth({ provider }) {
  let planUsage = null;
  let planUsagePending = null;
  // Counts account changes, so a plan-usage read that started before one is discarded.
  let planUsageAuthGeneration = 0;

  async function preflightAuth(reason = "codex-auth-preflight", modelProviderId = "") {
    const { prepareAuth = prepareNativeAuth } = provider.options;
    if (await prepareAuth(modelProviderId) === "external") {
      await provider.assertRuntimeAuthReady(reason);
      return;
    }
    if (provider.options.modelProviderId && provider.options.modelProviderId !== "openai") {
      await provider.credentials.assertCurrent("");
      return;
    }
    await provider.assertRuntimeAuthReady(reason);
    try {
      return await assertCodexAuthPreflightReady({
        ...provider.options, codexCommand: provider.host.parameters.codexCommand, env: provider.host.parameters.env
      }, {
        execution: provider.host.execution, credentials: provider.credentials, reason
      });
    } catch (error) {
      if (error?.code === provider.credentials.reconnectRequiredCode && provider.runtime?.runtimeDir) {
        await provider.stopRuntimeAndRequireDrain(reason);
      }
      throw error;
    }
  }

  async function assertRuntimeAuthReady(reason = "codex-app-server") {
    if (provider.stale) {
      return;
    }
    const runtime = provider.runtime || {};
    let generationError = null;
    try {
      await provider.credentials.assertCurrent(runtime.authStateSignature);
    } catch (error) {
      generationError = error;
    }
    const logTail = await tailTextFile(runtime.logPath || "");
    const reconnectRequired = codexAuthOutputRequiresReconnect(logTail);
    if (!generationError && !reconnectRequired) {
      return;
    }
    await provider.stopRuntimeAndRequireDrain(reason);
    if (reconnectRequired) {
      await provider.markReconnectRequired({
        toolHomeSource: runtime.toolHomeSource || provider.options.toolHomeSource,
        observed: logTail,
        reason
      });
      throw provider.credentials.reconnectError({
        observed: logTail
      });
    }
    throw generationError;
  }

  async function markReconnectRequired({ reason = "codex-app-server", observed = "", toolHomeSource } = {}) {
    await provider.credentials.markInvalid({ reason, toolHomeSource });
    throw provider.credentials.reconnectError({ modelProviderId: provider.options.modelProviderId, observed });
  }

  async function readPlanUsage() {
    const client = provider.client;
    if (!client?.isOpen()) return { status: "unavailable", windows: [] };
    if (planUsage && Date.now() - planUsage.checkedAt < 60_000) return planUsage;
    if (planUsagePending) return planUsagePending;
    const previous = planUsage;
    const authGeneration = planUsageAuthGeneration;
    const signal = AbortSignal.timeout(10_000);
    const operation = (async () => {
      try {
        const account = await client.request("account/read", { refreshToken: false }, { signal });
        if (provider.client !== client || planUsageAuthGeneration !== authGeneration) return { status: "unavailable", windows: [] };
        if (account?.account?.type !== "chatgpt") {
          planUsage = { status: "unsupported", windows: [], checkedAt: Date.now() };
        } else {
          const result = await client.request("account/rateLimits/read", {}, { signal });
          if (provider.client !== client || planUsageAuthGeneration !== authGeneration) return { status: "unavailable", windows: [] };
          // A live event received during the read is newer than this request.
          if (planUsage === previous) planUsage = codexPlanUsage(result.rateLimitsByLimitId?.codex || result.rateLimits);
        }
        return planUsage;
      } catch {
        return { status: "unavailable", windows: [] };
      }
    })();
    planUsagePending = operation;
    try { return await operation; }
    finally { if (planUsagePending === operation) planUsagePending = null; }
  }

  // A new connection reads the account's plan usage afresh.
  function resetPlanUsage() {
    planUsage = null;
    planUsagePending = null;
  }

  // Account notifications change the plan usage the provider reports.
  function observeAccountNotification(notification) {
    if (notification.method === "account/updated") {
      planUsage = null;
      planUsageAuthGeneration += 1;
    }
    if (notification.method === "account/rateLimits/updated") {
      const limits = notification.params?.rateLimits;
      if (!limits?.limitId || limits.limitId === "codex") planUsage = codexPlanUsage(limits);
    }
  }

  return Object.freeze({
    preflightAuth,
    assertRuntimeAuthReady,
    markReconnectRequired,
    readPlanUsage,
    resetPlanUsage,
    observeAccountNotification
  });
}
