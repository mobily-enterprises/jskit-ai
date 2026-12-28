import assert from "node:assert/strict";
import test from "node:test";
import { createSchema } from "json-rest-schema";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { createConversationRuntime, createMemoryConversationStorage } from "../src/server/conversation/index.js";
import { createServiceToolCatalog } from "../src/server/lib/serviceToolCatalog.js";
import { REFUSALS_WITHOUT_STEP, createConversationTools } from "../src/server/conversation/tools.js";
import { checkTexts } from "@jskit-ai/agent/server";

const configuration = { systemPrompt: "Use the available application operations when needed.", integrationId: "assistant" };
const context = { actor: { id: "owner" }, surface: "app", applicationId: "test", subjectId: "owner" };
const message = { messageId: "request-one", text: "Add two and three." };
const call = { id: "call_one", name: "", arguments: '{"left":2,"right":3}' };
const frame = (delta, finish_reason = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
function response({ name, id = call.id, text = "The total is five." } = {}) {
  return new Response(name ? frame({ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: call.arguments } }] }) + frame({}, "tool_calls")
    : frame({ content: text }) + frame({}, "stop"), { headers: { "content-type": "text/event-stream" } });
}
function actionCatalog(execute, kind = "command") {
  const actions = createActionCatalogue();
  actions.register({ contributorId: "test.tools", domain: "test", actions: [{
    id: "numbers.add", version: 1, kind, channels: ["automation"], surfaces: ["app"],
    permission: { require: "authenticated" },
    input: { schema: createSchema({ left: { type: "number", required: true }, right: { type: "number", required: true } }), mode: "replace" },
    output: { schema: createSchema({ total: { type: "number", required: true } }), mode: "replace" }, execute
  }] });
  return actions;
}
async function fixture(t, options = {}) {
  const observed = { requests: [], events: [], executions: [], allowed: true };
  const storage = options.storage || createMemoryConversationStorage();
  const actions = actionCatalog(async input => {
    observed.executions.push(input);
    const saved = await storage.read("one", async transaction => transaction.readTurn((await transaction.listTurnIds()).at(-1)));
    assert.equal(saved.metadata.applicationTools.at(-1).status, "running", "Reservation must precede the application effect");
    return options.execute ? options.execute(input) : { total: 5 };
  }, options.kind);
  const name = createServiceToolCatalog(actions).resolveToolSet(context).tools[0].name;
  const runtime = createConversationRuntime({ storage, actions, toolPolicy: options.toolPolicy, limits: options.limits,
    persistCommentary: options.persistCommentary ?? true,
    authorize: ({ operation }) => operation !== "tool" || observed.allowed,
    connections: { resolve: async () => ({ providerId: "test", model: "exact-model", sdkPackage: "@ai-sdk/openai-compatible", apiKey: "test", baseURL: "http://test.invalid/v1" }) },
    fetch: (_url, request) => {
      const body = JSON.parse(request.body);
      observed.requests.push(body);
      return options.response?.(body, observed.requests.length, name, request.signal) || response(observed.requests.length === 1 ? { name } : {});
    }
  });
  t.after(() => runtime.close());
  const conversation = await runtime.open({ id: "one", context, configuration });
  await conversation.subscribe(event => observed.events.push(event));
  return { runtime, conversation, storage, observed, name };
}

test("API tools use authorized action contracts, save results and resume the same model turn", async t => {
  const f = await fixture(t);
  await f.conversation.send(message);
  const result = await f.conversation.wait();
  assert.equal(result.capabilities.tools, true);
  assert.equal(result.conversationLog.length, 1);
  assert.equal(result.conversationLog[0].assistant.text, "The total is five.");
  assert.deepEqual(result.conversationLog[0].metadata.applicationTools[0].result, { ok: true, result: { total: 5 } });
  assert.equal(f.observed.executions.length, 1);
  assert.equal(f.observed.requests.length, 2);
  assert.equal(f.observed.requests[1].model, "exact-model");
  assert.deepEqual(JSON.parse(f.observed.requests[1].messages.at(-1).content), { total: 5 });
  assert.deepEqual(f.observed.events.filter(event => event.type === "tool").map(event => event.call.status), ["running", "complete"]);
  await f.conversation.send({ messageId: "next", text: "What did you just calculate?" });
  await f.conversation.wait();
  assert.equal(f.observed.requests[2].messages.filter(message => message.role === "tool").length, 1, "Tool receipts survive into subsequent model context");
  assert.deepEqual(JSON.parse(f.observed.requests[2].messages.find(message => message.role === "tool").content), { total: 5 });
  assert.equal(f.observed.executions.length, 1);
  assert.equal((await f.conversation.send(message)).duplicate, true);
});

// Carried from assistant-runtime's original split-tag lifecycle case. Only the
// action name/arguments and confirmed API framing adapt to the common fixture.
// A call written out as text never runs: the reply carries on once, told so, and
// the model then calls the action itself.
test("split internal tags and tool arguments never become common answer deltas", async t => {
  const f = await fixture(t, { response: (_body, round, name) => round === 1 ? new Response([
    "<th", "ink>private reasoning", "</thi", "nk>", "<｜DSML｜function_",
    `calls><｜DSML｜invoke name="${name}">`, call.arguments,
    "</｜DSML｜invoke></｜DSML｜function_calls>"
  ].map(content => frame({ content })).join("") + frame({}, "stop"), {
    headers: { "content-type": "text/event-stream" }
  }) : round === 2 ? response({ name }) : response({ text: "The search is complete." }) });
  await f.conversation.send(message);
  const result = await f.conversation.wait();
  assert.deepEqual(f.observed.executions, [{ left: 2, right: 3 }]);
  assert.equal(f.observed.requests[1].messages.at(-2).content, checkTexts("the app").markup, "The check comes last, before the engine's state note");
  assert.deepEqual(f.observed.events.filter(event => event.type === "message" && event.status !== "complete")
    .map(event => event.text), ["The search is complete."]);
  assert.equal(result.conversationLog[0].assistant.text, "The search is complete.");
});

test("text-encoded calls never run or reach the person, even when written again after the check", async t => {
  const f = await fixture(t, { response: (_body, round, name) => round < 3 ? new Response(frame({ content:
    `<function_calls><invoke name="${name}">${round === 1 ? call.arguments : '{"left":4,"right":5}'}</invoke></function_calls>`
  }) + frame({}, "stop"), { headers: { "content-type": "text/event-stream" } }) : response() });
  await f.conversation.send(message);
  const result = await f.conversation.wait();
  assert.deepEqual(f.observed.executions, []);
  assert.equal(f.observed.requests.length, 2, "The check sends the reply back once");
  assert.equal(f.observed.requests[1].messages.at(-2).content, checkTexts("the app").markup, "The check comes last, before the engine's state note");
  assert.deepEqual(result.conversationLog[0].metadata.applicationTools, []);
  assert.equal(f.observed.events.some(event => event.type === "message" && /invoke|function_calls/u.test(event.text)), false);
});

test("text-encoded calls still require confirmed completion and raw-output limits", async t => {
  for (const oversized of [false, true]) {
    const f = await fixture(t, { limits: oversized ? { maxOutputCharacters: 100 } : {},
      response: (_body, _round, name) => new Response(frame({ content:
        // Inline <think> reasoning is reasoning, bounded by tokens; the limit counts reply text.
        (oversized ? "Working on it. ".repeat(10) : "") +
        `<function_calls><invoke name="${name}">${call.arguments}</invoke></function_calls>`
      }) + (oversized ? frame({}, "stop") : ""), { headers: { "content-type": "text/event-stream" } }) });
    await f.conversation.send(message);
    const result = await f.conversation.wait();
    assert.equal(f.observed.executions.length, 0);
    assert.equal(result.conversationLog[0].metadata.runtime.status, "failed");
    assert.match(result.error, oversized ? /response limit/ : /ended without a finish reason/);
  }
});

test("structured calls without a native ID are not made safe by parser-generated IDs", async t => {
  const f = await fixture(t, { response: (_body, _round, name) => new Response(frame({ tool_calls: [{
    index: 0, function: { name, arguments: call.arguments }
  }] }) + frame({}, "tool_calls"), { headers: { "content-type": "text/event-stream" } }) });
  await f.conversation.send(message);
  const result = await f.conversation.wait();
  assert.equal(f.observed.executions.length, 0);
  assert.equal(result.conversationLog[0].metadata.runtime.status, "failed");
  assert.match(result.error, /Expected 'id' to be a string\./u, "the call is refused for its missing ID");
});

test("API answer parsing preserves code indentation and blank lines", async t => {
  const text = "Example:\n\n```python\nif ready:\n    run()\n```";
  const f = await fixture(t, { response: () => response({ text }) });
  await f.conversation.send(message);
  assert.equal((await f.conversation.wait()).conversationLog[0].assistant.text, text);
});

test("revocation after model admission prevents an application operation", async t => {
  const f = await fixture(t);
  f.observed.allowed = false;
  await f.conversation.send(message);
  const result = await f.conversation.wait();
  assert.equal(f.observed.executions.length, 0);
  assert.equal(f.observed.requests.length, 1);
  assert.equal(result.conversationLog[0].metadata.runtime.status, "failed");
  assert.match(result.error, /not available to this identity/);
});

