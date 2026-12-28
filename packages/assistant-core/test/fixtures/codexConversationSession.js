import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createConversationRuntime, createFileConversationStorage } from "../../src/server/conversation/index.js";
import { createLocalConversationExecution } from "../../src/server/conversation/localExecution.js";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createSchema } from "json-rest-schema";
import { createAiConnectionResolver } from "../../../connectors-catalog/src/server/ai.js";
import { testEnvironment } from "../../../../tooling/test-support/testEnvironment.mjs";

// The Codex conversation session tests' shared fixture: each test's own fake Codex app-server (its directory,
// trace, history and account) and the helpers both session test files use. It keeps no state between tests.

export const configuration = { systemPrompt: "Keep these instructions fresh.", model: "test-model", effort: "high" };

export const input = { messageId: "first", text: "Hello" };

// A test whose native acknowledgement never arrives has this admission deadline; every other test keeps the
// product's, which only a hang reaches. It is also every Codex request's deadline, so it stays long enough for the
// answered ones on a busy host; the test holds these deadlines (holdDeadlines) and runs the unanswered one itself.
export const lostAcknowledgement = { admissionTimeoutMs: 2000 };

/** Whether the native trace holds the request `method` for `messageId`, which the fake never answers. */
export async function nativeReceived(f, method, messageId) {
  try {
    return (await f.trace()).some(row => row.method === method && row.params?.clientUserMessageId === messageId);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export function apiOptions() {
  return { connections: createAiConnectionResolver({ configuration: { schemaVersion: 1, registrations: {}, integrations: {
    assistant: { provider: "ai", accountMode: "shared", scopes: [], authentication: { method: "none" }, settings: { model: "opencode/mimo-v2.5-free" } }
  } }, authorize: () => ({ applicationId: "test", subjectId: "owner" }) }), fetch: async () => {
    const chunk = { choices: [{ index: 0, delta: { content: "API answer" }, finish_reason: "stop" }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  } };
}

export async function select(conversation, engine, operationId) {
  return conversation.select({ operationId, expectedSegmentId: (await conversation.read()).segmentId,
    engine, configuration: engine === "codex" ? configuration : { systemPrompt: "Continue this conversation.", integrationId: "assistant" } });
}

// Every test starts its own Codex app-server, so the runtime checks for its socket every 5 ms instead of every 100.
const startupChecks = { codexReadyPollMs: 5 };

export async function fixture(t, options = {}) {
  // Keep enough room for the runtime's nested Unix socket path even when the
  // host supplies a comparatively long temporary-directory prefix.
  // Short: the Codex app-server socket path under it must stay within the OS limit of 107 bytes.
  const directory = await mkdtemp(path.join(tmpdir(), "j"));
  const command = path.join(directory, "codex.mjs");
  const account = path.join(directory, "account.txt");
  const trace = path.join(directory, "trace.jsonl");
  await writeFile(account, "owner@example.test");
  // The runtime runs `codex debug models` before each new runtime directory's
  // app-server, so the fake answers it before loading what only the app-server uses.
  await writeFile(command, `#!${process.execPath}
    const args = process.argv.slice(2);
    const structuredResponse = ${JSON.stringify(options.structuredResponse || null)};
    const delayedFinal = ${JSON.stringify(options.completionBeforeDelayedFinal || null)};
    if (args.includes("debug") && args.includes("models")) {
      process.stdout.write(JSON.stringify({ models: [{ slug: "test-model", priority: 0 }] }));
      process.exit(0);
    }
    const { createServer } = await import("node:http");
    const { appendFileSync, readFileSync, writeFileSync, existsSync } = await import("node:fs");
    const { randomUUID } = await import("node:crypto");
    const { execFileSync } = await import("node:child_process");
    const { WebSocketServer } = await import(${JSON.stringify(import.meta.resolve("ws"))});
    const socket = args[args.indexOf("--listen") + 1].slice(7);
    const log = value => appendFileSync(process.env.TEST_TRACE, JSON.stringify(value) + "\\n");
    log({ args });
    const file = process.env.TEST_HISTORY;
    const saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
    const threads = new Map((saved?.threads || (saved ? [saved] : []))
      .map(thread => [thread.id, { thread, loaded: false, runningTurn: null }]));
    const save = () => {
      const histories = [...threads.values()].map(state => state.thread);
      writeFileSync(file, JSON.stringify(histories.length === 1 ? histories[0] : { threads: histories }));
    };
    const server = createServer();
    const wss = new WebSocketServer({ server });
    const toolRequests = new Map();
    let requestId = 0;
    wss.on("connection", ws => ws.on("message", async data => {
      const { id, method, params = {}, result, error } = JSON.parse(data);
      if (!method) {
        log({ toolResponse: { id, result, error } });
        const pending = toolRequests.get(id); toolRequests.delete(id);
        if (${Boolean(options.deferBudgetCompletion)} && id === "tool-request-" + ${Number(options.budgetFailureRequest) || 4}) {
          log({ budgetCompletion: { kind: "fourth-response", requestId: id,
            budgetFailure: !!error && /application tool-call limit/.test(error.message) } });
        }
        if (error) pending.reject(new Error(error.message)); else pending.resolve(result);
        return;
      }
      const state = threads.get(params.threadId) || { thread: null, loaded: false, runningTurn: null };
      let thread = state.thread;
      log({ method, params });
      const reply = result => ws.send(JSON.stringify({ id, result }));
      if (["thread/read", "thread/turns/list"].includes(method) && existsSync(file + ".unavailable")) {
        ws.send(JSON.stringify({ id, error: { code: -32000, message: "Native history is temporarily unavailable" } }));
        return;
      }
      const emit = (method, params) => {
        const notification = { method, params: { threadId: thread.id, ...params } };
        if (${Boolean(options.holdAfterToolRefusal)} || delayedFinal) log({ notification });
        ws.send(JSON.stringify(notification));
      };
      const callTool = (turn, tool, arguments_, foreign = false) => new Promise((resolve, reject) => {
        const id = "tool-request-" + (++requestId);
        toolRequests.set(id, { resolve, reject });
        if (${Boolean(options.oversizedNativeToolInput)} && tool === "assistant_action_execute") {
          log({ oversizedNativeToolRequest: { id, threadId: thread.id, turnId: turn.id,
            argumentsByteLength: Buffer.byteLength(JSON.stringify(arguments_)), inputValueByteLength: Buffer.byteLength(arguments_.input.value) } });
        }
        if (${Boolean(options.deferBudgetCompletion)} && requestId === ${Number(options.budgetFailureRequest) || 4}) {
          state.budgetFailureTurnId = turn.id;
          log({ budgetCompletion: { kind: "fourth-request", threadId: thread.id, turnId: turn.id, callId: turn.id + "-" + requestId } });
        }
        ws.send(JSON.stringify({ id, method: "item/tool/call", params: {
          threadId: foreign ? "another-thread" : thread.id, turnId: turn.id,
          callId: turn.id + "-" + requestId, tool, arguments: arguments_
        } }));
      });
      async function goalTurns() {
        if (!thread.goalsEnabled) return;
        const previous = state.runningTurn;
        while (previous?.status === "inProgress" && ws.readyState === 1) await new Promise(resolve => setTimeout(resolve, 5));
        for (let index = 0; index < 3; index++) {
          if (ws.readyState !== 1 || thread.goal?.status !== "active") return;
          const turn = { id: randomUUID(), status: "inProgress", items: [] };
          state.runningTurn = turn;
          thread.turns.push(turn); save(); emit("turn/started", { turn });
          if (thread.goal.objective === "tools goal" || thread.goal.objective === "endless tools goal") {
            try {
              await callTool(turn, "assistant_action_search", { query: "numbers" });
              await callTool(turn, "assistant_action_contract", { actionId: "numbers.read", version: 1 });
              // An endless goal keeps executing, whatever the results say, until a call fails.
              for (let call = 0; call < (thread.goal.objective === "endless tools goal" ? 30 : 1); call++) {
                await callTool(turn, "assistant_action_execute", { actionId: "numbers.read", version: 1, input: {} });
              }
            } catch (error) {
              turn.status = "failed"; save();
              const failedTurn = { ...turn, error: { message: error.message } };
              if (${Boolean(options.deferBudgetCompletion)} && state.budgetFailureTurnId === turn.id && /application tool-call limit/.test(error.message)) {
                log({ budgetCompletion: { kind: "failed-held", threadId: thread.id, turnId: turn.id } });
                while (!existsSync(file + ".budget-terminal-" + turn.id) && ws.readyState === 1) await new Promise(resolve => setTimeout(resolve, 5));
                log({ budgetCompletion: { kind: "failed-released", threadId: thread.id, turnId: turn.id } });
              }
              if (ws.readyState === 1) emit("turn/completed", { turnId: turn.id, turn: failedTurn });
              return;
            }
          }
          const item = { id: randomUUID(), type: "agentMessage", phase: "final_answer", text: "Goal reply " + (index + 1) };
          turn.items.push(item); save();
          emit("item/started", { turnId: turn.id, item });
          emit("item/completed", { turnId: turn.id, item });
          if (thread.goal.objective === "wait goal") return;
          thread.goal.tokensUsed += 15;
          if (index === 2) thread.goal.status = thread.goal.tokenBudget ? "budgetLimited" : "complete";
          save(); emit("thread/goal/updated", { turnId: turn.id, goal: thread.goal });
          turn.status = "completed"; save(); emit("turn/completed", { turn });
        }
      }
      if (method === "initialize") {
        while (process.env.TEST_STARTUP_WAIT && !existsSync(process.env.TEST_STARTUP_WAIT) && ws.readyState === 1) {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        if (ws.readyState === 1) reply({});
        return;
      }
      if (method === "initialized") return;
      if (method === "account/read") return reply({ account: { type: "chatgpt", email: readFileSync(process.env.TEST_ACCOUNT, "utf8") } });
      if (method === "config/read") return reply({ config: { mcp_servers: { ambient: {} } } });
      if (method === "hooks/list") {
        const flag = args.find(arg => arg.startsWith("hooks.PreToolUse="));
        const trusted = args.some(arg => arg.startsWith("hooks.state="));
        const hooks = [{ key: "ambient", source: "project", enabled: !trusted }];
        if (flag && !${Boolean(options.missingCommandHook)}) hooks.push({ key: "command", source: "sessionFlags",
          eventName: "preToolUse", handlerType: "command", currentHash: "sha256:owned", enabled: true,
          trustStatus: trusted ? "trusted" : "untrusted", command: JSON.parse(flag.match(/command=(.*),timeout=30/u)[1]) });
        return reply({ data: [{ cwd: params.cwds[0], hooks, errors: [] }] });
      }
      if (delayedFinal && ["thread/read", "thread/turns/list"].includes(method)) {
        const full = method === "thread/read" ? params.includeTurns !== false : params.itemsView === "full";
        const delayMs = full ? state.completionReadDelayMs || 0 : 0;
        if (delayMs) {
          // Freeze the actual stale full-history result BEFORE its slow read.
          const snapshot = structuredClone(method === "thread/read" ? { thread: { ...thread,
            status: { type: !state.loaded ? "notLoaded" : state.runningTurn?.status === "inProgress" ? "active" : "idle" } } }
            : { data: [...thread.turns].reverse(), nextCursor: null });
          state.completionReadDelayMs = 0;
          log({ historyReadHeld: { threadId: thread.id, turnId: state.runningTurn.id, delayMs } });
          // jskit-test: fixed-wait - the latency of a slow full-history read this stand-in simulates
          await new Promise(resolve => setTimeout(resolve, delayMs));
          log({ historyReadReturned: { threadId: thread.id, turnId: state.runningTurn.id } });
          return reply(snapshot);
        }
      }
      if (method === "thread/start") {
        thread = { id: randomUUID(), ...${JSON.stringify(options.historyMode === null ? {} : { historyMode: options.historyMode || "paginated" })}, modelProvider: params.modelProvider,
          environment: params.config.shell_environment_policy.set,
          goalsEnabled: params.config.features.goals, turns: [] };
        state.thread = thread; state.loaded = true; threads.set(thread.id, state); save();
        return reply({ thread, modelProvider: thread.modelProvider });
      }
      if (method === "thread/loaded/list") return reply({ data: [...threads.values()].filter(state => state.loaded).map(state => state.thread.id), nextCursor: null });
      if (method === "thread/read" && existsSync(file + ".unknown-provider")) return reply({ thread: { id: thread.id, status: { type: "idle" } } });
      if (method === "thread/read") return reply({ thread: { ...thread,
        status: { type: !state.loaded ? "notLoaded" : state.runningTurn?.status === "inProgress" ? "active" : "idle" } } });
      if (method === "thread/turns/list") return reply({ data: [...thread.turns].reverse(), nextCursor: null });
      if (method === "thread/resume") { state.loaded = true; thread.modelProvider = params.modelProvider;
        thread.environment = params.config.shell_environment_policy.set;
        thread.goalsEnabled = params.config.features.goals; save(); return reply({ thread, modelProvider: thread.modelProvider }); }
      if (method === "thread/shellCommand") {
        const turn = { id: randomUUID(), status: "completed", items: [] };
        const item = { id: randomUUID(), type: "commandExecution", command: params.command, exitCode: 0,
          aggregatedOutput: execFileSync("/bin/sh", ["-c", params.command], {
            env: { ...process.env, ...thread.environment }, encoding: "utf8"
          }) };
        turn.items.push(item);
        thread.turns.push(turn); save();
        emit("turn/started", { turn });
        emit("item/started", { turnId: turn.id, item });
        emit("item/completed", { turnId: turn.id, item });
        emit("turn/completed", { turn });
        return reply({});
      }
      if (method === "thread/goal/get") return reply({ goal: thread?.goal || null });
      if (method === "thread/unsubscribe") { if (!existsSync(file + ".retained-subscriber")) state.loaded = false; return reply({ status: "unsubscribed" }); }
      if (method === "turn/interrupt") {
        if (existsSync(file + ".refuse-interrupt")) {
          ws.send(JSON.stringify({ id, error: { code: -32602, message: "Controlled native interrupt refusal" } }));
          return;
        }
        if (state.runningTurn?.id === params.turnId) state.runningTurn.status = "interrupted";
        save();
        const answerAfterMs = ${JSON.stringify(options.interruptAnsweredAfterMs ?? null)};
        if (answerAfterMs !== null && state.runningTurn?.id === params.turnId) {
          // Codex reports the interrupted turn before it answers the interrupt request.
          emit("turn/completed", { turn: { ...state.runningTurn } });
          // jskit-test: fixed-wait - the delay this stand-in app server answers an interrupt whose completion it sent, before or after the failure-detail grace
          await new Promise(resolve => setTimeout(resolve, answerAfterMs));
          return reply({});
        }
        reply({});
        if (state.runningTurn?.id === params.turnId) {
          const interruptedTurn = { ...state.runningTurn };
          if (${Boolean(options.deferBudgetCompletion)} && state.budgetFailureTurnId === params.turnId) {
            log({ budgetCompletion: { kind: "interrupted-held", threadId: thread.id, turnId: params.turnId } });
            while (!existsSync(file + ".budget-terminal-" + params.turnId) && ws.readyState === 1) await new Promise(resolve => setTimeout(resolve, 5));
            log({ budgetCompletion: { kind: "interrupted-released", threadId: thread.id, turnId: params.turnId } });
          }
          if (existsSync(file + ".hold-interrupted")) {
            log({ interruptHeld: params.turnId });
            while (existsSync(file + ".hold-interrupted") && ws.readyState === 1) await new Promise(resolve => setTimeout(resolve, 5));
          }
          if (ws.readyState === 1) emit("turn/completed", { turn: interruptedTurn });
        }
        return;
      }
      if (method === "thread/goal/clear") {
        thread.goal = null; save(); reply({}); emit("thread/goal/cleared", {}); return;
      }
      if (method === "thread/goal/set") {
        if (params.objective === "rejected goal") return ws.send(JSON.stringify({ id, error: { code: -32602, message: "Goal rejected" } }));
        const now = Math.floor(Date.now() / 1000);
        thread.goal = params.objective ? { threadId: thread.id, objective: params.objective, status: params.status,
          createdAt: now, updatedAt: now, tokensUsed: 0, timeUsedSeconds: 0, tokenBudget: params.tokenBudget ?? null }
          : { ...thread.goal, status: params.status, updatedAt: now };
        save();
        if (params.objective !== "lost goal") reply({ goal: thread.goal });
        emit("thread/goal/updated", { goal: thread.goal });
        if (params.status !== "active") return;
        await goalTurns();
        return;
      }
      if (method === "thread/inject_items" || method === "thread/name/set") return reply({});
      if (method === "turn/steer") {
        const turn = thread.turns.at(-1);
        const text = params.input[0].text;
        if (text === "rejected-steer" || turn.status !== "inProgress" || params.expectedTurnId !== turn.id) {
          return ws.send(JSON.stringify({ id, error: { code: -32602, message: "Steering rejected" } }));
        }
        turn.items.push({ id: "steering-user", type: "userMessage", clientId: params.clientUserMessageId, content: params.input });
        save();
        if (text === "lost-steer") return;
        if (text === "late-steer") {
          // Codex has the steer but answers for it only after the host's window: its receipt and answer wait for the test.
          while (!existsSync(file + ".release-late-steer") && ws.readyState === 1) await new Promise(resolve => setTimeout(resolve, 5));
          if (ws.readyState !== 1) return;
        }
        reply({ turnId: turn.id });
        if (turn.items.some(item => item.id === "before-steer")) emit("item/agentMessage/delta", { turnId: turn.id, itemId: "before-steer", delta: " late old text" });
        emit("item/completed", { turnId: turn.id, item: turn.items.at(-1) });
        const answer = { id: "after-steer", type: "agentMessage", phase: "final_answer", text: "Steered: " + text };
        turn.items.push(answer);
        emit("item/started", { turnId: turn.id, item: answer });
        emit("item/agentMessage/delta", { turnId: turn.id, itemId: answer.id, delta: answer.text });
        emit("item/completed", { turnId: turn.id, item: answer });
        turn.status = "completed"; save();
        emit("turn/completed", { turnId: turn.id, turn });
        return;
      }
      if (method === "turn/start") {
        // What the person wrote, after the speaker line a shared conversation's message starts with.
        const sent = params.input[0].text;
        const text = sent.startsWith("[Message from ") ? sent.slice(sent.indexOf(String.fromCharCode(10)) + 1) : sent;
        if (text === "rejected") return ws.send(JSON.stringify({ id, error: { code: -32602, message: "Turn rejected" } }));
        const turn = { id: randomUUID(), status: "inProgress", items: [{ id: "user", type: "userMessage", clientId: params.clientUserMessageId, content: params.input }] };
        state.runningTurn = turn;
        thread.turns.push(turn); save();
        emit("turn/started", { turn });
        if (text === "lost") return;
        reply({ turn });
        // Like Codex, confirm the user's input as a completed turn item before any of the turn's output.
        emit("item/completed", { turnId: turn.id, item: turn.items[0] });
        const emitTurn = (method, value) => emit(method, { turnId: turn.id, ...value });
        if (text === "native-goal") {
          const now = Math.floor(Date.now() / 1000);
          thread.goal = { threadId: thread.id, objective: ${JSON.stringify(options.nativeGoalObjective || "A goal from native create_goal")}, status: "active",
            createdAt: now, updatedAt: now, tokensUsed: 0, timeUsedSeconds: 0, tokenBudget: null };
          save(); emit("thread/goal/updated", { goal: thread.goal });
        }
        if (text === "wait") return;
        if (text === "steering") {
          const answer = { id: "before-steer", type: "agentMessage", phase: "final_answer", text: "Initial progress" };
          turn.items.push(answer); save();
          emitTurn("item/started", { item: answer });
          emitTurn("item/agentMessage/delta", { itemId: answer.id, delta: answer.text });
          return;
        }
        if (text === "phases") {
          emitTurn("item/started", { item: { id: "compact", type: "contextCompaction" } });
          emitTurn("item/completed", { item: { id: "compact", type: "contextCompaction" } });
          emitTurn("error", { error: { message: "Temporarily unavailable" }, willRetry: true });
        }
        if (text === "failed") { turn.status = "failed"; save(); emitTurn("turn/completed", { turn: { ...turn, error: { message: "Model unavailable" } } }); return; }
        // A provider error that Codex will not retry, while its turn is still active: the run's cleanup interrupts it.
        if (text === "error-only-active") { emitTurn("error", { error: { message: "Model unavailable" }, willRetry: false }); return; }
        if (text === "disconnect") { setTimeout(() => ws.close(), 50); return; }
        if (delayedFinal) {
          // The REAL query-contract request joins active.inputReady; it never
          // invokes numbers.read or simulates native/application admission.
          await callTool(turn, "assistant_action_contract", { actionId: "numbers.read", version: 1 });
          state.completionReadDelayMs = delayedFinal.readDelayMs;
          turn.status = "completed"; save();
          emitTurn("turn/completed", { turn: { id: turn.id, status: turn.status } });
          setTimeout(() => {
            if (ws.readyState !== 1) return;
            const answer = { id: "answer", type: "agentMessage", phase: "final_answer", text: delayedFinal.text };
            turn.items.push(answer); save();
            emitTurn("item/completed", { item: answer });
          }, delayedFinal.delayMs);
          return;
        }
        let toolAnswer;
        if (text === "tools" || text === "foreign-tool") {
          const invoke = (tool, arguments_) => callTool(turn, tool, arguments_, text === "foreign-tool");
          try {
            await invoke("assistant_action_search", { query: "numbers" });
            await invoke("assistant_action_contract", { actionId: "numbers.read", version: 1 });
            const result = await invoke("assistant_action_execute", { actionId: "numbers.read", version: 1,
              input: ${JSON.stringify(options.oversizedNativeToolInput || {})} });
            toolAnswer = result.contentItems[0].text;
          } catch (error) {
            if (${Boolean(options.holdAfterToolRefusal)}) {
              log({ heldToolRefusal: { threadId: thread.id, turnId: turn.id, message: error.message } });
              return;
            }
            turn.status = "failed"; save();
            if (ws.readyState === 1) emitTurn("turn/completed", { turn: { ...turn, error: { message: error.message } } });
            return;
          }
        }
        const split = text.startsWith("blocks");
        const phase = text === "blocks-without-phase" ? "" : "final_answer";
        if (split) {
          const progress = { id: "progress", type: "agentMessage", text: "Checking the numbers." };
          turn.items.push(progress);
          emitTurn("item/started", { item: progress });
          emitTurn("item/agentMessage/delta", { itemId: progress.id, delta: progress.text });
          emitTurn("item/completed", { item: progress });
          const tool = { id: "tool", type: "commandExecution" };
          turn.items.push(tool); emitTurn("item/started", { item: tool });
        }
        emitTurn("item/started", { item: { id: "answer", type: "agentMessage", phase } });
        // The driver writes each reasoning fragment that is not waiting behind a running write, so two fragments make one
        // thinking write or two as their delivery meets its writes: a cost measurement takes the reasoning in one.
        for (const delta of ${Boolean(options.oneReasoningFragment)} ? ["Reasoning summary"] : ["Reasoning", " summary"]) {
          emitTurn("item/reasoning/summaryTextDelta", { itemId: "reasoning", delta });
        }
        const answerText = toolAnswer || (structuredResponse ? JSON.stringify(structuredResponse) : "Answer: " + text);
        emitTurn("item/agentMessage/delta", { itemId: "answer", delta: structuredResponse ? answerText.slice(0, 8) : "Answer: " });
        const answer = { id: "answer", type: "agentMessage", phase, text: answerText };
        turn.items.push(answer);
        emitTurn("item/completed", { item: answer });
        if (split) {
          const tail = { id: "tail", type: "agentMessage", phase, text: "The second paragraph." };
          turn.items.push(tail);
          emitTurn("item/started", { item: tail });
          emitTurn("item/agentMessage/delta", { itemId: tail.id, delta: tail.text });
          emitTurn("item/completed", { item: tail });
        }
        turn.status = "completed"; save();
        if (split) emitTurn("task_complete", { last_agent_message: answer.text + "\\n\\nThe second paragraph." });
        emitTurn("turn/completed", { turn });
        if (text === "native-goal") await goalTurns();
        return;
      }
      ws.send(JSON.stringify({ id, error: { code: -32601, message: "Unsupported method: " + method } }));
    }));
    server.listen(socket);
  `, { mode: 0o700 });
  const disk = createFileConversationStorage({ directory: path.join(directory, "storage") });
  const storageFile = path.join(directory, "storage", `${createHash("sha256").update("conversation").digest("hex")}.json`);
  const checkpoints = [];
  const originalBacking = options.storage ? options.storage(disk) : disk;
  const backing = options.deferBudgetCompletion ? { read: originalBacking.read, async write(scope, callback) {
    const result = await originalBacking.write(scope, callback);
    const run = (await disk.read(scope, transaction => transaction.readMetadata())).runtime?.binding?.codexAppServerRun;
    if (scope === "conversation" && run?.outerTurnId === "bounded-goal" && run.providerThreadId && run.providerTurnId &&
        run.active === false && ["interrupted", "failed"].includes(run.state)) {
      await writeFile(path.join(directory, "history.json") + ".budget-terminal-" + run.providerTurnId,
        JSON.stringify({ threadId: run.providerThreadId, turnId: run.providerTurnId, outerTurnId: run.outerTurnId }));
    }
    return result;
  } } : originalBacking;
  const storage = options.checkpoints ? { read: backing.read, async write(scope, callback) {
    const result = await backing.write(scope, callback);
    checkpoints.push(JSON.parse(await readFile(storageFile, "utf8")));
    return result;
  } } : backing;
  const runtimes = [];
  const execution = options.execution || createLocalConversationExecution();
  t.after(async () => {
    try { for (const runtime of runtimes) await runtime.close(); }
    finally {
      // A supplied execution host is closed here too (its test may close it
      // again): its native processes must stop before their folder is removed.
      await execution.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  // A test-only environment: the stand-in Codex never sees the shell's keys.
  const env = testEnvironment({ HOME: directory, CODEX_HOME: path.join(directory, "codex"), TEST_TRACE: trace, TEST_ACCOUNT: account,
    TEST_HISTORY: path.join(directory, "history.json"), ...options.environment });
  function runtime({ nativeTools = options.nativeTools } = {}) {
    const value = createConversationRuntime({ engine: "codex", storage, authorize: options.authorize || (() => true),
      onDeliveryTiming: options.onDeliveryTiming, messageAuthor: options.messageAuthor,
      actions: options.actions, connections: options.connections, fetch: options.fetch, attachments: options.attachments,
      host: { workdir: directory, runtimeDirectory: directory, env, commands: { codex: command }, execution, nativeTools, commandWrapper: options.commandWrapper },
      limits: { ...startupChecks, ...options.limits } });
    runtimes.push(value);
    return value;
  }
  const first = runtime();
  const conversation = await first.open({ id: "conversation", configuration: options.configuration || configuration, context: options.context });
  return { directory, storage, account, runtime, first, conversation, checkpoints,
    driverOptions: { connections: options.connections,
      host: { workdir: directory, runtimeDirectory: directory, env, commands: { codex: command }, execution, nativeTools: options.nativeTools, commandWrapper: options.commandWrapper },
      limits: { ...startupChecks, ...options.limits } },
    async restore(checkpoint) {
      assert.ok(checkpoint);
      await first.close();
      // Restore application persistence while retaining native history.
      await writeFile(storageFile, JSON.stringify(checkpoint));
    },
    // The fake Codex appends each row while a test may poll the trace: a last line without its newline is still
    // being written, so only ended lines are rows.
    async trace() {
      const text = await readFile(trace, "utf8");
      return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map(line => JSON.parse(line));
    } };
}

// `kind`: "command" for an action whose failure may have changed something (an uncertain effect); a query's failure
// changed nothing, so its outcome is known.
export function applicationActions(execute, kind = "query") {
  const actions = createActionCatalogue();
  actions.register({ contributorId: "test.tools", domain: "numbers", actions: [{
    id: "numbers.read", version: 1, kind, channels: ["automation"], surfaces: ["app"],
    permission: { require: "all", permissions: ["numbers.read"] },
    input: { schema: createSchema({}), mode: "replace" },
    output: { schema: createSchema({ value: { type: "number", required: true } }), mode: "replace" }, execute
  }] });
  return actions;
}
