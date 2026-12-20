import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { acknowledgedPrompt, createClaudeAdmissionWindows } from "./claudeAdmissionWindows.js";
import { claudeMessageBlocks } from "./claudeHistory.js";
import { createClaudeAssistantRoles } from "./claudeAssistantRoles.js";
import { createClaudeBackgroundTasks } from "./claudeBackgroundTasks.js";
import { createClaudeCompactionNotes } from "./claudeCompactionNotes.js";
import { setClaudeTurnState, stopClaudeEntryProcess } from "./claudeEntryStop.js";
import { createClaudeConversationAdapter } from "./providers/claude.js";
import { createClaudeSteeringBackground } from "./claudeSteeringBackground.js";
import { createClaudeStopState, retainStoppedClaudeMessages, stopClaudeTurn } from "./claudeTurnStop.js";

// messageCode names the sentence, since one turn-failure code covers several.
export function claudeTurnFailure(message, { code = "assistant_claude_turn_failed", messageCode } = {}) {
  return Object.assign(new Error(message), { code, ...(messageCode ? { messageCode, messageParams: {} } : {}) });
}

// Input for a turn that already finished is the caller's refusal; input that
// meets a stopping turn stays an internal turn failure.
function steeringRefusal(message, { messageCode, finished }) {
  return finished
    ? new AppError(409, message, { code: "conversation_steer_turn_finished", messageCode })
    : Object.assign(claudeTurnFailure(message), { messageCode, messageParams: {} });
}

const CLAUDE_SIGNED_OUT_MESSAGE = "Claude isn't connected. Sign in to Claude, then send your message again.";

// Ends a frame whose turn a Stop, reset or the next turn's start superseded
// while the frame waited on its host. receive() catches it; it never escapes.
const SUPERSEDED_FRAME = new Error("A later Stop or turn superseded this Claude frame.");

// A failed pipe write is a definite non-delivery: Claude never read that
// message. The copy carries that verdict without changing the error other
// callers share (the client's failure is the same object for every write).
function unsentDelivery(error) {
  return Object.assign(new Error(error.message, { cause: error }), {
    ...(error.code ? { code: error.code } : {}),
    ...(error.messageCode ? { messageCode: error.messageCode, messageParams: error.messageParams || {} } : {}),
    delivery: "not-sent"
  });
}

// turnActive() (in createClaudeConversationTurn) says whether the entry's turn runs: the one answer every decision of
// the Claude owner takes (steer or prepare, Stop, a new turn, the terminal, cleanup, the turn's status). A bound host
// (one with releaseExecution) is told by its native turn, whose activity its entry.turn record does not always follow;
// another host keeps its own record.

// The entry's turn result, with the text and messages the native view holds; `active` is turnActive()'s.
function claudeTurnResult(entry, current, active) {
  const failed = entry.turn?.state === "failed";
  let status = "completed";
  if (active) status = "inProgress";
  else if (failed) status = "failed";
  else if (entry.turn?.state === "interrupted") status = "interrupted";
  return { ok: !failed, conversationId: entry.id, threadId: entry.id,
    runId: entry.turn?.id || "", turnId: entry.turn?.id || "", text: current.text,
    messages: current.messages, error: entry.turn?.error || "", ...(entry.turn?.stopped ? { stopped: entry.turn.stopped } : {}), status };
}

// The provider state a native frame changes: its goal or its usage.
function claudeProviderChange(frame) {
  return frame.type === "active_goal" ? "goal" : frame.type === "rate_limit_event" ? "usage" : "";
}

// A frame that shows Claude working on this turn again.
function continuesClaudeTurn(frame) {
  return (frame.type === "user" && frame.origin?.kind === "task-notification") ||
    (frame.type === "command_lifecycle" && frame.state === "started") ||
    (frame.type === "stream_event" && frame.event?.type === "message_start") || frame.type === "assistant";
}