test("tool progress and the final answer keep distinct identities from streaming into saved history", async t => {
  const f = await fixture(t, { response: (_body, round, name) => round === 1 ? new Response(
    frame({ content: "I will check. " }) + frame({ content: "Adding the numbers." }) +
    frame({ tool_calls: [{ index: 0, id: call.id, type: "function", function: { name, arguments: call.arguments } }] }) +
    frame({}, "tool_calls"), { headers: { "content-type": "text/event-stream" } }) : response() });
  await f.conversation.send(message);
  const result = await f.conversation.wait();
  const turn = result.conversationLog[0];
  const messages = f.observed.events.filter(event => event.type === "message");
  const progress = messages.filter(event => event.text.startsWith("I will check."));
  const answer = messages.filter(event => event.text === "The total is five.");
  assert.equal(new Set(progress.map(event => event.messageId)).size, 1);
  assert.equal(progress.at(-1).status, "complete");
  assert.equal(progress.at(-1).role, "commentary");
  assert.equal(turn.commentary[0].messageId, progress[0].messageId);
  assert.equal(turn.assistant.messageId, answer[0].messageId);
  assert.notEqual(turn.assistant.messageId, turn.commentary[0].messageId);
  assert.deepEqual([...new Set(progress.map(event => event.outputId))], [progress[0].messageId]);
  assert.deepEqual([...new Set(answer.map(event => event.outputId))], [answer[0].messageId]);
  assert.equal(turn.commentary[0].outputId, progress[0].outputId);
  assert.equal(turn.assistant.outputId, answer[0].outputId);
  assert.equal(answer.at(-1).status, "complete");
  assert.equal(messages.some(event => !event.text), false, "A tool round must not clear an already spoken reply");
  await f.conversation.send({ messageId: "another", text: "Repeat that." });
  const next = await f.conversation.wait();
  assert.notEqual(next.conversationLog[1].assistant.messageId, turn.assistant.messageId);
  assert.notEqual(next.conversationLog[1].assistant.outputId, turn.assistant.outputId);
});

test("the runtime applies application tool policy to schemas and an unsolicited model call", async t => {
  const f = await fixture(t, { toolPolicy: ({ kind, context: actual }) => {
    assert.deepEqual(actual.actor, context.actor);
    return kind === "query";
  } });
  await f.conversation.send(message);
  const result = await f.conversation.wait();
  assert.equal((f.observed.requests[0].tools || []).length, 0);
  assert.equal(f.observed.executions.length, 0);
  assert.equal(f.observed.requests.length, 2);
  assert.equal((f.observed.requests[1].tools || []).length, 0);
  assert.equal(result.conversationLog[0].metadata.runtime.status, "complete");
  assert.equal(result.error, "");
  assert.equal(result.conversationLog[0].assistant.text, "The total is five.");
  // The engine answers a call to a tool it was not given as a tool error; no
  // application receipt is made, since nothing could run.
  assert.deepEqual(result.conversationLog[0].metadata.applicationTools, []);
  const feedback = f.observed.requests[1].messages.filter(message => message.role === "tool");
  assert.equal(feedback.length, 1);
  assert.equal(feedback[0].tool_call_id, call.id);
  assert.match(feedback[0].content, new RegExp(`unavailable tool '${f.name}'`, "u"));
});

test("incomplete model tool streams cannot execute application actions", async t => {
  const f = await fixture(t, { response: (_body, _round, name) => new Response(frame({ tool_calls: [{
    index: 0, id: call.id, type: "function", function: { name, arguments: call.arguments }
  }] }), { headers: { "content-type": "text/event-stream" } }) });
  await f.conversation.send(message);
  const result = await f.conversation.wait();
  assert.equal(f.observed.executions.length, 0);
  assert.equal(result.conversationLog[0].metadata.runtime.status, "failed");
  assert.match(result.error, /ended without a finish reason/u, "the turn fails because the stream never finished");
});

// A model that asks for `perStep(round)` calls to the action in each step it is offered tools, and answers once a
// step withholds them (tool_choice "none"); a check of its answer's claims finds none unsupported.
function callingSteps(perStep, { obeys = true } = {}) {
  return (body, round, name) => {
    if (!body.stream) return Response.json({ id: "check", object: "chat.completion", created: 0, model: "exact-model",
      choices: [{ index: 0, message: { role: "assistant", content: '{"unsupported": []}' }, finish_reason: "stop" }] });
    if (body.tool_choice === "none" && obeys) return response({ text: "The totals are five each; I could not add the rest." });
    const calls = Array.from({ length: perStep(round) }, (_, index) => ({ index, id: `call_${round}_${index}`, type: "function",
      function: { name, arguments: call.arguments } }));
    return new Response(frame({ tool_calls: calls }) + frame({}, "tool_calls"), { headers: { "content-type": "text/event-stream" } });
  };
}

test("tool limits bound continuation even when the model keeps requesting actions", async t => {
  const f = await fixture(t, { limits: { maxToolCalls: 2, maxSteps: 5 }, response: callingSteps(() => 1, { obeys: false }) });
  await f.conversation.send(message);
  const result = await f.conversation.wait();
  assert.equal(f.observed.executions.length, 2);
  assert.equal(f.observed.requests.length, 3, "Two steps, then the final step, whose call does not run");
  assert.equal(f.observed.requests[2].tool_choice, "none");
  assert.match(result.error, /tool-call limit/);
  assert.equal(result.conversationLog[0].metadata.runtime.status, "failed");
});

test("a model asking for two calls a step ends near the tool-call limit with a reply written without tools, and no call past the limit runs", async t => {
  const f = await fixture(t, { limits: { maxToolCalls: 5 }, response: callingSteps(() => 2) });
  await f.conversation.send(message);
  const result = await f.conversation.wait();
  assert.equal(f.observed.executions.length, 4, "Two steps of two calls; a third would pass the limit of five");
  const steps = f.observed.requests.filter(body => body.stream);
  assert.deepEqual(steps.map(body => body.tool_choice === "none"), [false, false, true], "The third step withholds the tools");
  assert.match(steps[2].messages.at(-1).content, /answer the person from what you have gathered/u);
  assert.equal(result.error, "");
  assert.equal(result.conversationLog[0].metadata.runtime.status, "complete");
  assert.equal(result.conversationLog[0].assistant.text, "The totals are five each; I could not add the rest.");
  assert.equal(result.conversationLog[0].metadata.applicationTools.length, 4);
});

test("a step asking for more calls than are left runs only those left, and the next step answers without tools", async t => {
  const f = await fixture(t, { limits: { maxToolCalls: 3 }, response: callingSteps(round => round === 1 ? 1 : 3) });
  await f.conversation.send(message);
  const result = await f.conversation.wait();
  assert.equal(f.observed.executions.length, 3, "No call past the limit runs");
  const steps = f.observed.requests.filter(body => body.stream);
  assert.deepEqual(steps.map(body => body.tool_choice === "none"), [false, false, true]);
  assert.match(steps[2].messages.filter(message => message.role === "tool").at(-1).content, /Not run/u);
  assert.equal(result.conversationLog[0].metadata.runtime.status, "complete");
  assert.equal(result.conversationLog[0].metadata.applicationTools.length, 3);
});

test("a turn that reaches its tool-call limit exactly at a step's end answers in one more step, without tools", async t => {
  const f = await fixture(t, { limits: { maxToolCalls: 4 }, response: callingSteps(() => 2) });
  await f.conversation.send(message);
  const result = await f.conversation.wait();
  assert.equal(f.observed.executions.length, 4);
  const steps = f.observed.requests.filter(body => body.stream);
  assert.deepEqual(steps.map(body => body.tool_choice === "none"), [false, false, true]);
  assert.equal(result.error, "");
  assert.equal(result.conversationLog[0].metadata.runtime.status, "complete");
  assert.equal(result.conversationLog[0].assistant.text, "The totals are five each; I could not add the rest.");
});

test("by default the step limit leaves room for every call and the final step, so the call limit ends the turn", async t => {
  const f = await fixture(t, { limits: { maxToolCalls: 45 }, response: callingSteps(() => 1) });
  await f.conversation.send(message);
  const result = await f.conversation.wait();
  assert.equal(f.observed.executions.length, 45, "More calls than the engine's former 40 steps");
  const steps = f.observed.requests.filter(body => body.stream);
  assert.equal(steps.length, 46);
  assert.equal(steps.at(-1).tool_choice, "none");
  assert.equal(result.conversationLog[0].metadata.runtime.status, "complete");
});

test("a tool set's maxToolCalls is its tools' call limit; a native engine's calls past it are refused within the step that went past it", async () => {
  let executions = 0;
  const catalog = createServiceToolCatalog(actionCatalog(async () => { executions++; return { total: 5 }; }), { maxToolCalls: 2 });
  const toolSet = catalog.resolveToolSet(context);
  assert.equal(toolSet.limits.maxToolCalls, 2);
  const name = toolSet.tools[0].name;
  const create = () => createConversationTools({ catalog, toolSet, context, signal: new AbortController().signal, transient: true, maximumCalls: 32 });
  const tools = create();
  assert.equal(tools.maximumCalls, 2, "The tool set's limit, not the runtime's");
  for (const id of ["one", "two"]) assert.equal((await tools.execute({ ...call, id, name }, { step: "reply-1" })).ok, true);
  for (const id of ["three", "four"]) {
    const refused = await tools.execute({ ...call, id, name }, { step: "reply-2" });
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, "assistant_tool_call_limit");
    assert.match(refused.error.message, /answer the person from what you have gathered, and say what you could not check/u);
  }
  assert.equal(executions, 2, "A refused call does not run");
  await assert.rejects(tools.execute({ ...call, id: "five", name }, { step: "reply-3" }), { messageCode: "assistant.conversation.toolCallLimit" });
  assert.equal(tools.records().length, 2, "Refused calls are not recorded");
  const unstepped = create();
  await unstepped.execute({ ...call, id: "one", name });
  await unstepped.execute({ ...call, id: "two", name });
  // An engine that names no step (Codex) has its calls past the limit refused, up to the bound, and the next ends the turn.
  assert.equal(REFUSALS_WITHOUT_STEP, 8);
  for (let index = 1; index <= REFUSALS_WITHOUT_STEP; index += 1) {
    const refused = await unstepped.execute({ ...call, id: `past-${index}`, name });
    assert.equal(refused.error.code, "assistant_tool_call_limit");
    assert.match(refused.error.message, /Call no more tools: answer the person from what you have gathered/u);
  }
  assert.equal(executions, 4, "A refused call does not run");
  await assert.rejects(unstepped.execute({ ...call, id: "endless", name }), { messageCode: "assistant.conversation.toolCallLimit" });
  assert.equal(executions, 4);
});

