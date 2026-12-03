import { codexAppServerTurnStatusIsComplete, codexAppServerTurnStatusIsProviderFailure, codexAppServerThreadStatus, codexAppServerReadThreadStatus, codexAppServerTurnCanAdoptSuccessor, codexAppServerInterruptFailure, codexAppServerInterruptUnavailableResponse, codexAppServerFrozenTurnInterruptResponse } from "./codexTurnState.js";
import { codexAppServerRequestIsInvalid } from "./codexProviderThreads.js";
import { codexAppServerThreadTurnId } from "./codexThreadSnapshot.js";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

/**
 * The person's Stop of a running turn, including its preflight and bounded successor races. The journal, recovery and
 * status owners keep their state.
 * @param {object} dependencies
 * @param {import("./codexRunJournal.js").CodexRunJournal} dependencies.journal
 * @param {import("./codexResultSettlement.js").CodexResultSettlement} dependencies.settlement
 * @param {import("./codexTurnRecovery.js").CodexTurnRecovery} dependencies.recovery
 * @param {import("./codexThreadStatus.js").CodexThreadStatus} dependencies.threadStatus
 * @param {import("./codexTurn.js").CodexDebugError} dependencies.debugError
 * @param {import("./codexTurn.js").CodexDebugLog} dependencies.debugLog
 * @param {string} dependencies.errorPrefix
 * @param {string} dependencies.interruptFailedCode
 * @param {import("./codexTurn.js").CodexTurnOutcomes} dependencies.turnOutcomes
 * @param {import("./codexTurn.js").CodexTurnStateReader} dependencies.turnState
 */