// Native split frames arrive before their block's stop event. The one live
// block a frame continues keeps that identity without replacing the saved frame UUID.
function liveClaudeBlock(messages, messageId, frame, role) {
  if (typeof messageId === "string" && messageId && frame.message.id === messageId && frame.message.content.length === 1) {
    const prefix = `claude_${messageId}_`;
    const live = [...messages.values()].filter(message => !message.complete && message.role === role &&
      message.id.startsWith(prefix) && /^\d+$/u.test(message.id.slice(prefix.length)));
    if (live.length === 1 && (!Object.hasOwn(frame, "apiBlockIndex") ||
        Number.isSafeInteger(frame.apiBlockIndex) && frame.apiBlockIndex >= 0 &&
        live[0].id === `${prefix}${frame.apiBlockIndex}`)) return live[0];
  }
  return null;
}

// A conversation whose account signed out under it ends its next request
// at once with Claude Code's own "Not logged in" answer.
function claudeResultError(frame, output) {
  return /^Not logged in\b/u.test(output) ? CLAUDE_SIGNED_OUT_MESSAGE
    : (frame.errors || []).join("; ") || output || frame.subtype;
}

// The final answer a result frame carries, with the local command that wrote it.
function claudeResultMessage(frame, turnId, result) {
  return { id: `claude_${frame.uuid || turnId}_result`, role: "assistant", text: result, complete: true,
    ...(typeof frame.local_command === "string" && frame.local_command ? {
      data: { native: { engineId: "claude", type: "result", command: frame.local_command, output: "stdout" } }
    } : {}) };
}

/**
 * The owner's control of one native process, as a native turn uses it.
 * @typedef {import("./providers/claude.js").ClaudeProcessControl & {
 *   stopExecution?: (executionId: string, options?: object) => Promise<object>,
 *   releaseExecution?: () => Promise<unknown>,
 *   ownerClosing?: () => boolean,
 *   answeredInHistory?: () => Promise<boolean>
 * }} ClaudeTurnProcess `answeredInHistory` tells whether Claude's history holds the answer that
 *   ended the turn an earlier server left (see claudeTurnAnswered); a retained entry's owner supplies it.
 */

/**
 * One native Claude turn: its admission, events and results; hosts persist its events.
 * A turn with an owner's retained entry also reads results and stops its process.
 * @param {{
 *   conversationId: string,
 *   onEvent: (event: Record<string, any>) => unknown,
 *   process?: ClaudeTurnProcess,
 *   entry?: Record<string, any>,
 *   bound?: boolean,
 *   afterCompaction?: import("./claudeCompactionNotes.js").ClaudeAfterCompaction,
 *   logger: import("@jskit-ai/kernel/server/types").RuntimeLogger
 * }} options `afterCompaction`: the host's option, asked after each compaction of an active turn (see claudeCompactionNotes).
 */