test("cancel waits for an admitted application action to settle and saves its result", async t => {
  const entered = Promise.withResolvers(), complete = Promise.withResolvers();
  const f = await fixture(t, { execute: () => { entered.resolve(); return complete.promise; } });
  await f.conversation.send(message);
  await entered.promise;
  let stopped = false;
  const stopping = f.conversation.cancel().then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false);
  complete.resolve({ total: 5 });
  await stopping;
  const result = await f.conversation.read();
  assert.equal(result.conversationLog[0].metadata.runtime.status, "cancelled");
  assert.equal(result.conversationLog[0].metadata.applicationTools[0].result.result.total, 5);
  assert.equal(f.observed.requests.length, 1);
});

test("retrySave persists an action result after disk failure without replaying it", async t => {
  const memory = createMemoryConversationStorage();
  let unavailable = false;
  const storage = { ...memory, write(scope, operation) {
    if (unavailable) return Promise.reject(new Error("Disk unavailable"));
    return memory.write(scope, operation);
  } };
  const f = await fixture(t, { storage, execute: () => { unavailable = true; return { total: 5 }; } });
  await f.conversation.send(message);
  const failed = await f.conversation.wait();
  assert.equal(failed.status, "unavailable");
  assert.equal(failed.conversationLog[0].metadata.applicationTools[0].status, "running");
  unavailable = false;
  assert.equal((await f.conversation.retrySave()).saved, true);
  assert.equal((await f.conversation.read()).conversationLog[0].metadata.applicationTools[0].result.result.total, 5);
  assert.equal(f.observed.executions.length, 1);
  assert.equal(f.observed.requests.length, 1);
});

test("repeated calls in one admitted turn reuse receipts; interrupted reservations never execute again", async () => {
  let executions = 0;
  const actions = actionCatalog(async () => { executions++; return { total: 5 }; });
  const catalog = createServiceToolCatalog(actions);
  const input = { ...call, name: catalog.resolveToolSet(context).tools[0].name };
  const records = [];
  const create = previousCalls => createConversationTools({ catalog, context, previousCalls, signal: new AbortController().signal,
    authorize: async () => {}, save: async calls => records.push(structuredClone(calls)), emit: async () => {} });
  const first = create([]);
  const [one, two] = await Promise.all([first.execute(input), first.execute(input)]);
  assert.deepEqual(one, two);
  assert.equal(executions, 1);
  await assert.rejects(first.execute({ ...input, arguments: '{}' }), /different arguments/);
  const resumed = create(records[0]);
  await assert.rejects(resumed.execute(input), { code: "conversation_tool_outcome_unknown" });
  assert.equal(executions, 1);
  const completed = create(records.at(-1));
  assert.deepEqual(await completed.execute(input), one);
  assert.equal(executions, 1);
  assert.deepEqual(completed.records(), first.records(), "Restored receipts remain part of the turn's saved state");
});

test("completed-response tools run a discovered action without a contract read, once per response operation, while it stays available", async () => {
  let executions = 0, allowed = true;
  const catalog = createServiceToolCatalog(actionCatalog(async () => { executions++; return { total: 5 }; }),
    { maxDirectTools: 0, isActionAvailable: () => allowed });
  const toolSet = catalog.resolveToolSet(context);
  const saved = [];
  const create = retainedToolSet => createConversationTools({ catalog, toolSet: retainedToolSet, context,
    signal: new AbortController().signal, authorize: async () => {},
    save: async calls => saved.push(structuredClone(calls)), emit: async () => {} });
  const execute = { id: "execute-response:operation", name: "assistant_action_execute",
    arguments: JSON.stringify({ actionId: "numbers.add", version: 1, input: { left: 2, right: 3 } }) };
  const expected = { ok: true, result: { actionId: "numbers.add", version: 1, result: { total: 5 } } };
  assert.deepEqual(await create().execute(execute), expected, "A worker with a tool set of its own needs no contract read");
  assert.equal(executions, 1);
  const nextResponse = create(toolSet);
  assert.deepEqual(await nextResponse.execute(execute), expected);
  assert.deepEqual(await nextResponse.execute(execute), expected);
  assert.equal(executions, 2, "A response does not repeat its durable operation");
  assert.ok(saved.every(calls => calls.length === 1), "Each response retains its own durable operation receipt");
  allowed = false;
  const revoked = await create(toolSet).execute({ ...execute, id: "revoked-response:operation" });
  assert.equal(revoked.error.code, "assistant_action_unknown");
  assert.equal(executions, 2, "A discovered action never runs once it is no longer available");
});

test("a later admitted turn can reuse a model's tool id with different arguments", async t => {
  const f = await fixture(t, { execute: ({ left, right }) => ({ total: left + right }),
    response: (_body, round, name) => round % 2 ? new Response(frame({ tool_calls: [{
      index: 0, id: call.id, type: "function", function: { name, arguments: round === 1 ? call.arguments : '{"left":4,"right":5}' }
    }] }) + frame({}, "tool_calls"), { headers: { "content-type": "text/event-stream" } }) : response()
  });
  await f.conversation.send(message);
  await f.conversation.wait();
  await f.conversation.send({ messageId: "request-two", text: "Now add four and five." });
  const result = await f.conversation.wait();
  assert.equal(result.error, "");
  assert.equal(f.observed.executions.length, 2);
  assert.deepEqual(result.conversationLog.map(turn => turn.metadata.applicationTools[0].result.result.total), [5, 9]);
  assert.equal((await f.conversation.send(message)).duplicate, true);
  assert.equal(f.observed.executions.length, 2, "An accepted user message is still never replayed");
});

test("failed reservations and oversized arguments cannot reach application execution", async () => {
  let executions = 0;
  const catalog = createServiceToolCatalog(actionCatalog(async () => { executions++; return { total: 5 }; }), { maxToolArgumentBytes: 32 });
  const input = { ...call, name: catalog.resolveToolSet(context).tools[0].name };
  const tools = createConversationTools({ catalog, context, signal: new AbortController().signal,
    authorize: async () => {}, save: async () => { throw new Error("Disk unavailable"); }, emit: async () => {} });
  await assert.rejects(tools.execute({ ...input, arguments: " ".repeat(33) }), /size limit/);
  await assert.rejects(tools.execute(input), /Disk unavailable/);
  assert.deepEqual(tools.records(), [], "A failed reservation is not an unknown execution");
  assert.equal(executions, 0);
});

test("the resolved tool set's limits are the ones its calls are held to and the ones engines are given", async () => {
  const lengths = [];
  const actions = createActionCatalogue();
  actions.register({ contributorId: "test.documents", domain: "test", actions: [{
    id: "documents.propose", version: 1, kind: "command", channels: ["automation"], surfaces: ["app", "home"],
    permission: { require: "authenticated" },
    input: { schema: createSchema({ text: { type: "string", required: true } }), mode: "replace" },
    output: { schema: createSchema({ length: { type: "number", required: true } }), mode: "replace" },
    execute: async ({ text }) => { lengths.push(text.length); return { length: text.length }; }
  }] });
  // One catalogue per surface behind one, as assistant-runtime's surface-aware catalogue is:
  // the app surface allows 64 KiB of arguments, home keeps the default 32 KiB.
  const surfaces = { app: createServiceToolCatalog(actions, { maxToolArgumentBytes: 64 * 1024, maxToolResultBytes: 96 * 1024 }),
    home: createServiceToolCatalog(actions) };
  const catalog = {
    resolveToolSet: (toolContext, options) => surfaces[toolContext.surface].resolveToolSet(toolContext, options),
    toOpenAiToolSchema: surfaces.home.toOpenAiToolSchema,
    executeToolCall: payload => surfaces[payload.context.surface].executeToolCall(payload)
  };
  const tools = surface => createConversationTools({ catalog, context: { ...context, surface }, signal: new AbortController().signal,
    transient: true });
  const proposal = name => ({ id: "propose", name, arguments: JSON.stringify({ text: "x".repeat(40 * 1024) }) });
  const app = tools("app");
  assert.equal(app.maximumArgumentBytes, 64 * 1024);
  assert.equal(app.maximumResultBytes, 96 * 1024);
  assert.deepEqual(await app.execute(proposal(app.descriptors[0].name)), { ok: true, result: { length: 40 * 1024 } });
  const home = tools("home");
  assert.equal(home.maximumArgumentBytes, 32 * 1024);
  assert.equal(home.maximumResultBytes, 48 * 1024);
  await assert.rejects(home.execute(proposal(home.descriptors[0].name)), { message: "The application tool arguments exceed their size limit." });
  assert.deepEqual(lengths, [40 * 1024]);
});

