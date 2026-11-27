import { AppError } from "@jskit-ai/kernel/server/runtime/errors";

/**
 * One conversation's goal: Claude's own goal attachment, or the Pause or
 * blocker this owner retains while Claude's checker is suspended.
 * @param {{
 *   conversationId: string,
 *   readHistory: () => Promise<Record<string, any>>,
 *   interrupt: () => Promise<unknown>,
 *   send: (input: Record<string, any>) => Promise<unknown>,
 *   readRetainedGoal: () => Record<string, any> | null,
 *   saveRetainedGoal: (goal: Record<string, any>) => Promise<void>
 * }} options
 */
export function createClaudeConversationGoals({ conversationId, readHistory, interrupt, send, readRetainedGoal, saveRetainedGoal }) {
  // These checks run before interrupt/send. Native execution and receipt
  // failures keep their own codes and must not be treated as safe rejections.
  const goalError = (message, { messageCode }) => Object.assign(
    new AppError(400, message, { code: "conversation_invalid_goal", messageCode }), { delivery: "not-sent" });

  // Only a retained Pause is paused. A goal whose turn has ended keeps
  // Claude's checker armed: the next turn, or a host's restart recovery,
  // continues it, so between turns it stays active unless its history shows
  // it complete, blocked or waiting at the account's usage limit.
  async function read(history = null) {
    const { goal = null } = history || await readHistory();
    const retained = readRetainedGoal();
    if (retained) return { ...retained };
    return goal ? { ...goal, status: ["complete", "blocked", "usageLimited"].includes(goal.status) ? goal.status : "active" } : null;
  }

  async function update(input = {}, { interrupt: interruptGoal = interrupt, send: sendGoal = send, signal } = {}) {
    const goal = await read();
    signal?.throwIfAborted();
    const action = input.action;
    if (action !== "set" && (!goal || input.threadId !== conversationId ||
        input.createdAt !== goal.createdAt || input.objective !== goal.objective)) {
      throw goalError("The Claude goal changed. Refresh before trying again.", { messageCode: "assistant.claude.goalChanged" });
    }
    if (input.tokenBudget != null) throw goalError("Claude goals do not support a token budget.", { messageCode: "assistant.claude.goalTokenBudgetUnsupported" });
    if (action === "pause" || action === "block") {
      const reason = typeof input.reason === "string" ? input.reason.trim() : "";
      if (action === "block" && (!reason || reason.length > 1000 || goal.status !== "active")) {
        throw goalError("An active Claude goal needs a blocker reason of up to 1,000 characters.",
          { messageCode: "assistant.claude.goalBlockerReasonRequired" });
      }
      if (goal.status !== "complete") await saveRetainedGoal({ ...goal,
        status: action === "block" ? "blocked" : "paused", ...(action === "block" ? { reason } : {}) });
      await interruptGoal();
    } else if (action === "cancel") {
      await interruptGoal();
      await sendGoal({ message: "/goal clear", signal });
    } else if (action === "set" || action === "resume") {
      const objective = String((action === "set" ? input.objective : goal.objective) ?? "").trim();
      if (!objective || objective.length > 4000 || /^(clear|stop|off|reset|none|cancel)$/iu.test(objective)) {
        throw goalError("Enter a goal condition of up to 4,000 characters.", { messageCode: "assistant.claude.goalConditionRequired" });
      }
      if (action === "set" && goal && goal.status !== "complete") {
        throw goalError("Cancel the existing goal before setting another.", { messageCode: "assistant.claude.goalAlreadySet" });
      }
      await sendGoal({ message: `/goal ${objective}`, signal });
    } else throw goalError("Unknown Claude goal action.", { messageCode: "assistant.claude.goalActionUnknown" });
  }

  return Object.freeze({
    read,
    update
  });
}
