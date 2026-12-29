import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

export function createCodexHelperOwnershipError({ applicationName = "Application", errorPrefix = "" } = {}) {
  return function codexAppServerHelperOwnershipError(message = "", details = {}) {
    const retryable = details.retryable !== false;
    const error = new AppError(409,
      normalizeText(message) || `${applicationName} could not confirm the Codex account that runs low-cost assistant work.`,
      {
        code: `${errorPrefix}codex_helper_ownership_blocked`,
        details: { ...details, retryable },
        ...(normalizeText(message) ? {} : { messageCode: "assistant.codex.helperOwnershipBlocked", messageParams: { applicationName } })
      }
    );
    error.retryable = retryable;
    return error;
  };
}

/**
 * @param {import("./codexProvider.js").CodexAppServerAgentProvider} provider
 * @param {ReturnType<typeof createCodexHelperOwnershipError>} codexAppServerHelperOwnershipError
 */
export async function readCodexAppServerAccountIdentity(provider, codexAppServerHelperOwnershipError) {
  const runtimeInfo = await provider.currentRuntimeInfo();
  const accountIdentitySignature = normalizeText(runtimeInfo?.accountIdentitySignature);
  if (!/^sha256:[a-f0-9]{64}$/u.test(accountIdentitySignature)) {
    throw codexAppServerHelperOwnershipError(
      "The Codex provider did not return a stable selected-account identity."
    );
  }
  return accountIdentitySignature;
}

/**
 * @param {import("./codexProvider.js").CodexAppServerAgentProvider | null} provider
 * @param {string} expectedSignature
 * @param {ReturnType<typeof createCodexHelperOwnershipError>} codexAppServerHelperOwnershipError
 */
export async function assertCodexAppServerHelperAccountIdentity(provider, expectedSignature = "", codexAppServerHelperOwnershipError) {
  const expected = normalizeText(expectedSignature);
  if (!expected) {
    return;
  }
  if (!/^sha256:[a-f0-9]{64}$/u.test(expected) || !provider) {
    throw Object.assign(codexAppServerHelperOwnershipError(
      "The requested low-cost assistant account identity is invalid. Refresh the task and retry."
    ), { messageCode: "assistant.codex.helperAccountIdentityInvalid", messageParams: {} });
  }
  const actual = normalizeText((await provider.currentRuntimeInfo())?.accountIdentitySignature);
  if (actual !== expected) {
    throw Object.assign(codexAppServerHelperOwnershipError(
      "The selected Codex account changed before low-cost assistant work could run. Retry the task with the current account."
    ), { messageCode: "assistant.codex.helperAccountChangedBeforeRun", messageParams: {} });
  }
}

// Advanced host facility: applications prepare their Helper policy; this shared
// operation owns native execution-context lookup and the actual dispatch.
export async function sendPreparedCodexAppServerHelperTurn(provider, prepared, helperIsolation) {
  const turn = await provider.sendTurn(
    prepared.threadId,
    prepared.input,
    prepared.turnSettings((await helperIsolation.executionContext(provider)).cwd)
  );
  return Object.freeze({
    executionProfile: prepared.executionProfile,
    input: prepared.input,
    turn
  });
}