test("a hand-written catalogue whose tool sets carry no limits keeps the default limits, and its API turns run", async t => {
  const executed = [];
  const tool = { name: "numbers_add", description: "Adds two numbers.",
    parameters: { type: "object", properties: { left: { type: "number" }, right: { type: "number" } } } };
  const toolCatalog = {
    resolveToolSet: () => ({ tools: [tool] }),
    toOpenAiToolSchema: descriptor => ({ type: "function", function: { name: descriptor.name, description: descriptor.description,
      parameters: descriptor.parameters } }),
    async executeToolCall({ toolName, argumentsText }) {
      executed.push([toolName, argumentsText]);
      return { ok: true, result: { total: 5 } };
    }
  };
  const requests = [];
  const runtime = createConversationRuntime({ storage: createMemoryConversationStorage(), toolCatalog, authorize: () => true,
    connections: { resolve: async () => ({ providerId: "test", model: "exact-model", sdkPackage: "@ai-sdk/openai-compatible", apiKey: "test", baseURL: "http://test.invalid/v1" }) },
    fetch: (_url, request) => {
      requests.push(JSON.parse(request.body));
      return response(requests.length === 1 ? { name: tool.name } : {});
    } });
  t.after(() => runtime.close());
  const conversation = await runtime.open({ id: "hand-written", context, configuration });
  await conversation.send(message);
  const result = await conversation.wait();
  assert.equal(result.error, "");
  assert.equal(result.conversationLog[0].assistant.text, "The total is five.");
  assert.deepEqual(result.conversationLog[0].metadata.applicationTools[0].result, { ok: true, result: { total: 5 } });
  assert.deepEqual(executed, [[tool.name, call.arguments]]);

  const tools = createConversationTools({ catalog: toolCatalog, context, signal: new AbortController().signal, transient: true });
  assert.equal(tools.maximumArgumentBytes, 32 * 1024);
  assert.equal(tools.maximumResultBytes, 48 * 1024);
  await assert.rejects(tools.execute({ id: "large", name: tool.name, arguments: JSON.stringify({ text: "x".repeat(32 * 1024) }) }),
    { message: "The application tool arguments exceed their size limit." });
});

test("closing a native tool connection prevents queued calls while retaining an invoked result", async () => {
  const entered = Promise.withResolvers(), complete = Promise.withResolvers();
  let executions = 0;
  const catalog = createServiceToolCatalog(actionCatalog(async () => {
    executions++;
    entered.resolve();
    return complete.promise;
  }));
  const native = new AbortController();
  const tools = createConversationTools({ catalog, context, signal: new AbortController().signal,
    authorize: async () => {}, save: async () => {}, emit: async () => {} });
  const input = { ...call, name: catalog.resolveToolSet(context).tools[0].name };
  const first = tools.execute(input, { signal: native.signal });
  await entered.promise;
  const queued = tools.execute({ ...input, id: "queued" }, { signal: native.signal });
  native.abort(new Error("Native connection closed"));
  const rejected = assert.rejects(queued, /Native connection closed/);
  complete.resolve({ total: 5 });
  assert.deepEqual(await first, { ok: true, result: { total: 5 } });
  await rejected;
  assert.equal(executions, 1);
  assert.deepEqual(tools.records().map(({ id, status }) => ({ id, status })), [{ id: call.id, status: "complete" }]);
});

test("action validation failure is supplied as a tool result, never claimed as success", async t => {
  const f = await fixture(t, { response: (_body, round, name) => round === 1 ? new Response(frame({ tool_calls: [{
    index: 0, id: call.id, type: "function", function: { name, arguments: '{"left":"invalid","right":3}' }
  }] }) + frame({}, "tool_calls"), { headers: { "content-type": "text/event-stream" } }) : response({ text: "The operation failed." }) });
  await f.conversation.send(message);
  const result = await f.conversation.wait();
  assert.equal(f.observed.executions.length, 0);
  assert.equal(result.conversationLog[0].metadata.applicationTools[0].result.ok, false);
  assert.deepEqual(JSON.parse(f.observed.requests[1].messages.at(-1).content), {
    error: result.conversationLog[0].metadata.applicationTools[0].result.error
  });
});

test("uncertain application results stop inference and remain uncertain on a repeated native call", async t => {
  const f = await fixture(t, { execute() { throw Object.assign(new Error("Acknowledgement lost"), { statusCode: 503 }); } });
  await f.conversation.send(message);
  const result = await f.conversation.wait();
  const turn = result.conversationLog[0];
  assert.equal(turn.metadata.runtime.status, "failed");
  assert.match(result.error, /Inspect its target/);
  assert.equal(turn.metadata.applicationTools[0].status, "unknown");
  assert.equal(f.observed.executions.length, 1);
  assert.equal(f.observed.requests.length, 1);
  const recovered = createConversationTools({ catalog: createServiceToolCatalog(actionCatalog(() => assert.fail("Do not repeat"))),
    context, previousCalls: turn.metadata.applicationTools, signal: new AbortController().signal,
    authorize: async () => {}, save: async () => {}, emit: async () => {} });
  await assert.rejects(recovered.execute({ ...call, name: f.name }), { code: "conversation_tool_outcome_unknown" });
});

test("API progress preceding a tool is commentary, separate from the final answer", async t => {
  const progress = "I will calculate the total.";
  const f = await fixture(t, { response: (_body, round, name) => round === 1 ? new Response(
    frame({ content: progress }) + frame({ tool_calls: [{ index: 0, id: call.id, type: "function", function: { name, arguments: call.arguments } }] }) + frame({}, "tool_calls"),
    { headers: { "content-type": "text/event-stream" } }) : response() });
  await f.conversation.send(message);
  const result = await f.conversation.wait();
  assert.equal(result.conversationLog[0].assistant.text, "The total is five.");
  assert.deepEqual(result.conversationLog[0].messages.filter(message => message.role === "commentary").map(message => message.text), [progress]);
  assert.ok(f.observed.events.some(event => event.type === "message" && event.role === "commentary" && event.status === "complete" && event.text === progress));
});

// An app (28 Nov): the claims check sent a complete answer back, the runtime kept it as progress when
// the redo answered under another id, and the person saw two answers. The redo takes its place.
// An app (3 Dec): replaced silently, the first answer seemed to vanish. The redo keeps it as its
// withdrawn draft: shown and saved on the redo's own message, never an answer of its own, and never
// read by the model again.
test("a reply a check sends back is replaced by its redo, which keeps it as a withdrawn draft the model never reads", async t => {
  const rejected = "I've added the numbers: the total is five.";
  const draft = { text: rejected, check: "unsupported" };
  const answer = content => Response.json({ id: "once", object: "chat.completion", created: 0, model: "exact-model",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] });
  const f = await fixture(t, { response: (body, round, name) => !body.stream ? answer(round === 2 ? '{"unsupported": ["I\'ve added the numbers"]}' : "")
    : round === 1 ? response({ text: rejected }) : round === 3 ? response({ name }) : response({ text: round === 4 ? "The total is five." : "It was five." }) });
  await f.conversation.send(message);
  const result = await f.conversation.wait();
  assert.deepEqual(f.observed.requests.map(body => body.stream === true), [true, false, true, true],
    "The reply, its claims check, then the redo's action and its answer");
  assert.equal(f.observed.executions.length, 1, "The redo does what the reply only claimed");
  const turn = result.conversationLog[0];
  assert.equal(turn.assistant.text, "The total is five.");
  assert.deepEqual(turn.assistant.withdrawn, draft, "The answer keeps the reply it replaced, and the check that sent it back");
  assert.deepEqual(turn.messages.filter(saved => saved.role !== "user").map(saved => [saved.role, saved.text]), [["assistant", "The total is five."]],
    "The draft is no message of its own");
  const shown = new Map(f.observed.events.filter(event => event.type === "message" && ["assistant", "commentary"].includes(event.role))
    .map(event => [event.messageId, event]));
  assert.deepEqual([...shown.values()].map(event => [event.text, event.withdrawn]), [["The total is five.", draft]],
    "The message the person saw ends with the redo's words and the draft it replaced");
  const saved = await f.storage.read("one", async transaction => transaction.readTurn((await transaction.listTurnIds())[0]));
  assert.deepEqual(saved.assistant.withdrawn, draft, "A fresh read of the saved turn keeps the draft");

  await f.conversation.send({ messageId: "next", text: "What was the total?" });
  const next = await f.conversation.wait();
  assert.equal(next.conversationLog.length, 2);
  const later = f.observed.requests.slice(4);
  assert.ok(later.length > 0);
  assert.equal(later.some(body => JSON.stringify(body.messages).includes("I've added the numbers")), false,
    "No later request carries the withdrawn draft");
  assert.deepEqual(next.conversationLog.map(saved => saved.messages.filter(entry => entry.role === "assistant").length), [1, 1],
    "Each turn has one answer");
});

// A turn's saved answer and later model input never hold a reply a check sent back, or one still being checked: when
// no rewrite takes its place, the turn saves its failure instead.
async function noDraftSaved(f, draftText, status) {
  const turn = (await f.conversation.read()).conversationLog[0];
  assert.equal(turn.metadata.runtime.status, status);
  assert.equal(turn.assistant, null, `A ${status} turn keeps no answer`);
  assert.equal(JSON.stringify(turn.messages).includes(draftText), false, "Nor the draft as a message of its own");
  const before = f.observed.requests.length;
  await f.conversation.send({ messageId: "next", text: "What was the total?" });
  await f.conversation.wait();
  assert.equal(f.observed.requests.slice(before).some(body => JSON.stringify(body.messages).includes(draftText)), false,
    "No later request carries the draft");
}