export function createCodexTurnControl({
  journal,
  settlement,
  recovery,
  threadStatus,
  debugError,
  debugLog,
  errorPrefix,
  interruptFailedCode,
  turnOutcomes,
  turnState
}) {

  // Codex's own turn outcome, which a host's checkpoint shows, follows who or what ended the turn: only a person's Stop
  // is a user's cancel; the application's shutdown is a restart (SERVICE_RESTART); the application's own Stop, its time
  // limit and a failure (a turn ending with no `stopped`, see turnEnding) interrupt it. A Stop with no stop given (an
  // owner's caller that passes none) stays a user's cancel.
  function stopOutcome(stop) {
    if (!stop) return turnOutcomes.USER_CANCELLED;
    if (stop.stopped?.by === "person") return turnOutcomes.USER_CANCELLED;
    return stop.stopped?.by === "shutdown" ? turnOutcomes.SERVICE_RESTART : turnOutcomes.INTERRUPTED;
  }

  async function interruptCodexAppServerTurn(sessionId, input, context = {}) {
    const { runtime } = context;
    const controlRequestId = normalizeText(input?.controlRequestId);
    let currentSession = await runtime.getSession(sessionId);
    let currentTurn = turnState(currentSession);
    let threadId = normalizeText(currentTurn.threadId) ||
      context.threadId(currentSession);
    let provider = null;
    let providerPreflight = null;
    if (context.admissionError()) {
      return { value: codexAppServerFrozenTurnInterruptResponse({
        threadId,
        turnId: currentTurn.turnId
      }) };
    }
    if (currentTurn.status === "observation_lost" && currentTurn.active) {
      const owner = context.observationOwner(threadId);
      if (owner) {
        await owner.failObservation(owner.observationFailure);
        return { value: { ok: true, interrupted: true }, session: await runtime.getSession(sessionId) };
      }
      return { value: { ok: false, error: "Codex's stop could not be verified. Its runtime owner is unavailable.",
        messageCode: "assistant.codex.stopUnverified", messageParams: {} }, session: currentSession };
    }
    if (currentTurn.active && threadId) {
      provider = await context.acquireProvider(currentSession);
      try {
        const providerThread = await codexAppServerReadThreadStatus(provider, threadId, {
          observeLatestTurn: true
        });
        const providerStatus = codexAppServerThreadStatus(providerThread);
        const providerTurnId = codexAppServerThreadTurnId(providerThread);
        providerPreflight = {
          status: providerStatus,
          threadId,
          turnId: providerTurnId || normalizeText(currentTurn.turnId)
        };
        if (
          providerTurnId &&
          codexAppServerTurnCanAdoptSuccessor(currentTurn, threadId, providerTurnId)
        ) {
          await settlement.adoptSuccessorTurn(sessionId, {
            previousTurnId: currentTurn.turnId,
            source: "interrupt_preflight",
            status: "inProgress",
            threadId,
            turnId: providerTurnId
          });
        }
      } catch (error) {
        debugLog("appServerInterrupt.preflight.error", {
          controlRequestId,
          error: debugError(error),
          sessionId,
          threadId,
          turnId: currentTurn.turnId
        });
      }
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
      currentSession = await runtime.getSession(sessionId);
      currentTurn = turnState(currentSession);
      threadId = normalizeText(currentTurn.threadId) ||
        context.threadId(currentSession);
      const turnId = normalizeText(currentTurn.turnId);
      if (context.admissionError()) {
        return { value: codexAppServerFrozenTurnInterruptResponse({ threadId, turnId }) };
      }
      if (currentTurn.state === "finalizing" && threadId) {
        if (journal.turnResultWasProcessed(currentSession, threadId, turnId)) {
          await settlement.finalizeAssistantResult(sessionId, threadId, turnId, {
            status: currentTurn.status || "completed"
          });
          currentSession = await runtime.getSession(sessionId);
          currentTurn = turnState(currentSession);
        }
        if (!currentTurn.active) {
          return { value: {
            interrupted: false,
            ok: true,
            operationOutcome: "already_idle",
            threadId,
            turnId
          }, session: currentSession };
        }
        const stoppedThreadId = normalizeText(currentTurn.threadId) || threadId;
        const stoppedTurnId = normalizeText(currentTurn.turnId) || turnId;
        const stopped = await recovery.stopTurnWithProviderFailure(
          sessionId,
          stoppedThreadId,
          stoppedTurnId,
          {
            error: context.stop?.message || "",
            stopped: context.stop?.stopped || null,
            ok: true,
            outcome: stopOutcome(context.stop),
            status: "interrupted",
            verifyInactive: false
          }
        );
        return { value: {
          ...stopped,
          operationOutcome: "interrupted",
          threadId: stoppedThreadId,
          turnId: stoppedTurnId
        } };
      }
      if (!currentTurn.active || !threadId || !turnId) {
        debugLog("appServerInterrupt.unavailable", {
          active: currentTurn.active,
          controlRequestId,
          sessionId,
          threadId,
          turnId
        });
        if (currentTurn.active) {
          return { value: codexAppServerInterruptUnavailableResponse({
            active: true,
            threadId,
            turnId
          }, interruptFailedCode) };
        }
        return { value: {
          interrupted: false,
          ok: true,
          operationOutcome: "already_idle",
          threadId,
          turnId
        }, session: currentSession };
      }
      if (!provider) {
        if (context.admissionError()) {
          return { value: codexAppServerFrozenTurnInterruptResponse({ threadId, turnId }) };
        }
        provider = await context.acquireProvider(currentSession);
      }
      debugLog("appServerInterrupt.start", {
        attempt,
        controlRequestId,
        sessionId,
        threadId,
        turnId
      });
      let result;
      let requestError = null;
      if (context.admissionError()) {
        return { value: codexAppServerFrozenTurnInterruptResponse({ threadId, turnId }) };
      }
      try {
        journal.recordRequestedStop(sessionId, threadId, turnId, context.stop);
        result = await provider.interruptTurn(threadId, turnId, { outcome: stopOutcome(context.stop) });
      } catch (error) {
        if (error?.code === `${provider?.errorPrefix ?? errorPrefix}codex_command_stop_unconfirmed`) throw error;
        requestError = error;
      }
      const interruptFailure = requestError
        ? null
        : codexAppServerInterruptFailure(result, interruptFailedCode);
      if (requestError || interruptFailure) {
        const preflightMatchesTurn = providerPreflight?.threadId === threadId &&
          providerPreflight?.turnId === turnId;
        if (
          preflightMatchesTurn &&
          codexAppServerTurnStatusIsComplete(providerPreflight.status)
        ) {
          if (codexAppServerTurnStatusIsProviderFailure(providerPreflight.status)) {
            await recovery.stopTurnWithProviderFailure(sessionId, threadId, turnId, {
              status: providerPreflight.status,
              verifyInactive: false
            });
          } else {
            await recovery.completeTurn(sessionId, threadId, turnId, {
              status: providerPreflight.status,
              verifyInactive: false
            });
          }
          const settledSession = await runtime.getSession(sessionId);
          return { value: {
            interrupted: false,
            ok: true,
            operationOutcome: "already_idle",
            threadId,
            turnId
          }, session: settledSession };
        }
        providerPreflight = null;
        await threadStatus.reconcileThreadStatus(sessionId, provider, threadId, {
          source: "interrupt_race"
        }).catch(() => null);
        const reconciledSession = await runtime.getSession(sessionId);
        const reconciledTurn = turnState(reconciledSession);
        const successorIsActive = reconciledTurn.active === true &&
          normalizeText(reconciledTurn.threadId) === threadId &&
          Boolean(normalizeText(reconciledTurn.turnId)) &&
          normalizeText(reconciledTurn.turnId) !== turnId;
        if (successorIsActive && attempt < 2) {
          continue;
        }
        const sameTurnIsActive = reconciledTurn.state === "active" &&
          reconciledTurn.active === true &&
          normalizeText(reconciledTurn.threadId) === threadId &&
          normalizeText(reconciledTurn.turnId) === turnId;
        if (!sameTurnIsActive) {
          debugLog("appServerInterrupt.alreadyIdle", {
            controlRequestId,
            sessionId,
            threadId,
            turnId
          });
          return { value: {
            interrupted: false,
            ok: true,
            operationOutcome: "already_idle",
            threadId,
            turnId
          }, session: reconciledSession };
        }
        if (requestError) {
          if (codexAppServerRequestIsInvalid(requestError, "turn/interrupt")) {
            return { value: codexAppServerInterruptUnavailableResponse({
              active: true,
              threadId,
              turnId
            }, interruptFailedCode) };
          }
          throw requestError;
        }
        debugLog("appServerInterrupt.failed", {
          controlRequestId,
          error: interruptFailure.error,
          operationOutcome: interruptFailure.operationOutcome,
          sessionId,
          threadId,
          turnId
        });
        return { value: {
          ...interruptFailure,
          result,
          threadId,
          turnId
        } };
      }
      const stopped = await recovery.stopTurnWithProviderFailure(sessionId, threadId, turnId, {
        error: context.stop?.message || "",
        stopped: context.stop?.stopped || null,
        ok: true,
        outcome: stopOutcome(context.stop),
        status: "interrupted",
        verifyInactive: false
      });
      if (stopped?.reason === "stale_turn_state" && attempt < 2) {
        await threadStatus.reconcileThreadStatus(sessionId, provider, threadId, {
          source: "interrupt_settlement_race"
        }).catch(() => null);
        continue;
      }
      debugLog("appServerInterrupt.done", {
        controlRequestId,
        sessionId,
        threadId,
        turnId
      });
      return { value: {
        ...stopped,
        operationOutcome: "interrupted",
        result,
        threadId,
        turnId
      } };
    }
    currentSession = await runtime.getSession(sessionId);
    currentTurn = turnState(currentSession);
    return { value: codexAppServerInterruptUnavailableResponse({
      active: currentTurn.active,
      threadId: currentTurn.threadId,
      turnId: currentTurn.turnId
    }, interruptFailedCode) };
  }

  return Object.freeze({ interruptTurn: interruptCodexAppServerTurn });
}

/** @typedef {ReturnType<typeof createCodexTurnControl>} CodexTurnControl */