export function createClaudeConversationTurn({ conversationId, onEvent, process, entry, bound = false, afterCompaction, logger }) {
  if (!conversationId) throw new TypeError("A Claude conversation id is required.");
  const instructions = process ? createClaudeConversationAdapter(process) : null;
  const publish = entry ? publishEntryEvent : onEvent;
  // The steps of this turn that the entry's process stop runs.
  const entryStop = { entry, bound, process, onEvent, read, stop, updateState, readResult, resolveCompletion, invalidateFinalAssistantResult };
  const messages = new Map();
  const pendingAssistantMessages = new Map();
  const assistantRoles = new Map();
  const admissions = new Map();
  const inFlight = new Set();
  // Inputs Claude has begun reading. A queued steer joins the running loop, so
  // one result can finish several of them; queued-only input stays in flight.
  const startedInputs = new Set();
  // Steers written into a running loop that Claude has not begun reading. Claude
  // Code reads queued input only when the running tool call returns.
  const waitingSteers = new Set();
  const windows = createClaudeAdmissionWindows({ admissions, inFlight, waitingSteers, publish });
  const compactionNotes = createClaudeCompactionNotes({ afterCompaction, logger, conversationId, client: () => process?.getProcess()?.client,
    holds, prepareSteering, send, inFlight, admissions });
  const assistantText = createClaudeAssistantRoles({ roles: assistantRoles, pending: pendingAssistantMessages, started: startedInputs, messages, publishMessage });
  let steeringClient = null;
  const tasks = createClaudeBackgroundTasks({ failure: claudeTurnFailure });
  const stopState = createClaudeStopState();
  // The steps of this turn a person's Stop runs (see stopClaudeTurn).
  const turnStop = { ...entryStop, interrupt, stopState, inFlight, startedInputs, isStopped: () => stopped };
  const steeringBackground = createClaudeSteeringBackground({ publish, running: taskId => tasks.isRunning(taskId) && !stopped && !cancelling,
    counts: () => ({ pendingCommands: inFlight.size, backgroundTasks: tasks.count() }) });
  let turnId = "";
  let messageId = "";
  let currentCommandId = "";
  let result = "";
  let phase = "";
  let outcome;
  let active = false;
  let generation = 0;
  // The lease every frame, and every message being prepared for this turn,
  // holds while it waits on its host. stop(), begin() and reset() replace the
  // turn and advance it.
  let epoch = 0;
  let stopped = false;
  let cancelling = false;
  let maximumOutput = 4 * 1024 * 1024;
  let inputOwner = null;
  let acceptedInput = null;
  let publishedAssistant = null;
  let finalAssistantResult = null;
  let resolvedCompletion;
  let latestSettlement;
  // A common command fences its first checkpoint; later native continuations
  // keep the same input but cannot enqueue onto that already resolved command.
  let checkpointedCommand;

  function clearFinalAssistantResult() {
    publishedAssistant = null;
    finalAssistantResult = null;
  }

  function invalidateFinalAssistantResult() {
    inputOwner = null;
    acceptedInput = null;
    clearFinalAssistantResult();
  }

  function clearTurnView() {
    messages.clear();
    pendingAssistantMessages.clear();
    assistantRoles.clear();
    result = "";
    outcome = null;
    tasks.release();
    steeringBackground.clear();
    invalidateFinalAssistantResult();
  }

  // A waiting steer would otherwise sit behind a long foreground command (or a
  // wait loop) until it returns. Claude's Ctrl+B control moves foreground Bash
  // and subagents to the background: they keep running and report completion,
  // and the blocked tool call returns so Claude reads the steer now.
  function backgroundForegroundWork() {
    if (!waitingSteers.size || !steeringClient?.request || stopped || cancelling) return;
    steeringBackground.background(steeringClient);
  }

  function currentReceiptOwner(owner) {
    return Boolean(entry && owner && inputOwner === owner && acceptedInput === owner &&
      owner.commandId === currentCommandId && entry.process && entry.process === owner.process &&
      entry.executionId === owner.executionId && entry.accountIdentity === owner.accountIdentity &&
      entry.turn?.id === turnId && !entry.stopping && !entry.stopPending && !entry.disposed &&
      !entry.observationError && !entry.command?.toolWork.size && !entry.command?.toolFailure);
  }

  function readFinalAssistantResult(threadId, expectedTurnId) {
    if (threadId !== conversationId || expectedTurnId !== turnId || !finalAssistantResult ||
        active || stopped || cancelling || outcome?.status !== "completed" || outcome.error ||
        inFlight.size || tasks.count() || admissions.size || !currentReceiptOwner(acceptedInput)) return null;
    return structuredClone(finalAssistantResult);
  }

  const turnActive = () => (bound ? active : Boolean(entry?.turn?.active));
  function read() {
    return { turnId, active, text: result, phase, status: active ? "inProgress" : outcome?.status || "ready",
      error: outcome?.error || "", messages: structuredClone([...messages.values()]),
      pendingCommands: inFlight.size, backgroundTasks: tasks.count(), tasks: tasks.list() };
  }

  function readResult() {
    return claudeTurnResult(entry, read(), turnActive());
  }

  function resolveCompletion(result, completion = entry.completion, command = entry.command) {
    completion?.resolve(result);
    resolvedCompletion = completion;
    if (command?.finishIfCurrent) command.completion.resolve(result);
  }

  async function updateState(state, message = "", expectedGeneration = generation) {
    if (!entry.turn || expectedGeneration !== generation) return false;
    const active = ["starting", "active", "finalizing"].includes(state);
    const checkpoint = onEvent({ type: "before-state", state, active, message });
    if (checkpoint) await checkpoint;
    if (expectedGeneration !== generation) return false;
    setClaudeTurnState(entry, state, message);
    await onEvent({ type: "save" });
    if (expectedGeneration !== generation) return false;
    await onEvent({ type: "state", state, active, message });
    return expectedGeneration === generation;
  }

  function stopProcess(reason, options) {
    return stopClaudeEntryProcess(entryStop, reason, options);
  }

  async function publishEntryEvent(event, deferred = false) {
    if (entry.stopping) return;
    if (event.type === "settled" && event.generation !== generation) return;
    const command = entry.command;
    if (event.type === "settled" && !bound && !deferred && command?.finishIfCurrent && command !== checkpointedCommand) {
      const delivery = command.delivery;
      const completion = entry.completion;
      const owner = acceptedInput;
      // Release the native queue before the common run joins reserved steering.
      // That same accepted delivery then performs the original retained checkpoint.
      command.completion.resolve(async () => {
        try {
          for (;;) {
            if (entry.command !== command || command.delivery !== delivery || entry.completion !== completion ||
                command.signal.aborted || !currentReceiptOwner(owner)) {
              throw claudeTurnFailure("Claude's completion belongs to a retired native input.");
            }
            // Follow-ups share this input, but can finish while its checkpoint
            // awaits storage. Apply the latest settlement after the same fence.
            if (active) return readResult();
            const settlement = latestSettlement;
            await publishEntryEvent(settlement, true);
            if (settlement === latestSettlement) return readResult();
          }
        } catch (error) {
          clearFinalAssistantResult();
          throw error;
        } finally {
          checkpointedCommand = command;
        }
      });
      return;
    }
    // A state the host refused to save for a superseded turn is not published.
    if (event.type === "continued") {
      if (entry.completion === resolvedCompletion) entry.completion = Promise.withResolvers();
      if (bound) setClaudeTurnState(entry, "active");
      else if (!await updateState("active")) return;
    } else if (event.type === "admitted") {
      if (event.userEcho) entry.sent = true;
      if (!bound) await onEvent({ type: "save" });
    } else if (event.type === "phase") {
      entry.turn.phase = event.phase;
      if (!bound && !await updateState(entry.turn.state)) return;
    } else if (event.type === "settled") {
      const state = event.status === "interrupted" ? "interrupted" : event.status === "failed" ? "failed" : "completed";
      if (bound) setClaudeTurnState(entry, state, event.error);
      else if (turnActive() && process.ownerClosing()) {
        // A turn that ends on its own once shutdown has begun is left to the
        // next server like one the shutdown stops: its saved record keeps the
        // execution and the active turn, so that server's recovery interrupts
        // the turn and runs the host's checkpoint. Run here, that checkpoint
        // (a Git snapshot, say) could be refused or hold up shutdown.
        resolveCompletion({ ...readResult(), status: "interrupted", error: "" });
        return;
      } else if (!await updateState(state, event.error, event.generation)) return;
    }
    const published = await onEvent(event);
    const change = event.type === "provider-event" ? claudeProviderChange(event.event) : "";
    if (change) await onEvent({ type: "provider-update", change });
    if (event.type === "settled") {
      if (event.generation !== generation) return;
      // The settled turn resolves its own completion: the next turn can begin
      // while the goal refreshes, and it owns entry.completion by then.
      const result = bound ? event : readResult();
      const { completion, command: settledCommand } = entry;
      if (event.source === "result") await onEvent({ type: "provider-update", change: "goal" });
      resolveCompletion(result, completion, settledCommand);
    }
    return published;
  }

  function checkOutput(value, role = "assistant") {
    if (value.length > (role === "thinking" ? 4 * 1024 * 1024 : maximumOutput)) {
      throw claudeTurnFailure("Claude output exceeded its size limit.", { messageCode: "assistant.claude.outputTooLarge" });
    }
  }

  async function publishMessage(message, emit) {
    if (!message.userId && currentCommandId) message = { ...message, userId: currentCommandId };
    messages.set(message.id, message);
    const owner = acceptedInput;
    const completeAssistant = message.complete && message.role === "assistant";
    if (completeAssistant) clearFinalAssistantResult();
    const conversationTurn = await emit({ type: "message", message });
    if (completeAssistant && message.text && currentReceiptOwner(owner) && !stopped && !cancelling &&
        conversationTurn && typeof conversationTurn === "object" && !Array.isArray(conversationTurn)) {
      publishedAssistant = { owner, itemId: message.id, outputId: message.outputId || message.id,
        text: message.text, conversationTurn: structuredClone(conversationTurn) };
    }
    return conversationTurn;
  }

  /**
   * One native frame. The process's reader hands over frames one at a time;
   * Stop, a reset and the next turn's start are synchronous steps that advance
   * the lease. So the turn changes under a frame only while the frame waits on
   * its host, and the frame does all of that waiting through its lease: when a
   * Stop, a reset or the next turn's start has superseded its turn, the frame
   * ends at that wait, before it reads, changes or publishes anything of the
   * turn that replaced it. A message being prepared holds the lease the same
   * way (see holds()). Input to the same turn (a steer) may change it meanwhile,
   * so a frame decides from the state it finds after each wait, never from
   * earlier reads.
   */
  async function receive(frame) {
    if (stopped) return;
    if (frame.session_id && frame.session_id !== conversationId) throw claudeTurnFailure("Claude returned a different conversation id.");
    if (frame.parent_tool_use_id) return; // Nested agents do not replace the main reply.
    const lease = epoch;
    const hold = () => { if (lease !== epoch) throw SUPERSEDED_FRAME; };
    const emit = async event => {
      hold();
      const published = await publish(event);
      hold();
      return published;
    };
    try { await receiveFrame(frame, emit, hold); }
    catch (error) { if (error !== SUPERSEDED_FRAME) throw error; }
  }

  async function receiveFrame(frame, emit, hold) {
    await emit({ type: "provider-event", event: frame });
    if (continuesClaudeTurn(frame)) stopState.loopStarted();
    if (continuesClaudeTurn(frame) || frame.type === "result") tasks.release();
    if (continuesClaudeTurn(frame) && turnId && !cancelling) {
      const wasActive = active;
      if (outcome || !active) {
        generation++;
        outcome = null;
        result = "";
        clearFinalAssistantResult();
      }
      active = true;
      if (!wasActive) await emit({ type: "continued", source: frame.type });
      if (phase === "background") {
        phase = "";
        await emit({ type: "phase", phase });
      }
    }
    if (frame.type === "command_lifecycle" || frame.type === "user") {
      const uuid = frame.type === "user" ? frame.uuid : frame.command_uuid;
      const acknowledges = Boolean(acknowledgedPrompt(frame)); // Only it settles an admission or reclaims a late steer.
      if (acknowledges) windows.reclaim(uuid);
      if (frame.type === "user" && !inFlight.has(uuid) && !admissions.has(uuid)) return;
      // Native notifications have their own lifecycle UUIDs, including work
      // folded into this input. They must not steal its receipt/result owner.
      if ((frame.state === "started" || frame.type === "user") && inFlight.has(uuid)) {
        if (!compactionNotes.isNote(uuid)) assistantText.read(uuid);
        currentCommandId = uuid;
        startedInputs.add(uuid);
        stopState.loopStarted();
      }
      if (frame.state !== "queued") waitingSteers.delete(uuid);
      if (frame.state === "completed") {
        inFlight.delete(uuid);
        startedInputs.delete(uuid);
      }
      if (acknowledges) {
        const pending = admissions.get(uuid);
        if (pending) {
          // Once acknowledged, storage owns the admission decision. Its write
          // must not race a native-ack timeout and a second submission.
          windows.acknowledge(pending);
          let failure;
          try { await pending.accept(); }
          catch (error) { failure = error; }
          // A Stop while storage decided has already refused this admission.
          hold();
          if (failure) {
            acceptedInput = null;
            clearFinalAssistantResult();
            pending.reject(failure);
            throw failure;
          }
          if (inputOwner === pending.receiptOwner && !stopped && !cancelling) acceptedInput = pending.receiptOwner;
          admissions.delete(uuid);
          pending.resolve();
        }
        if (!compactionNotes.isNote(uuid)) await emit({ type: "admitted", messageId: uuid, userEcho: frame.type === "user" });
      }
    } else if (frame.type === "system") {
      if (active && ["status", "compact_boundary"].includes(frame.subtype)) {
        const nextPhase = frame.subtype === "status" && frame.status === "compacting" ? "compacting" : "";
        // An idle status does not end a wait that only background tasks own.
        if (nextPhase !== phase && (nextPhase || phase !== "background")) {
          phase = nextPhase;
          await emit({ type: "phase", phase });
        }
        if (frame.subtype === "compact_boundary" && active && turnId && !cancelling) compactionNotes.compacted(frame, turnId, epoch);
      }
      if (frame.subtype === "local_command_output" && frame.content) {
        await publishMessage({ id: `claude_${frame.uuid}`, role: "commentary", text: frame.content, complete: true,
          data: { native: { engineId: "claude", type: "system", subtype: "local_command_output" } } }, emit);
      }
      // A task that ends on its own retires the result Claude wrote while it ran:
      // the main model answers it. One that ends by a stop is not answered, so a
      // finished turn settles with its result. A Stop's outcome stands.
      const taskOutcome = tasks.received(frame, outcome);
      if (!stopState.isHalted()) outcome = taskOutcome;
      steeringBackground.received(frame);
      // A command Claude started before reading a waiting steer would hold it too.
      if (frame.subtype === "task_started") backgroundForegroundWork();
      if (phase === "background" && !outcome) {
        phase = "";
        await emit({ type: "phase", phase });
      }
      if (["background_tasks_changed", "task_started", "task_notification", "task_updated"].includes(frame.subtype)) {
        if (tasks.count() && turnId && !active && !cancelling && !stopState.isHalted()) {
          generation++;
          active = true;
          clearFinalAssistantResult();
          await emit({ type: "continued", source: frame.subtype });
        }
        await emit({ type: "diagnostic", stage: "background_tasks", nativeEvent: frame.subtype,
          active, pendingCommands: inFlight.size, backgroundTasks: tasks.count(), tasks: tasks.list() });
      }
    } else if (frame.type === "stream_event") {
      const event = frame.event || {};
      if (event.type === "message_start") messageId = event.message?.id || frame.uuid;
      const id = `claude_${messageId}_${event.index}`;
      if (event.type === "content_block_start" && ["text", "thinking"].includes(event.content_block?.type)) {
        messages.set(id, { id, outputId: id, userId: currentCommandId, complete: false, role: event.content_block.type === "thinking" ? "thinking" : "assistant",
          text: event.content_block.text || event.content_block.thinking || "" });
      } else if (event.type === "content_block_delta") {
        const block = messages.get(id);
        const delta = event.delta?.text ?? event.delta?.thinking;
        if (block && typeof delta === "string") {
          block.text += delta;
          checkOutput(block.text, block.role);
          await publishMessage(block, emit);
          await emit({ type: block.role === "thinking" ? "thinking" : "text", text: delta, messageId: id });
        }
      } else if (event.type === "content_block_stop") {
        if (![...pendingAssistantMessages.values()].some(blocks => blocks.some(block => block.outputId === id))) {
          messages.delete(id);
          await emit({ type: "message-complete", messageId: id });
        }
      } else if (event.type === "message_delta" && event.delta?.stop_reason) {
        await assistantText.flush(messageId, assistantText.role(messageId, event.delta.stop_reason === "tool_use"), emit);
      }
    } else if (frame.type === "assistant") {
      const apiMessageId = frame.message?.id;
      if (apiMessageId && frame.message.content?.some(block => block.type === "tool_use")) {
        await assistantText.flush(apiMessageId, assistantText.role(apiMessageId, true, frame, currentCommandId), emit);
      }
      for (const block of frame.message?.content || []) steeringBackground.called(block);
      for (const block of claudeMessageBlocks(frame)) {
        block.userId = currentCommandId;
        checkOutput(block.text, block.role);
        if (block.role === "commentary" && apiMessageId && assistantRoles.get(apiMessageId) === "assistant") block.role = "assistant";
        const live = liveClaudeBlock(messages, messageId, frame, block.role);
        if (live) {
          block.outputId = live.id;
          block.userId = live.userId || block.userId;
        }
        if (apiMessageId && block.role === "assistant") {
          const role = assistantRoles.get(apiMessageId);
          if (role) await publishMessage({ ...block, role }, emit);
          else {
            const pending = pendingAssistantMessages.get(apiMessageId) || [];
            pending.push(block);
            pendingAssistantMessages.set(apiMessageId, pending);
          }
        } else await publishMessage(block, emit);
      }
      if (apiMessageId && frame.message.stop_reason) {
        await assistantText.flush(apiMessageId, assistantText.role(apiMessageId, frame.message.stop_reason === "tool_use"), emit);
      }
    } else if (frame.type === "result") {
      const failed = frame.is_error || frame.subtype !== "success";
      const interrupted = ["aborted_streaming", "aborted_tools"].includes(frame.terminal_reason);
      const role = failed || interrupted ? "commentary" : "assistant";
      for (const id of pendingAssistantMessages.keys()) await assistantText.flush(id, role, emit);
      const output = typeof frame.structured_output === "object" ? JSON.stringify(frame.structured_output) : String(frame.result || "");
      checkOutput(output);
      const message = !failed ? "" : claudeResultError(frame, output);
      result = failed ? "" : output;
      if (result && ![...messages.values()].some((block) => block.complete && block.role === "assistant" && block.text === result)) {
        await publishMessage(claudeResultMessage(frame, turnId, result), emit);
      }
      inFlight.delete(currentCommandId);
      for (const uuid of startedInputs) inFlight.delete(uuid);
      startedInputs.clear();
      stopState.loopEnded();
      if (cancelling) return;
      const status = interrupted ? "interrupted" : failed ? "failed" : "completed";
      outcome = { status, error: message };
      // The reply is final, but native background tasks still own the turn
      // (and may continue it). Keep it active and say what it is waiting for.
      if (active && tasks.count() && !inFlight.size && phase !== "background") {
        phase = "background";
        await emit({ type: "phase", phase });
      }
      // A steer prepared during that wait owns completion and cleared this outcome.
      await emit({ type: "diagnostic", stage: "native_result", status,
        terminalReason: frame.terminal_reason, active, pendingCommands: inFlight.size, backgroundTasks: tasks.count() });
    }
    if ((frame.type === "system" || frame.type === "result" || frame.type === "command_lifecycle" && frame.state === "completed") &&
        active && !cancelling && outcome && inFlight.size === 0 && tasks.count() === 0) {
      windows.retireUncertain();
      active = false;
      phase = "";
      const candidate = publishedAssistant;
      finalAssistantResult = outcome.status === "completed" && !outcome.error && !stopped && !cancelling &&
        admissions.size === 0 && candidate && currentReceiptOwner(candidate.owner) && candidate.text === result
        ? { threadId: conversationId, turnId, inputMessageId: candidate.owner.commandId,
          itemId: candidate.itemId, outputId: candidate.outputId, text: candidate.text,
          conversationTurn: candidate.conversationTurn } : null;
      latestSettlement = { type: "settled", ...read(), generation, source: frame.type };
      try { await emit(latestSettlement); }
      catch (error) {
        // A superseded frame leaves the final receipt to the turn that replaced it.
        if (error !== SUPERSEDED_FRAME) clearFinalAssistantResult();
        throw error;
      }
    }
  }

  // Retires the turn's inputs, keeping its displayed output; a Stop that kept the process (processLives) spares its tasks.
  function stop(reason = "Claude stopped before acknowledging the prompt.", { processLives = false } = {}) {
    generation++;
    epoch++;
    stopped = !processLives;
    invalidateFinalAssistantResult();
    for (const pending of admissions.values()) pending.reject(pending.uncertain || claudeTurnFailure(reason));
    admissions.clear();
    inFlight.clear();
    startedInputs.clear();
    waitingSteers.clear();
    steeringClient = null;
    if (!processLives) tasks.clear();
    else tasks.release();
    retainStoppedClaudeMessages(messages, pendingAssistantMessages);
    pendingAssistantMessages.clear();
    assistantRoles.clear();
    if (active || processLives) outcome = { status: "interrupted", error: processLives ? "" : reason };
    active = false;
    phase = "";
    cancelling = false;
    stopState.turnStopped(processLives);
  }

  // Claude's interrupt: the plain one, or a person's Stop's own (send; see stopClaudeTurn).
  async function interrupt(client, send = () => client.interrupt()) {
    cancelling = true;
    clearFinalAssistantResult();
    if (client) return send();
    // The process host still must drain its owned scope and call stop().
  }

  function begin({ id, maxOutputCharacters = 4 * 1024 * 1024 } = {}) {
    if (active) throw claudeTurnFailure("This Claude turn is still working.", { messageCode: "assistant.claude.turnStillWorking" });
    if (!id || !Number.isSafeInteger(maxOutputCharacters) || maxOutputCharacters < 1) throw new TypeError("Invalid Claude turn configuration.");
    generation++;
    epoch++;
    clearTurnView();
    turnId = id;
    maximumOutput = maxOutputCharacters;
    phase = "";
    messageId = "";
    currentCommandId = "";
    cancelling = false;
    stopped = false;
    stopState.turnBegun();
    active = true;
    return epoch;
  }

  // Whether the turn a lease from begin() or prepareSteering() names is still this one.
  function holds(lease) {
    return lease === epoch;
  }

  function reset() {
    if (active || inFlight.size || tasks.count()) throw claudeTurnFailure("Stop Claude before resetting its turn view.", { messageCode: "assistant.claude.stopBeforeReset" });
    epoch++;
    clearTurnView();
  }

  async function send(client, message, { messageId: uuid, accept, timeoutMs = 30_000, steer = false } = {}) {
    if (!active || stopped || cancelling) {
      throw Object.assign(steeringRefusal("Claude has no active turn for this message.", {
        messageCode: "assistant.claude.noActiveTurn", finished: !active && !stopped && !cancelling }), { delivery: "not-sent" });
    }
    if (!uuid || typeof accept !== "function" || admissions.has(uuid)) throw new TypeError("A distinct message id and admission writer are required.");
    clearFinalAssistantResult();
    acceptedInput = null;
    inputOwner = entry ? { commandId: uuid, process: entry.process, executionId: entry.executionId,
      accountIdentity: entry.accountIdentity } : null;
    const receiptOwner = inputOwner;
    inFlight.add(uuid);
    if (steer) {
      waitingSteers.add(uuid);
      steeringClient = client;
    }
    const pending = windows.register(uuid, { accept, receiptOwner });
    let unwritten = false;
    try {
      await Promise.all([client.send(message, { messageId: uuid, sessionId: conversationId })
        .then(() => { if (steer) backgroundForegroundWork(); windows.open(uuid, pending, { steer, timeoutMs }); },
          error => { unwritten = true; throw error; }), pending.promise]);
    } catch (error) {
      waitingSteers.delete(uuid);
      if (inputOwner === receiptOwner) invalidateFinalAssistantResult();
      throw unwritten && !error.delivery ? unsentDelivery(error) : error;
    } finally {
      clearTimeout(pending.timer);
    }
  }

  async function prepareSteering() {
    if (!active || cancelling) {
      const completed = !active && !stopped && !cancelling && outcome?.status === "completed";
      throw Object.assign(steeringRefusal("This Claude turn cannot accept steering now.", {
        messageCode: "assistant.claude.steeringUnavailable", finished: completed }),
        { delivery: "not-sent" });
    }
    // Claude Code acknowledges streamed input as queued and folds it into the
    // running turn after the current tool call, or starts it once the main
    // loop is idle. Interrupting instead would kill a running foreground tool;
    // send() moves such a tool to the background so the steer is read now.
    // The next input owns completion now: a result or task finishing before
    // it starts must not settle this turn with the previous answer.
    outcome = null;
    tasks.release();
    acceptedInput = null;
    clearFinalAssistantResult();
    const lease = epoch;
    await publish({ type: "diagnostic", stage: "steering_queued", pendingCommands: inFlight.size, backgroundTasks: tasks.count() });
    return lease;
  }

  // Stops one open background task with Claude's stop_task control; a stopped task never ends the turn as interrupted.
  function stopBackgroundTask(taskId) {
    return tasks.stop(taskId, (process ? process.getProcess()?.client : null) || steeringClient);
  }

  // A person's Stop (see stopClaudeTurn).
  function cancel(client, stopProcess, options) {
    return stopClaudeTurn(turnStop, client, stopProcess, options);
  }

  return Object.freeze({
    receive,
    read,
    stop,
    interrupt,
    readFinalAssistantResult,
    invalidateFinalAssistantResult,
    ...(entry ? { readResult, updateState, stopProcess, turnActive } : {}),
    ...(instructions ? {
      prepare: instructions.prepare,
      whenIdle: instructions.whenIdle,
      instructionArguments: instructions.instructionArguments,
      invalidateInstructions: instructions.invalidate
    } : {}),
    begin,
    holds,
    reset,
    send,
    notice: windows.notice,
    prepareSteering,
    stopBackgroundTask,
    cancel
  });
}