const onceAnswer = content => Response.json({ id: "once", object: "chat.completion", created: 0, model: "exact-model",
  choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] });

test("a reply stopped while its claims are checked is not saved as the turn's answer", async t => {
  const claimed = "I've added the numbers: the total is five.";
  const checking = Promise.withResolvers();
  const release = Promise.withResolvers();
  let turnSignal;
  const f = await fixture(t, { response: (body, round, _name, signal) => {
    if (round === 1) { turnSignal = signal; return response({ text: claimed }); }
    if (round === 2) { checking.resolve(); return release.promise.then(() => onceAnswer('{"unsupported": []}')); }
    return response({ text: "It was five." });
  } });
  await f.conversation.send(message);
  await checking.promise;
  const stopping = f.conversation.cancel();
  await new Promise(resolve => turnSignal.aborted ? resolve() : turnSignal.addEventListener("abort", resolve, { once: true }));
  release.resolve();
  await stopping;
  await noDraftSaved(f, claimed, "cancelled");
});

test("a reply sent back whose rewrite call fails ends with the engine's account, never the draft as its answer", async t => {
  const draft = "Let me check that.";
  const f = await fixture(t, { response: (body, round) => round === 1 ? response({ text: draft })
    : round === 2 ? new Response(JSON.stringify({ error: { message: "The model refused the request." } }), { status: 400, headers: { "content-type": "application/json" } })
      : response({ text: "I could not finish checking the numbers." }) });
  await f.conversation.send(message);
  const turn = (await f.conversation.wait()).conversationLog[0];
  // A failed call after the reply's first steps ends the reply with the engine's account of where it got to.
  assert.match(turn.assistant.text, /^I stopped before finishing/u);
  assert.deepEqual(turn.assistant.withdrawn, { text: draft, check: "stoppedShort" }, "The draft stays withdrawn on the account");
  const before = f.observed.requests.length;
  await f.conversation.send({ messageId: "next", text: "What was the total?" });
  await f.conversation.wait();
  assert.equal(f.observed.requests.slice(before).some(body => JSON.stringify(body.messages).includes(draft)), false,
    "No later request carries the draft");
});

test("a reply sent back whose rewrite has no readable words fails clearly, not with the draft as its answer", async t => {
  const draft = "Let me check that.";
  const f = await fixture(t, { response: (body, round) => round === 1 ? response({ text: draft })
    : round === 2 ? response({ text: '<invoke name="action_execute"></invoke>' }) : response({ text: "It was five." }) });
  await f.conversation.send(message);
  const failed = await f.conversation.wait();
  assert.deepEqual([failed.error, failed.errorMessageCode], ["The answer a check sent back was rewritten without any words to show.",
    "assistant.conversation.rewriteEmpty"]);
  await noDraftSaved(f, draft, "failed");
});

test("a withdrawn draft on the redo's progress is saved on the answer when the conversation keeps no progress", async t => {
  const draft = { text: "Let me check that.", check: "stoppedShort" };
  const f = await fixture(t, { persistCommentary: false, response: (body, round, name) => !body.stream ? Response.json({ id: "once",
    object: "chat.completion", created: 0, model: "exact-model", choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "stop" }] })
    : round === 1 ? response({ text: draft.text })
      : round === 2 ? new Response(frame({ content: "Adding them." }) + frame({ tool_calls: [{ index: 0, id: call.id, type: "function",
        function: { name, arguments: call.arguments } }] }) + frame({}, "tool_calls"), { headers: { "content-type": "text/event-stream" } })
        : response({ text: "The total is five." }) });
  await f.conversation.send(message);
  const turn = (await f.conversation.wait()).conversationLog[0];
  assert.equal(f.observed.executions.length, 1);
  assert.deepEqual(turn.messages.filter(saved => saved.role !== "user").map(saved => [saved.role, saved.text, saved.withdrawn]),
    [["assistant", "The total is five.", draft]]);
});

test("in-memory application calls require explicit transient ownership and never restore prior calls", async () => {
  let executions = 0;
  const catalog = createServiceToolCatalog(actionCatalog(async () => { executions++; return { total: 5 }; }));
  const options = { catalog, context, signal: new AbortController().signal };
  for (const missing of ["authorize", "save", "emit"]) {
    const hooks = { authorize: async () => {}, save: async () => {}, emit: async () => {} };
    delete hooks[missing];
    assert.throws(() => createConversationTools({ ...options, ...hooks }), /authorization, durable save and event/);
  }
  const tools = createConversationTools({ ...options, transient: true });
  const input = { ...call, name: catalog.resolveToolSet(context).tools[0].name };
  assert.deepEqual(await tools.execute(input), { ok: true, result: { total: 5 } });
  assert.deepEqual(await tools.execute(input), { ok: true, result: { total: 5 } });
  assert.equal(executions, 1);
  assert.equal(tools.records()[0].status, "complete");
  assert.throws(() => createConversationTools({ ...options, transient: true, previousCalls: tools.records() }),
    { name: "TypeError", message: "Transient application tools cannot restore a previous execution." });
});

test("application tools refuse a context mapper or refusal policy that is not the server's, and a call without its identity", async () => {
  let executions = 0;
  const catalog = createServiceToolCatalog(actionCatalog(async () => { executions++; return { total: 5 }; }));
  const options = { catalog, context, signal: new AbortController().signal, transient: true };
  for (const prepareContext of [{}, "owner", null]) {
    assert.throws(() => createConversationTools({ ...options, prepareContext }),
      { name: "TypeError", message: "Application tool context requires a server-owned mapper." });
  }
  for (const contextRefusalsAreResults of ["true", 1, null]) {
    assert.throws(() => createConversationTools({ ...options, contextRefusalsAreResults }),
      { name: "TypeError", message: "Application tool context refusals require an explicit server-side boolean." });
  }
  const tools = createConversationTools(options);
  const name = catalog.resolveToolSet(context).tools[0].name;
  for (const input of [{ ...call, name, id: "" }, { ...call, name, id: "x".repeat(257) }, { ...call, id: 7, name },
    { ...call, name: "" }, { ...call, name: "n".repeat(257) }, { ...call, name, arguments: { left: 2, right: 3 } }]) {
    await assert.rejects(tools.execute(input),
      { name: "TypeError", message: "An application tool requires its call id, name and JSON arguments." }, JSON.stringify(input));
  }
  assert.equal(executions, 0, "a refused call runs nothing");
  assert.deepEqual(tools.records(), []);
  assert.deepEqual(await tools.execute({ ...call, name, id: "c".repeat(256) }), { ok: true, result: { total: 5 } });
  assert.equal(executions, 1);
});

test("strict application calls settle safe receipts before rethrowing the exact host exception", async () => {
  for (const transient of [false, true]) {
    for (const statusCode of [403, 503]) {
      const trace = [];
      let executions = 0;
      const failure = Object.assign(new Error("Original host failure"), {
        code: "host_failure", statusCode, privateState: "unserialized-host-state"
      });
      const catalog = createServiceToolCatalog(actionCatalog(async () => {
        trace.push("effect");
        executions++;
        throw failure;
      }));
      const saved = [];
      const tools = createConversationTools({ catalog, context, signal: new AbortController().signal,
        transient, propagateErrors: true,
        ...(!transient ? {
          authorize: async () => { trace.push("authorize"); },
          save: async calls => { saved.push(structuredClone(calls)); trace.push(`save:${calls[0].status}`); },
          emit: async event => { trace.push(`emit:${event.call.status}`); }
        } : {}) });
      const input = { ...call, name: catalog.resolveToolSet(context).tools[0].name };
      await assert.rejects(tools.execute(input), error => error === failure);
      const state = statusCode >= 500 ? "unknown" : "complete";
      assert.equal(tools.records()[0].status, state);
      assert.equal(tools.records()[0].result.error.code, "host_failure");
      assert.equal(JSON.stringify(tools.records()).includes("unserialized-host-state"), false);
      assert.equal(executions, 1);
      assert.deepEqual(trace, transient ? ["effect"] : [
        "authorize", "save:running", "emit:running", "authorize", "effect", `save:${state}`, `emit:${state}`
      ]);
      assert.equal(saved.length, transient ? 0 : 2);
      if (statusCode >= 500) {
        await assert.rejects(tools.execute(input), { code: "conversation_tool_outcome_unknown" });
        assert.equal(executions, 1);
      }
    }
  }
});

test("a reserved call that stops before its action begins is announced not-executed, and the original error is still thrown", async () => {
  for (const failingEmit of [false, true]) {
    const events = [];
    let authorizations = 0;
    const revoked = new Error("Authority revoked after reservation");
    const catalog = createServiceToolCatalog(actionCatalog(async () => assert.fail("The action must not run")));
    const tools = createConversationTools({ catalog, context, signal: new AbortController().signal,
      authorize: async () => { if (++authorizations === 2) throw revoked; },
      save: async () => {},
      emit: async event => {
        events.push(event.call.status);
        if (failingEmit && event.call.status === "not-executed") throw new Error("Event stream unavailable");
      } });
    await assert.rejects(tools.execute({ ...call, name: catalog.resolveToolSet(context).tools[0].name }), error => error === revoked);
    assert.deepEqual(events, ["running", "not-executed"]);
    assert.equal(tools.records()[0].status, "not-executed");
  }
});

// #507: a query changes nothing by contract, so a query whose own execution fails, with any status, is a known outcome:
// the model is told it failed and changed nothing, the call is complete and the turn goes on. A command's 5xx may have
// changed something, so its outcome stays unknown and ends the turn.
test("a query whose own execution fails is a known outcome the turn goes on from; a command's 5xx stays unknown", async t => {
  const failing = status => () => { throw new AppError(status, "Web search is not set up.", { code: "colleague_web_search_not_set_up" }); };
  for (const status of [503, 404]) {
    const actions = actionCatalog(failing(status), "query");
    const catalog = createServiceToolCatalog(actions);
    const tools = createConversationTools({ catalog, context, signal: new AbortController().signal, transient: true });
    const input = { ...call, name: catalog.resolveToolSet(context).tools[0].name };
    const result = await tools.execute(input);
    assert.deepEqual([result.ok, result.error.status, result.error.changedNothing, result.error.code],
      [false, status, true, "colleague_web_search_not_set_up"], `A query's ${status} changed nothing`);
    assert.equal(tools.records()[0].status, "complete");
  }
  const query = await fixture(t, { kind: "query", execute: failing(503) });
  await query.conversation.send(message);
  const answered = (await query.conversation.wait()).conversationLog[0];
  assert.deepEqual([answered.metadata.runtime.status, answered.assistant?.text], ["complete", "The total is five."],
    "The model is told of the failure and answers");
  assert.match(JSON.stringify(query.observed.requests[1].messages), /changedNothing/u);

  const command = await fixture(t, { execute: failing(503) });
  await command.conversation.send(message);
  const ended = (await command.conversation.wait()).conversationLog[0];
  assert.equal(ended.metadata.runtime.status, "failed", "A command's 5xx outcome stays unknown and ends the turn");
  assert.equal(ended.metadata.applicationTools.at(-1).status, "unknown");
});

test("a read whose result cannot be shown comes back to the model as a failure that changed nothing, and a change's outcome stays unknown", async () => {
  for (const kind of ["query", "command"]) {
    const actions = createActionCatalogue();
    actions.register({ contributorId: "test.tools", domain: "test", actions: [{
      id: "numbers.read", version: 1, kind, channels: ["automation"], surfaces: ["app"], permission: { require: "authenticated" },
      input: { schema: createSchema({}), mode: "replace" }, output: null,
      extensions: { assistant: {
        output: { schema: createSchema({ total: { type: "number", required: true } }), mode: "replace" },
        transformResult() { throw new Error("Expected JSON:API resource type totals, received sums."); }
      } },
      execute: async () => ({ total: 5 })
    }] });
    const catalog = createServiceToolCatalog(actions);
    const tools = createConversationTools({ catalog, context, signal: new AbortController().signal, transient: true });
    const input = { id: `call_${kind}`, name: catalog.resolveToolSet(context).tools[0].name, arguments: "{}" };
    if (kind === "query") {
      assert.deepEqual(await tools.execute(input), {
        ok: false,
        error: { code: "assistant_read_failed", message: "The read failed and changed nothing.", status: 500, changedNothing: true }
      });
      assert.equal(tools.records()[0].status, "complete");
    } else {
      await assert.rejects(tools.execute(input), { code: "conversation_tool_outcome_unknown" });
      assert.equal(tools.records()[0].status, "unknown");
    }
  }
});

// Bound-host contract coverage: the original Claude driver carries its run
// command, while the host owns admission/output. Native tool dispatch is not
// supplied by this fixture and remains a separate integration prerequisite.
import { createConversationTranscript } from "../src/server/conversation/transcript.js";

async function boundToolFixture(t, options = {}) {
  const memory = createMemoryConversationStorage();
  const observed = { executions: [], contexts: [], mappings: [], commands: [], denied: false, failResults: false };
  const storage = { read: memory.read, write: (scope, callback) => memory.write(observed.receiptScope || scope, async transaction => {
    const result = await callback(transaction);
    if (options.revokeAfterReservation) for (const id of await transaction.listTurnIds()) {
      if ((await transaction.readTurn(id)).metadata.applicationTools?.some(call => call.id === "bound-call" && call.status === "running")) observed.denied = true;
    }
    if (observed.failResults) for (const id of await transaction.listTurnIds()) {
      if ((await transaction.readTurn(id)).metadata.applicationTools?.some(call => call.id === "bound-call" && call.result)) throw new Error("Receipt disk unavailable");
    }
    return result;
  }) };
  const transcript = createConversationTranscript({ storage: memory });
  const catalog = createServiceToolCatalog(actionCatalog(async (input, actual) => {
    observed.executions.push(input);
    observed.contexts.push(actual);
    return options.execute ? options.execute(input, actual) : { total: input.left + input.right };
  }));
  let delivery;
  let active = false;
  let command;
  const finish = Promise.withResolvers();
  async function admit(current) {
    await current.beforeDispatch({ threadId: "native-thread" });
    const conversationTurn = await transcript.writeConversationUserMessage("one", { text: current.input.text,
      messageId: current.input.messageId, turnMetadata: { nativeSentinel: "host-owned" } });
    await current.accept({ conversationTurn, nativeTurnId: "native-turn", nativeResult: { value: { ok: true, delivered: true } } });
    observed.commands.push(current);
  }
  const owner = {
    acquire: async () => ({ id: "native-thread", context: { workdir: "/bound" } }),
    snapshot: () => ({ active }),
    async run(_control, current) {
      command = current;
      active = true;
      await admit(current);
      const abort = () => finish.resolve();
      current.signal.addEventListener("abort", abort, { once: true });
      if (current.signal.aborted) abort();
      try { await finish.promise; }
      finally { current.signal.removeEventListener("abort", abort); active = false; }
    },
    async steer(_control, current) { await admit(current); return { value: { ok: true, delivered: true } }; },
    closeSession: async () => ({ ok: true }),
    cancel: async () => { finish.resolve(); return { ok: true }; }
  };
  const binding = { sessionId: "one", namespace: "bound-one", engine: "claude",
    runtime: { store: {} }, native: { owner, preparation: { cleanup: () => ({ context, application: {} }) } },
    admission() {}, prepareInput: async input => input,
    read: async () => ({ threadId: "native-thread", configuration: { model: "native" }, turn: { active }, delivery }),
    readStream: async () => ({ messages: [] }),
    state: { read: async () => delivery, write: async value => { delivery = structuredClone(value); } },
    transcript: {
      history: async () => [], readConversationLog: () => transcript.readConversationLog("one"),
      hasMessage: id => transcript.conversationMessageIdExists("one", id),
      writeUserMessage: input => transcript.writeConversationUserMessage("one", input)
    },
    ...(options.unconfigured ? {} : { applicationTools: { storage, prepareContext(actual, admission) {
      observed.mappings.push({ actual, admission });
      assert.equal(Object.isFrozen(admission), true);
      if (observed.denied) throw new Error("Bound write authority revoked");
      // The host's own refusal of this mapping: each call is mapped when admitted, and again once reserved.
      const refusal = observed.refuse?.();
      if (refusal) throw refusal;
      return { ...actual, boundAdmission: admission, fresh: observed.mappings.length };
    } } })
  };
  const runtime = createConversationRuntime({ toolCatalog: catalog, authorize: () => true,
    host: { conversation: () => binding } });
  t.after(async () => { finish.resolve(); await runtime.close(); });
  const conversation = await runtime.open({ id: "one", context });
  async function currentCommand(index = 0) {
    while (!observed.commands[index]) await new Promise(resolve => setImmediate(resolve));
    return observed.commands[index];
  }
  const nativeCall = { id: "bound-call", name: "assistant_action_execute", arguments: JSON.stringify({ actionId: "numbers.add", input: { left: 2, right: 3 } }) };
  return { runtime, conversation, storage, memory, observed, binding, finish, currentCommand, nativeCall,
    tools: () => command.tools,
    async loadContract() {
      const result = await command.tools.execute({ id: "bound-contract", name: "assistant_action_contract",
        arguments: JSON.stringify({ actionId: "numbers.add", version: 1 }) });
      assert.equal(result.ok, true);
      observed.mappings.length = 0;
    } };
}

test("bound tools use exact accepted host rows and fresh server context without writing native output or status", async t => {
  const f = await boundToolFixture(t);
  await f.conversation.send({ ...message, data: { turnId: "caller-forgery", nativeTurnId: "caller-forgery" } });
  await f.currentCommand();
  await f.loadContract();
  const before = (await f.conversation.read()).conversationLog[0];
  const result = await f.tools().execute(f.nativeCall);
  assert.deepEqual(result, { ok: true, result: { actionId: "numbers.add", version: 1, result: { total: 5 } } });
  assert.equal(f.observed.mappings.length, 2);
  assert.deepEqual(f.observed.mappings[1].admission, { conversationId: "one", turnId: before.turnId,
    messageId: message.messageId, nativeTurnId: "native-turn", nativeThreadId: "native-thread", origin: "user",
    assertCurrent: f.observed.mappings[1].admission.assertCurrent,
    assertCompletionCurrent: f.observed.mappings[1].admission.assertCompletionCurrent });
  assert.equal(f.observed.mappings[0].actual, context);
  assert.deepEqual(f.observed.contexts[0].boundAdmission, f.observed.mappings[1].admission);
  await f.tools().execute(f.nativeCall);
  assert.equal(f.observed.mappings.length, 3, "Receipt replay still checks fresh bound authority");
  assert.equal(f.observed.executions.length, 1);
  f.observed.denied = true;
  await assert.rejects(f.tools().execute(f.nativeCall), /write authority revoked/);
  f.finish.resolve();
  const saved = (await f.conversation.wait()).conversationLog[0];
  const { applicationTools, ...metadata } = saved.metadata;
  const { applicationTools: previousTools, ...previousMetadata } = before.metadata;
  assert.deepEqual(metadata, previousMetadata);
  assert.equal(saved.assistant, before.assistant);
  assert.deepEqual(applicationTools[0], previousTools[0]);
  assert.equal(applicationTools.length, 2);
  assert.equal(applicationTools[1].status, "complete");
});

test("a host's refusal of a bound tool call comes back to the model as that call's error, and the turn goes on", async t => {
  const f = await boundToolFixture(t);
  await f.conversation.send(message);
  await f.currentCommand();
  await f.loadContract();
  const refusal = new AppError(403, "The person this turn runs for may no longer act here.", { code: "host_actor_refused" });
  const refused = { ok: false, error: { code: "host_actor_refused", message: refusal.message, status: 403 } };
  // Refused when the call is admitted, and when it is reserved; a replay of a recorded call is refused too.
  f.observed.refuse = () => refusal;
  assert.deepEqual(await f.tools().execute(f.nativeCall), refused);
  let mapped = 0;
  f.observed.refuse = () => ++mapped === 2 ? refusal : null;
  assert.deepEqual(await f.tools().execute({ ...f.nativeCall, id: "reserved-call" }), refused);
  f.observed.refuse = () => refusal;
  assert.deepEqual(await f.tools().execute({ id: "bound-contract", name: "assistant_action_contract",
    arguments: JSON.stringify({ actionId: "numbers.add", version: 1 }) }), refused);
  assert.equal(f.observed.executions.length, 0, "a refused call runs nothing");
  // Once the host allows it, the same turn's next call runs.
  f.observed.refuse = null;
  const allowed = await f.tools().execute({ ...f.nativeCall, id: "allowed-call" });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(f.observed.executions.length, 1);
  f.finish.resolve();
  const done = await f.conversation.wait();
  assert.equal(done.error, "", "the turn ended without an error");
  const calls = done.conversationLog[0].metadata.applicationTools;
  assert.deepEqual(calls.map(call => [call.id, call.status]), [["bound-contract", "complete"], ["bound-call", "not-executed"],
    ["reserved-call", "not-executed"], ["allowed-call", "complete"]]);
  assert.deepEqual(calls[1].result, refused);
  assert.deepEqual(calls[2].result, refused);
  assert.equal(calls[0].result.ok, true, "the refused replay keeps its recorded result");
});

test("a bound tool call whose message is stale, or whose host fails, still ends the turn", async t => {
  for (const [label, thrown] of [
    ["stale", new AppError(409, "This application tool's admitted message is no longer current.", { code: "conversation_application_tool_message_stale" })],
    ["failed", new Error("The goal store is unavailable.")]
  ]) {
    const f = await boundToolFixture(t);
    await f.conversation.send(message);
    await f.currentCommand();
    await f.loadContract();
    f.observed.refuse = () => thrown;
    await assert.rejects(f.tools().execute(f.nativeCall), error => error === thrown, label);
    f.finish.resolve();
    assert.equal((await f.conversation.wait()).error, thrown.message, `${label}: the turn ended with the call's error`);
  }
});

test("bound tool result-save retry uses its original accepted request after steering without repeating the effect", async t => {
  const f = await boundToolFixture(t);
  await f.conversation.send(message);
  await f.currentCommand();
  await f.loadContract();
  // The existing reservation is durable; simulate only result commits failing.
  f.observed.failResults = true;
  const firstCall = f.tools().execute(f.nativeCall);
  await assert.rejects(firstCall, /Receipt disk unavailable/);
  assert.equal(f.observed.executions.length, 1);
  await f.conversation.send({ messageId: "steered", text: "Keep the original operation.", steer: true });
  await f.currentCommand(1);
  f.finish.resolve();
  const unavailable = await f.conversation.wait();
  assert.equal(unavailable.status, "unavailable");
  assert.equal(unavailable.conversationLog[0].metadata.applicationTools[1].status, "running");
  assert.equal(unavailable.conversationLog[1].metadata.applicationTools, undefined);
  await assert.rejects(f.conversation.send({ messageId: "blocked", text: "Another operation" }), { code: "conversation_storage_unavailable" });
  f.observed.failResults = false;
  assert.deepEqual(await f.conversation.retrySave(), { saved: true });
  const saved = (await f.conversation.read()).conversationLog;
  assert.equal(saved[0].metadata.applicationTools[1].status, "complete");
  assert.equal(saved[1].metadata.applicationTools, undefined);
  assert.equal(f.observed.executions.length, 1);
  assert.equal(f.observed.mappings.every(({ admission }) => admission.messageId === message.messageId), true);
});

test("bound receipt transaction refuses a mismatched authored message before effects", async t => {
  const f = await boundToolFixture(t);
  await f.conversation.send(message);
  await f.currentCommand();
  await f.loadContract();
  const turn = (await f.conversation.read()).conversationLog[0];
  await f.memory.write("other", async transaction => {
    await transaction.appendMessage(turn.turnId, { role: "user", messageId: "other-author", text: "Other", at: new Date().toISOString() });
  });
  f.observed.receiptScope = "other";
  await assert.rejects(f.tools().execute(f.nativeCall), /receipt does not belong/);
  assert.equal(f.observed.executions.length, 0);
  assert.equal((await f.conversation.read()).conversationLog[0].metadata.applicationTools.some(call => call.id === f.nativeCall.id), false);
  f.finish.resolve();
  assert.equal((await f.conversation.wait()).status, "unavailable");
  f.observed.receiptScope = "";
  await f.conversation.retrySave();
});

test("an unconfigured bound host keeps its original tool-free common-runtime branch", async t => {
  const f = await boundToolFixture(t, { unconfigured: true });
  await f.conversation.send(message);
  await f.currentCommand();
  assert.equal(f.tools(), undefined);
  f.finish.resolve();
  const saved = (await f.conversation.wait()).conversationLog[0];
  assert.deepEqual(saved.metadata, { nativeSentinel: "host-owned" });
  assert.equal(f.observed.mappings.length, 0);
});

test("fresh bound authority revoked after reservation saves a not-executed receipt", async t => {
  const f = await boundToolFixture(t, { revokeAfterReservation: true });
  await f.conversation.send(message);
  await f.currentCommand();
  await f.loadContract();
  await assert.rejects(f.tools().execute(f.nativeCall), /write authority revoked/);
  assert.equal(f.observed.mappings.length, 2);
  assert.equal(f.observed.executions.length, 0);
  f.finish.resolve();
  const saved = (await f.conversation.wait()).conversationLog[0];
  assert.equal(saved.metadata.applicationTools[1].status, "not-executed");
  assert.equal(saved.metadata.applicationTools[1].result.error.code, "conversation_tool_not_executed");
  assert.equal(saved.metadata.runtime, undefined);
});

test("an invoked bound tool retains its originating actor and receipt across steering and Stop drains it", async t => {
  const entered = Promise.withResolvers(), effect = Promise.withResolvers();
  const f = await boundToolFixture(t, { execute: async (_input, actual) => {
    entered.resolve(actual);
    return effect.promise;
  } });
  await f.conversation.send(message);
  await f.currentCommand();
  await f.loadContract();
  const executing = f.tools().execute(f.nativeCall);
  const actual = await entered.promise;
  const originalTurnId = actual.boundAdmission.turnId;
  const nextActor = { ...context, actor: { id: "other-authorized-actor" } };
  const otherHandle = await f.runtime.open({ id: "one", context: nextActor });
  await otherHandle.send({ messageId: "another-steer", text: "Keep going.", steer: true });
  await f.currentCommand(1);
  let stopped = false;
  const stopping = otherHandle.cancel().then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false, "Original Stop must join an already invoked action");
  effect.resolve({ total: 5 });
  await executing;
  await stopping;
  const saved = (await f.conversation.wait()).conversationLog;
  assert.equal(actual.actor.id, context.actor.id);
  assert.equal(actual.boundAdmission.messageId, message.messageId);
  assert.equal(saved[0].turnId, originalTurnId);
  assert.equal(saved[0].metadata.applicationTools[1].status, "complete");
  assert.equal(saved[1].metadata.applicationTools, undefined);
  assert.equal(f.observed.mappings.every(({ actual }) => actual === context), true);
  assert.equal(f.observed.executions.length, 1);
});


test("bound native identity comes from the accepted owner rather than authored data", async t => {
  const f = await boundToolFixture(t);
  await f.conversation.send({ ...message, data: { nativeThreadId: "forged-thread", nativeTurnId: "forged-turn" } });
  await f.currentCommand();
  await f.loadContract();
  await f.tools().execute(f.nativeCall);
  await f.tools().execute(f.nativeCall);
  assert.equal(f.observed.executions.length, 1, "Replaying the receipt must not repeat its effect");
  assert.equal(f.observed.mappings.length, 3, "Receipt replay still refreshes its admitted identity");
  for (const { admission } of f.observed.mappings) {
    assert.equal(Object.isFrozen(admission), true);
    assert.equal(admission.nativeThreadId, "native-thread");
    assert.equal(admission.nativeTurnId, "native-turn");
    assert.equal(admission.messageId, message.messageId);
  }
  const first = f.observed.mappings[0].admission;
  await f.conversation.send({ messageId: "thread-steer", text: "Keep going.", steer: true, data: { nativeThreadId: "another-forgery" } });
  await f.currentCommand(1);
  await f.tools().execute({ id: "steer-contract", name: "assistant_action_contract",
    arguments: JSON.stringify({ actionId: "numbers.add", version: 1 }) });
  const latest = f.observed.mappings.at(-1).admission;
  assert.equal(latest.nativeThreadId, "native-thread");
  assert.equal(latest.messageId, "thread-steer");
  assert.equal(first.messageId, message.messageId, "Later steering must not retarget an earlier tool receipt");
  assert.equal(first.nativeThreadId, "native-thread");
});


test("bound admission current guard fences a held host effect after steering or completion", async t => {
  const f = await boundToolFixture(t);
  await f.conversation.send(message);
  await f.currentCommand();
  await f.loadContract();
  await f.tools().execute(f.nativeCall);
  const original = f.observed.mappings[0].admission;
  assert.equal(typeof original.assertCurrent, "function");
  original.assertCurrent();
  assert.equal(JSON.parse(JSON.stringify(original)).assertCurrent, undefined, "The guard is server-owned, not serialized authority");
  const boundary = Promise.withResolvers();
  const held = Promise.resolve().then(async () => { await boundary.promise; original.assertCurrent(); });
  held.catch(() => {});
  await f.conversation.send({ messageId: "guard-steer", text: "A new instruction.", steer: true });
  await f.currentCommand(1);
  boundary.resolve();
  await assert.rejects(held, { code: "conversation_application_tool_message_stale" });
  await f.tools().execute({ id: "guard-contract", name: "assistant_action_contract",
    arguments: JSON.stringify({ actionId: "numbers.add", version: 1 }) });
  const current = f.observed.mappings.at(-1).admission;
  current.assertCurrent();
  assert.equal(current.messageId, "guard-steer");
  f.finish.resolve();
  await f.conversation.wait();
  assert.throws(() => current.assertCurrent(), { code: "conversation_application_tool_message_stale" });
  assert.equal(f.observed.executions.length, 1, "Inspecting current authority must not dispatch or repeat work");
});


test("bound admission guard preserves the original Stop cancellation reason", async t => {
  const f = await boundToolFixture(t);
  await f.conversation.send(message);
  const command = await f.currentCommand();
  await f.loadContract();
  await f.tools().execute({ id: "stop-contract", name: "assistant_action_contract",
    arguments: JSON.stringify({ actionId: "numbers.add", version: 1 }) });
  const admission = f.observed.mappings.at(-1).admission;
  admission.assertCurrent();
  await f.conversation.cancel();
  assert.equal(command.signal.aborted, true);
  assert.throws(() => admission.assertCurrent(), error => error === command.signal.reason);
  // The engine hears the shared stop's sentence, and who stopped the turn and when as its fields.
  assert.equal(command.signal.reason.message, "Stopped by someone.");
  assert.deepEqual([command.signal.reason.stopped.by, command.signal.reason.stopped.name], ["person", undefined]);
  assert.equal(f.observed.executions.length, 0, "Stop and its authority guard must not execute an application effect");
});


test("an invoked bound effect failing after accepted steering retains its error without failing the successor", async t => {
  const entered = Promise.withResolvers(), effect = Promise.withResolvers();
  const f = await boundToolFixture(t, { execute: async (_input, actual) => {
    entered.resolve(actual);
    return effect.promise;
  } });
  const events = [];
  f.conversation.subscribe(event => events.push(event));
  await f.conversation.send(message);
  await f.currentCommand();
  await f.loadContract();
  const executing = f.tools().execute(f.nativeCall);
  void executing.catch(() => {});
  const origin = await entered.promise;
  await f.conversation.send({ messageId: "late-effect-successor", text: "Continue with this current instruction.", steer: true });
  await f.currentCommand(1);
  effect.reject(Object.assign(new Error("Old effect acknowledgement failed"), { code: "old_effect_failure", statusCode: 503 }));
  await assert.rejects(executing, { code: "conversation_tool_outcome_unknown" });
  f.finish.resolve();
  const result = await f.conversation.wait();
  assert.equal(events.findLast(event => event.type === "settled").status, "complete");
  assert.equal(result.error, "");
  const old = result.conversationLog.find(turn => turn.turnId === origin.boundAdmission.turnId);
  const successor = result.conversationLog.find(turn => turn.messages.some(message => message.messageId === "late-effect-successor"));
  const receipt = old.metadata.applicationTools.find(call => call.id === f.nativeCall.id);
  assert.equal(receipt.status, "unknown");
  assert.equal(receipt.result.error.code, "old_effect_failure");
  assert.equal(successor.metadata.applicationTools, undefined, "The earlier effect error stays on its originating receipt");
  assert.equal(origin.boundAdmission.messageId, message.messageId);
  assert.equal(f.observed.executions.length, 1, "Neither steering nor failed acknowledgement repeats the admitted effect");
});

test("a current bound effect failure still fails its own run and retains its original error receipt", async t => {
  const f = await boundToolFixture(t, { execute: async () => {
    throw Object.assign(new Error("Current effect acknowledgement failed"), { code: "current_effect_failure", statusCode: 503 });
  } });
  const events = [];
  f.conversation.subscribe(event => events.push(event));
  await f.conversation.send(message);
  await f.currentCommand();
  await f.loadContract();
  await assert.rejects(f.tools().execute(f.nativeCall), { code: "conversation_tool_outcome_unknown" });
  f.finish.resolve();
  const result = await f.conversation.wait();
  assert.equal(events.findLast(event => event.type === "settled").status, "failed");
  assert.match(result.error, /Inspect its target/);
  const receipt = result.conversationLog[0].metadata.applicationTools.find(call => call.id === f.nativeCall.id);
  assert.equal(receipt.status, "unknown");
  assert.equal(receipt.result.error.code, "current_effect_failure");
  assert.equal(f.observed.executions.length, 1);
});


test("bound admission completion guard retains only its latest successful native settlement", async t => {
  for (const boundary of ["completed", "steered", "stopped", "closed", "successor-active", "successor-completed", "recovered-successor", "rejected-successor"]) {
    await t.test(boundary, async t => {
      const f = await boundToolFixture(t);
      await f.conversation.send(message);
      const command = await f.currentCommand();
      await f.loadContract();
      await f.tools().execute(f.nativeCall);
      const original = f.observed.mappings[0].admission;
      assert.equal(typeof original.assertCompletionCurrent, "function");
      assert.equal(JSON.parse(JSON.stringify(original)).assertCompletionCurrent, undefined);
      assert.throws(() => original.assertCompletionCurrent(), { code: "conversation_native_completion_message_stale" },
        "A working native turn cannot authorize completion");
      if (boundary === "stopped") {
        await f.conversation.cancel();
        assert.throws(() => original.assertCompletionCurrent(), error => error === command.signal.reason);
        return;
      }
      if (boundary === "steered") {
        await f.conversation.send({ messageId: "completion-steer", text: "Use this newer instruction.", steer: true });
        await f.currentCommand(1);
      }
      f.finish.resolve();
      await f.conversation.wait();
      assert.throws(() => original.assertCurrent(), { code: "conversation_application_tool_message_stale" },
        "Native settlement never restores live tool authority");
      if (boundary === "steered") {
        assert.throws(() => original.assertCompletionCurrent(), { code: "conversation_native_completion_message_stale" });
        return;
      }
      original.assertCompletionCurrent();
      if (boundary === "closed") {
        await f.runtime.close();
        assert.throws(() => original.assertCompletionCurrent(), { code: "conversation_native_completion_message_stale" });
      } else if (boundary === "rejected-successor") {
        f.binding.prepareInput = async () => { throw new Error("The newer input was rejected before native dispatch."); };
        await assert.rejects(f.conversation.send({ messageId: "unaccepted-successor", text: "Never admitted." }),
          /rejected before native dispatch/u);
        await f.conversation.wait();
        original.assertCompletionCurrent();
        assert.equal(f.observed.commands.length, 1, "Rejected input cannot replace the accepted receipt owner");
      } else if (boundary === "recovered-successor") {
        f.binding.native.owner.run = async (_control, current) => {
          await current.beforeDispatch({ threadId: "native-thread" });
          await f.binding.transcript.writeUserMessage({ messageId: current.input.messageId, text: current.input.text });
          return { value: { ok: true, delivered: true } };
        };
        const receipt = await f.conversation.send({ messageId: "recovered-successor", text: "An original recovered native receipt." });
        assert.equal(receipt.recovered, true);
        await f.conversation.wait();
        assert.throws(() => original.assertCompletionCurrent(), { code: "conversation_native_completion_message_stale" },
          "Verified recovered admission also retires the previous completion receipt");
      } else if (boundary.startsWith("successor-")) {
        const gate = Promise.withResolvers();
        const run = f.binding.native.owner.run;
        f.binding.native.owner.run = async (...args) => {
          await run(...args);
          if (boundary === "successor-active") await gate.promise;
        };
        try {
          await f.conversation.send({ messageId: "accepted-successor", text: "A genuinely accepted later input." });
          await f.currentCommand(1);
          if (boundary === "successor-active") {
            assert.throws(() => original.assertCompletionCurrent(), { code: "conversation_native_completion_message_stale" });
            gate.resolve();
          }
          await f.conversation.wait();
          assert.throws(() => original.assertCompletionCurrent(), { code: "conversation_native_completion_message_stale" },
            "A later accepted receipt stays current after its active slot clears");
        } finally { gate.resolve(); }
      }
      assert.equal(f.observed.executions.length, 1, "Completion checks cannot dispatch or replay application effects");
    });
  }
});
