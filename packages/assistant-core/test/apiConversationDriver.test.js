import assert from "node:assert/strict";
import test from "node:test";
import { checkTexts } from "@jskit-ai/agent/server";
import { createApiConversationDriver } from "../src/server/conversation/providers/api.js";
import { createAiConnectionClient } from "../src/server/lib/aiConnectionClient.js";

const CHECKS = checkTexts("the app");
const frame = (delta, finish_reason) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
const schema = tool => ({ type: "function", function: { name: tool.name, parameters: tool.parameters } });
// The engine's state note ends every request's conversation; what the app sent last comes before it.
const lastText = body => body.messages.at(-2).content;

// One step of a streamed reply: words, an action call or both. Calls the engine
// makes without streaming (accounts, checks, summaries) answer with `once`.
// `client` answers through an application's API client factory instead of a connection, the client it
// resolves carrying these fields.
function fixture({ reply = () => ({ text: "Done." }), once = () => "Done.", execute, failure,
  descriptors = [{ name: "action_execute", parameters: { type: "object" } }], authorize = () => {}, limits, connection = {}, client } = {}) {
  const requests = [], streamed = [], executions = [], messages = [], order = [];
  let accepted = false;
  const resolve = async () => {
    await authorize();
    return { providerId: "test", model: "exact-model", sdkPackage: "@ai-sdk/openai-compatible",
      apiKey: "test", baseURL: "http://test.invalid/v1", ...connection };
  };
  const fetch = (_url, request) => {
    const body = JSON.parse(request.body);
    requests.push(body);
    order.push("model");
    if (failure) return failure(requests.length, request);
    if (!body.stream) {
      const content = once(body);
      // A call the model server refuses answers with its own response.
      if (content instanceof Response) return content;
      return Response.json({ choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    }
    streamed.push(body);
    const value = reply(streamed.length, body, request);
    if (value instanceof Promise) return value;
    const call = value.call ? frame({ tool_calls: [{ index: 0, id: value.id || `call_${streamed.length}`,
      function: { name: value.call, arguments: JSON.stringify(value.input || {}) } }] }, "tool_calls") : "";
    return new Response((value.text ? frame({ content: value.text }, call ? undefined : "stop") : "") + call,
      { headers: { "content-type": "text/event-stream" } });
  };
  const driver = createApiConversationDriver({ limits, fetch, ...(client ? { apiClientFactory: { resolveClient: async () =>
    ({ enabled: true, defaultModel: "exact-model", model: createAiConnectionClient(await resolve(), { fetch }).model, ...client }) } }
    : { connections: { resolve } }) });
  return { requests, streamed, executions, messages, order, run: (text = "Complete the task.", options = {}) => driver.run({
    configuration: { systemPrompt: "Use the supplied actions.", integrationId: "assistant" },
    context: { subjectId: "owner" }, input: { messageId: "request", text }, history: [],
    signal: new AbortController().signal, beforeDispatch: async () => {}, accept: async () => { accepted = true; order.push("accept"); },
    onMessage: async message => { messages.push(message); },
    tools: descriptors && { descriptors, schemas: descriptors.map(schema), maximumArgumentBytes: 32768,
      async execute(input) {
        assert.equal(accepted, true, "Actions require prior admission");
        executions.push(input);
        return execute?.(input, executions.length) ?? { ok: true, result: { sequence: executions.length } };
      }
    },
    ...options
  }) };
}

test("each step streams as reply-N, a step with actions ends as commentary and the last step answers", async () => {
  const f = fixture({ reply: round => round === 1 ? { text: "Checking the bookings.", call: "action_execute" } : { text: "You have 3 bookings." } });
  const result = await f.run();
  assert.deepEqual(f.messages.map(({ id, role, complete }) => [id, role, complete]), [
    ["reply-1", "assistant", false], ["reply-1", "commentary", true], ["reply-2", "assistant", false], ["reply-2", "assistant", true]
  ]);
  // The answer leaves out the words already shown as commentary.
  assert.equal(f.messages.at(-1).text, "You have 3 bookings.");
  const quiet = fixture({ reply: round => round === 1 ? { text: "Checking the bookings.", call: "action_execute" } : { text: " " } });
  await quiet.run();
  assert.equal(quiet.messages.at(-1).text, "Checking the bookings.", "Commentary that is all there is stays the answer");
  assert.equal(f.streamed[1].messages.find(message => message.role === "tool").content, JSON.stringify({ sequence: 1 }));
  assert.deepEqual(result, { metadata: {} });
});

test("a step's words complete as commentary before any of its actions runs, and only once", async () => {
  const shownBefore = [];
  const f = fixture({ reply: round => round === 1 ? { text: "Checking the bookings.", call: "action_execute" } : { text: "You have 3 bookings." },
    execute: () => { shownBefore.push(f.messages.map(({ id, role, text, complete }) => [id, role, text, complete]).at(-1)); } });
  await f.run();
  assert.deepEqual(shownBefore, [["reply-1", "commentary", "Checking the bookings.", true]]);
  assert.deepEqual(f.messages.map(({ id, role, complete }) => [id, role, complete]), [
    ["reply-1", "assistant", false], ["reply-1", "commentary", true], ["reply-2", "assistant", false], ["reply-2", "assistant", true]
  ]);
});

test("a step's words past the progress or output limit fail the reply before any of its actions runs", async () => {
  for (const [limits, error] of [
    [{ maxApiToolProgressCharacters: 21 }, /Application tool progress text exceeds the configured API limit/],
    [{ maxOutputCharacters: 21 }, /The assistant exceeded the configured response limit/]
  ]) {
    const f = fixture({ limits, reply: () => ({ text: "Checking the bookings.", call: "action_execute" }) });
    await assert.rejects(f.run(), error);
    assert.deepEqual(f.executions, [], "Nothing runs");
    assert.equal(f.requests.length, 1, "Nothing else is asked of the model");
  }
  const bounded = fixture({ limits: { maxApiToolProgressCharacters: 22 },
    reply: round => round === 1 ? { text: "Checking the bookings.", call: "action_execute" } : { text: "You have 3 bookings." } });
  await bounded.run();
  assert.equal(bounded.executions.length, 1, "Progress at its limit runs");
});

test("every action goes through the application receipt with a per-step id and its arguments", async () => {
  const f = fixture({ reply: round => round < 3 ? { call: "action_execute", id: "call_0", input: { round } } : { text: "Both are saved." },
    once: () => JSON.stringify({ unsupported: [] }) });
  await f.run();
  assert.deepEqual(f.executions, [
    { id: "reply-1:call_0", name: "action_execute", arguments: JSON.stringify({ round: 1 }) },
    { id: "reply-2:call_0", name: "action_execute", arguments: JSON.stringify({ round: 2 }) }
  ]);
  const failed = fixture({ reply: round => round === 1 ? { call: "action_execute" } : { text: "It could not run." },
    execute: () => ({ ok: false, error: { code: "action_failed", message: "Not allowed" } }) });
  await failed.run();
  assert.equal(failed.streamed[1].messages.find(message => message.role === "tool").content,
    JSON.stringify({ error: { code: "action_failed", message: "Not allowed" } }), "A failed action reaches the model as its error");
});

test("admission precedes every model call, the state note gives the time, and a denied connection calls nothing", async () => {
  const f = fixture();
  await f.run("What day is it today?");
  assert.deepEqual(f.order, ["accept", "model"]);
  assert.deepEqual(f.executions, [], "No action runs before the model asks for one");
  assert.equal(f.requests[0].messages[0].content, "Use the supplied actions.", "The state note is not in the system prompt");
  assert.equal(f.requests[0].messages.at(-1).role, "user");
  assert.match(f.requests[0].messages.at(-1).content, /^Current state, from the system\. It is the truth; earlier messages may be out of date:\n- The time: .+ UTC\. The person may be in another time zone\.$/u,
    "The state note follows the conversation, so the history before it stays in the provider's prompt cache");
  const denied = fixture({ authorize: () => { throw new Error("Connection access revoked"); } });
  await assert.rejects(denied.run(), /Connection access revoked/);
  assert.deepEqual(denied.requests, []);
  let calls = 0;
  const revoked = fixture({ authorize: () => { if (++calls > 1) throw new Error("Connection access revoked"); },
    reply: () => ({ call: "action_execute" }) });
  await assert.rejects(revoked.run(), /Connection access revoked/);
  assert.equal(revoked.requests.length, 1, "Each later model call authorizes the connection again");
  assert.equal(revoked.executions.length, 1);
});

test("unknown tool outcomes never enter ordinary failure recovery or request another action", async () => {
  const f = fixture({ reply: () => ({ call: "action_execute" }), execute: () => {
    throw Object.assign(new Error("Inspect the interrupted action"), { code: "conversation_tool_outcome_unknown" });
  } });
  await assert.rejects(f.run(), { code: "conversation_tool_outcome_unknown" });
  assert.equal(f.executions.length, 1);
  assert.equal(f.requests.length, 1);
});

test("cancelling ends the reply with the signal's reason and no answer", async () => {
  const controller = new AbortController();
  const f = fixture({ reply: (_round, _body, request) => {
    queueMicrotask(() => controller.abort(Object.assign(new Error("Stopped by the person"), { code: "stopped" })));
    return new Promise((_resolve, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }));
  } });
  await assert.rejects(f.run("Work on it.", { signal: controller.signal }), { code: "stopped" });
  assert.equal(f.requests.length, 1);
  assert.equal(f.messages.some(message => message.complete), false);
});

test("raw markup in a reply carries on once, told that nothing in it ran, and a rewrite of markup alone fails the reply", async () => {
  const f = fixture({ reply: () => ({ text: "<invoke name=\"action_execute\"></invoke>" }) });
  // It completed with no answer at all, which left the turn's last shown words, a draft a check had sent back, as its
  // answer: now it fails, saying why.
  await assert.rejects(f.run(), { message: "The answer a check sent back was rewritten without any words to show." });
  assert.equal(f.streamed.length, 2, "The check sends the reply back once");
  assert.equal(lastText(f.streamed[1]), CHECKS.markup);
  assert.equal(f.messages.some(message => message.complete && message.role === "assistant"), false, "People never see the markup");
});

test("a reply that stops at announcing its next step carries on once", async () => {
  const f = fixture({ reply: round => ({ text: round === 1 ? "Let me check that." : "Here is the result: 3 bookings." }) });
  await f.run();
  assert.equal(f.streamed.length, 2);
  assert.equal(lastText(f.streamed[1]), CHECKS.stoppedShort);
  assert.equal(f.streamed[1].messages.some(message => message.content === "Let me check that."), false, "Its closing words are dropped");
  assert.deepEqual(f.messages.filter(message => message.complete).map(message => [message.id, message.text]),
    [["reply-1", "Here is the result: 3 bookings."]], "The redo answers in the place of the reply it was sent back from");
});

test("a claim no action supports carries on once with what was claimed", async () => {
  const f = fixture({ reply: round => round === 1 ? { text: "I've created the booking." } : round === 2 ? { call: "action_execute" } : { text: "The booking is in." },
    once: body => body.messages[0].content.startsWith("You check an assistant's reply") ? JSON.stringify({ unsupported: ["I've created the booking"] }) : "" });
  const result = await f.run();
  assert.equal(f.requests.filter(body => !body.stream).length, 1, "One claim check");
  assert.equal(lastText(f.streamed[1]), CHECKS.unsupported(["I've created the booking"]));
  assert.equal(f.executions.length, 1);
  assert.equal(f.messages.at(-1).text, "The booking is in.");
  assert.equal(result.metadata.check, "unsupported");
});

// What the person is left looking at: the runtime keeps one message per id, the last one sent under
// it, where the id first appeared. A streamed answer that a later answer under another id follows is
// kept too, as progress.
const onScreen = messages => [...new Map(messages.map(({ id, role, text }) => [id, [role, text]]))]
  .map(([id, [role, text]]) => [id, role, text]);

// An app (28 Nov): the claims check sent back a complete answer, and the person saw it beside its redo,
// two answers a little different. Each check's redo takes the place of the answer it sent back.
// An app (3 Dec): taking its place silently, the redo read as a glitch, "it answered twice, then the
// first one vanished". The redo carries the answer it replaced as a withdrawn draft, with the check
// that sent it back, so the person can see why it changed and open what it said.
test("a reply a check sends back is replaced on screen by its redo, which carries it as a withdrawn draft", async () => {
  const claimed = body => body.messages[0].content.startsWith("You check an assistant's reply") ? JSON.stringify({ unsupported: ["I've created the booking"] }) : "";
  for (const [check, first, redo, once, shown, draft] of [
    ["markup", "Here it is.<invoke name=\"action_execute\"></invoke>", [{ text: "The booking is in." }], undefined,
      [["reply-1", "assistant", "The booking is in."]], "Here it is."],
    // A redo step with words and an action: its words, as progress, take the place of the reply.
    ["stoppedShort", "Let me check that.", [{ text: "Checking the bookings.", call: "action_execute" }, { text: "You have 3 bookings." }], undefined,
      [["reply-1", "commentary", "Checking the bookings."], ["reply-3", "assistant", "You have 3 bookings."]], "Let me check that."],
    // A redo step that only acts shows nothing: the redo's answer takes the place.
    ["unsupported", "I've created the booking.", [{ call: "action_execute" }, { text: "The booking is in." }], claimed,
      [["reply-1", "assistant", "The booking is in."]], "I've created the booking."]
  ]) {
    const f = fixture({ reply: round => round === 1 ? { text: first } : redo[round - 2], ...(once ? { once } : {}) });
    const result = await f.run();
    assert.equal(result.metadata.check, check);
    assert.deepEqual(onScreen(f.messages), shown, `${check}: the redo replaces the reply it sent back`);
    assert.equal(f.messages.at(-1).complete, true);
    const firstShown = f.messages.findIndex(message => message.text !== draft && message.id === "reply-1");
    assert.deepEqual(f.messages.slice(0, firstShown).map(message => message.withdrawn), f.messages.slice(0, firstShown).map(() => undefined),
      `${check}: the reply carries no draft while the person reads it`);
    assert.deepEqual([...new Set(f.messages.slice(firstShown).map(message => `${message.id} ${JSON.stringify(message.withdrawn ?? null)}`))],
      [`reply-1 ${JSON.stringify({ text: draft, check })}`, ...shown.slice(1).map(([id]) => `${id} null`)],
      `${check}: every message shown in the reply's place carries the words the person saw and the check, and no other does`);
  }
  const hidden = fixture({ reply: round => ({ text: round === 1 ? "<invoke name=\"action_execute\"></invoke>" : "The booking is in." }) });
  await hidden.run();
  assert.equal(hidden.messages.some(message => message.withdrawn), false, "A reply the person never saw leaves no draft");
});

// An app may turn the answer checks off (its assistant surface's answerChecks: false): its replies are then
// shown as the model wrote them, with no check's extra model call, no redo and no withdrawn draft.
test("with answer checks off, no reply is checked or sent back, and nothing but the reply calls the model", async () => {
  const claimed = () => JSON.stringify({ unsupported: ["I've created the booking"] });
  for (const [first, shown] of [["Here it is.<invoke name=\"action_execute\"></invoke>", "Here it is."],
    ["Let me check that.", "Let me check that."], ["I've created the booking.", "I've created the booking."]]) {
    const f = fixture({ client: { answerChecks: false }, once: claimed, reply: round => round === 1 ? { text: first } : { text: "A redo." } });
    const result = await f.run();
    assert.equal(f.requests.length, 1, `${shown}: the reply's own model call is the only one`);
    assert.deepEqual(result, { metadata: {} });
    assert.deepEqual(f.messages.filter(message => message.complete).map(message => [message.text, message.withdrawn]), [[shown, undefined]]);
  }
  const on = fixture({ client: { answerChecks: true }, once: claimed,
    reply: round => round === 1 ? { text: "I've created the booking." } : round === 2 ? { call: "action_execute" } : { text: "The booking is in." } });
  assert.equal((await on.run()).metadata.check, "unsupported", "Turned on, as by default, the checks run");
});

test("an answerChecks other than true or false is refused before any model call", async () => {
  for (const answerChecks of ["false", 0, null, "off"]) {
    const f = fixture({ client: { answerChecks } });
    await assert.rejects(f.run(), { name: "TypeError", message: "An API client's answerChecks must be true or false." }, String(answerChecks));
    assert.equal(f.requests.length, 0, `${answerChecks}: nothing is asked of the model`);
  }
});

test("an application client that is turned off or has no model refuses the reply before any model call", async () => {
  for (const client of [{ enabled: false }, { model: null }]) {
    const f = fixture({ client });
    await assert.rejects(f.run(), { message: "Assistant provider is not configured." }, JSON.stringify(client));
    assert.equal(f.requests.length, 0, `${JSON.stringify(client)}: nothing is asked of the model`);
    assert.deepEqual(f.messages, []);
  }
});

// The claim that app's Colleague was sent back for: an email it read said the documents were forwarded,
// and the reply passed that on in its own words. The flagged claim is judged again on the passages of
// the reply's own action results that match it, and the reply is not sent back.
test("a claim the reply's own action results report, even in other words, is not sent back", async () => {
  const email = { subject: "Re: berth change", body: `Hi all,\n\n${"Pilots are booked for 06:00 and the tugs are confirmed. ".repeat(5)}\nBoth documents were forwarded to OCEAN EMERALD at 08:35 by our Singapore desk.` };
  const claim = "the two were also forwarded to MV Ocean Emerald at 08:35";
  const answer = `The agency's email says ${claim}; the master hasn't replied yet.`;
  const f = fixture({ reply: round => round === 1 ? { text: "Reading the thread.", call: "action_execute" } : { text: answer },
    execute: () => ({ ok: true, result: email }),
    once: body => body.messages[0].content.startsWith("You check an assistant's reply") ? JSON.stringify({ unsupported: [claim] }) : JSON.stringify({ reported: [1] }) });
  const result = await f.run();
  const checks = f.requests.filter(body => !body.stream);
  assert.equal(checks.length, 2, "The claims are checked, and the flagged one is judged on the record");
  assert.match(checks[1].messages.at(-1).content, /Both documents were forwarded to OCEAN EMERALD at 08:35 by our Singapore desk\./u);
  assert.equal(f.streamed.length, 2, "The reply is not sent back");
  assert.deepEqual(result, { metadata: {} });
  assert.equal(f.messages.at(-1).text, answer);
});

test("at the step limit the reply ends with the engine's account of where it got to", async () => {
  const account = "I looked twice and stopped there; say the word and I'll carry on.";
  const f = fixture({ limits: { maxSteps: 2 }, reply: () => ({ call: "action_execute" }), once: () => account });
  const result = await f.run();
  assert.equal(f.executions.length, 2);
  const [summing] = f.requests.filter(body => !body.stream);
  assert.match(summing.messages[0].content, /^You are the assistant, a personal assistant bot\. You were working on the person's request but stopped early because I reached the most steps I take in one go\./u);
  assert.deepEqual(f.messages.filter(message => message.complete && message.role === "assistant").map(message => [message.id, message.text]),
    [["reply-3", account]]);
  assert.deepEqual(result, { metadata: { unfinished: "I reached the most steps I take in one go" } });
});

test("the engine's own account ends the reply and is not sent back as stopping short", async () => {
  // An empty answer to the account call leaves the engine's fallback account, which ends "…and I'll pick it up…".
  const f = fixture({ limits: { maxSteps: 2 }, reply: () => ({ call: "action_execute" }), once: () => "" });
  const result = await f.run();
  assert.equal(f.executions.length, 2, "No second pass runs more actions after the step limit");
  assert.equal(f.streamed.some(body => lastText(body) === CHECKS.stoppedShort), false);
  const answers = f.messages.filter(message => message.complete && message.role === "assistant");
  assert.equal(answers.length, 1);
  assert.match(answers[0].text, /^I stopped before finishing, because I reached the most steps I take in one go\. Ask me to carry on/u);
  assert.deepEqual(result, { metadata: { unfinished: "I reached the most steps I take in one go" } });
});

test("a provider failure before anything was done is the reply's error, after the engine's retries", async () => {
  const f = fixture({ failure: () => new Response('{"error":{"message":"Capacity unavailable"}}',
    { status: 429, headers: { "content-type": "application/json", "retry-after-ms": "0" } }) });
  await assert.rejects(f.run(), /Capacity unavailable/);
  assert.equal(f.requests.length, 7, "Six retries, then the error");
  assert.equal(f.messages.length, 0);
});

test("a long history is compacted: the summary and its last turn are saved, only later turns are read, and the system prompt still leads", async () => {
  const turns = Array.from({ length: 6 }, (_, index) => ({ turnId: String(index + 1).padStart(6, "0"),
    user: { role: "user", messageId: `m${index}`, text: `Question ${index} ${"x".repeat(4000)}` },
    assistant: { role: "assistant", text: `Answer ${index}` }, messages: [] }));
  const saved = [], phases = [];
  const f = fixture({ descriptors: null, limits: { contextTokens: 10_000 }, once: () => "The person asked six long questions." });
  const systemPrompt = "Application rule: always quote fees in euros.";
  await f.run("Next question", { configuration: { systemPrompt, integrationId: "assistant" }, history: turns, summary: "Earlier: hello.",
    saveSummary: async value => { saved.push(value); }, onEvent: async event => { phases.push(event.phase); } });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].text, "The person asked six long questions.");
  const summarizing = f.requests.find(body => !body.stream);
  assert.match(summarizing.messages.at(-1).content, /The summary so far, of everything before the messages below:\n<<summary>>\nEarlier: hello\./u);
  const kept = turns.slice(turns.findIndex(turn => turn.turnId === saved[0].throughTurnId) + 1);
  assert.ok(kept.length > 0 && kept.length < turns.length);
  const [request] = f.streamed;
  // The conversation's system prompt still leads the model's instructions after the compaction.
  assert.equal(request.messages[0].role, "system");
  assert.ok(request.messages[0].content.startsWith(`${systemPrompt}\n\n`), "The system prompt survives compaction");
  assert.match(request.messages[0].content, /Summary of the earlier part of this conversation[^]*The person asked six long questions\./u);
  assert.deepEqual(request.messages.slice(0, -1).filter(message => message.role === "user").map(message => message.content),
    [...kept.map(turn => turn.user.text), "Next question"]);
  assert.deepEqual(phases, ["compacting", "working"]);
});

test("a compaction whose summary call fails is logged, nothing is saved, and the reply still answers within its window", async t => {
  const turns = Array.from({ length: 6 }, (_, index) => ({ turnId: String(index + 1).padStart(6, "0"),
    user: { role: "user", messageId: `m${index}`, text: `Question ${index} ${"x".repeat(4000)}` },
    assistant: { role: "assistant", text: `Answer ${index}` }, messages: [] }));
  const logged = [];
  t.mock.method(console, "error", (...line) => { logged.push(line.join(" ")); });
  const saved = [], phases = [];
  const f = fixture({ descriptors: null, limits: { contextTokens: 10_000 }, reply: () => ({ text: "The fee is 40 euros." }),
    once: () => Response.json({ error: { message: "Summaries are switched off" } }, { status: 400 }) });
  await f.run("Next question", { history: turns, saveSummary: async value => { saved.push(value); },
    onEvent: async event => { phases.push(event.phase); } });
  assert.ok(f.requests.some(body => !body.stream), "the summary was asked for");
  assert.deepEqual(saved, [], "a failed summary saves nothing");
  const compacting = logged.filter(line => line.startsWith("Compacting a conversation: "));
  assert.equal(compacting.length, 1);
  assert.match(compacting[0], /Summaries are switched off/u);
  assert.deepEqual(phases, ["compacting", "working"], "the phase that announced the compaction still ends at working");
  assert.equal(f.messages.at(-1).text, "The fee is 40 euros.");
  const [request] = f.streamed;
  assert.equal(lastText(request), "Next question", "the request still ends with the new question before the state note");
  assert.ok(request.messages.some(message => message.content === turns.at(-1).user.text), "the newest turn is still read");
  assert.equal(request.messages.some(message => /Summary of the earlier part/u.test(message.content)), false, "no summary was made");
});

test("history replays each recorded action under the provider's own call id", async () => {
  const f = fixture({ descriptors: null });
  const call = { id: "reply-2:toolu_01", name: "action_execute", arguments: JSON.stringify({ day: "today" }),
    result: { ok: true, result: { bookings: 3 } } };
  await f.run("And tomorrow?", { history: [{ turnId: "000001", user: { role: "user", messageId: "m1", text: "Bookings today?" },
    assistant: { role: "assistant", text: "You have 3." }, metadata: { applicationTools: [call] }, messages: [] }] });
  const [request] = f.requests;
  assert.deepEqual(request.messages.filter(message => message.tool_calls).flatMap(message => message.tool_calls.map(({ id }) => id)), ["toolu_01"]);
  assert.deepEqual(request.messages.filter(message => message.role === "tool").map(message => [message.tool_call_id, message.content]),
    [["toolu_01", JSON.stringify({ bookings: 3 })]]);
});

test("a short history is read whole with its stored summary, and nothing is saved", async () => {
  const saved = [];
  const f = fixture({ descriptors: null });
  await f.run("Next question", { summary: "Earlier: hello.", saveSummary: async value => { saved.push(value); },
    history: [{ turnId: "000003", user: { role: "user", messageId: "m3", text: "Hi" }, assistant: { role: "assistant", text: "Hello" }, messages: [] }] });
  assert.deepEqual(saved, []);
  assert.equal(f.requests.length, 1);
  assert.match(f.requests[0].messages[0].content, /Summary of the earlier part of this conversation[^]*Earlier: hello\./u);
  assert.deepEqual(f.requests[0].messages.slice(1, -1).map(message => message.content), ["Hi", "Hello", "Next question"]);
});

// Inside one long turn, old action results give way to a note once the request nears the model's
// own window, not the million-token one the engine's defaults are sized for: sized for that, a
// smaller model's request overflowed long before anything was left out.
test("a long turn's old action results give way within the model's window", async () => {
  const f = fixture({ limits: { contextTokens: 10_000 },
    reply: round => round <= 22 ? { call: "action_execute", input: { page: round } } : { text: "Read every page." },
    execute: (_input, count) => ({ ok: true, result: { page: count, rows: "row ".repeat(1000) } }) });
  await f.run("Read every page of the report.");
  assert.equal(f.executions.length, 22);
  const last = JSON.stringify(f.streamed.at(-1).messages);
  assert.match(last, /was left out to save room/u);
  assert.match(last, /\\"page\\":22/u, "the newest results stay");
});

// OpenAI's and xAI's Responses APIs keep each request and its answer unless a request says not
// to; the provider's 400 ends each reply after its first request, which is all this reads.
test("a reply reasons at the conversation's effort, else its connection's, on every call; without either its steps reason at high effort", async () => {
  // The reply claims an action, so the claims check, a one-shot call, runs after it. A conversation's effort has
  // always reached the engine's checks, summaries and accounts too, and the connection's does the same. Without
  // either, the steps reason by default (the fixture's connection is OpenAI-compatible under the name "test"),
  // and the one-shot calls don't; "none" asks the model not to, and "provider-default" sends no setting.
  for (const [configured, declared, steps, checks] of [[undefined, "low", "low", "low"], ["medium", "low", "medium", "medium"],
    ["medium", undefined, "medium", "medium"], [undefined, undefined, "high", undefined], [undefined, "none", "none", "none"],
    [undefined, "provider-default", undefined, undefined]]) {
    const f = fixture({ reply: () => ({ text: "I've sent the note." }), once: () => "", connection: declared ? { effort: declared } : {} });
    await f.run("Send the note.", { configuration: { systemPrompt: "Use the supplied actions.", integrationId: "assistant",
      ...(configured ? { effort: configured } : {}) } });
    const oneShot = f.requests.filter(body => !body.stream);
    assert.ok(f.streamed.length && oneShot.length, `${configured}/${declared}: the reply streamed and was checked`);
    assert.deepEqual(f.streamed.map(body => body.reasoning_effort), f.streamed.map(() => steps), `${configured}/${declared}`);
    assert.deepEqual(oneShot.map(body => body.reasoning_effort), oneShot.map(() => checks), `${configured}/${declared}`);
  }
});

/**
 * The first request a reply sends to `sdkPackage`'s `model` (provider `providerId`), at the connection's `effort`
 * when given: the provider refuses it (400, in whatever error format), which ends the reply after that request,
 * all this reads.
 */
async function firstRequest({ sdkPackage, providerId, model, effort }) {
  const bodies = [];
  const driver = createApiConversationDriver({ connections: { resolve: async () => ({ providerId, model, sdkPackage, apiKey: "test",
    ...(sdkPackage === "@ai-sdk/openai-compatible" ? { baseURL: "http://test.invalid/v1" } : {}), ...(effort ? { effort } : {}) }) },
  fetch: async (_url, request) => {
    bodies.push(JSON.parse(request.body));
    return Response.json({ error: { message: "Stopped by the test", type: "invalid_request_error" } }, { status: 400 });
  } });
  await assert.rejects(driver.run({ configuration: { systemPrompt: "Help.", integrationId: "assistant" },
    context: {}, input: { messageId: "request", text: "Plan my week." }, history: [],
    signal: new AbortController().signal, beforeDispatch: async () => {}, accept: async () => {}, onMessage: async () => {} }));
  assert.equal(bodies.length, 1, "The reply ends at the provider's refusal of its first request");
  return bodies[0];
}

// Every SDK an AI connection can name, with one of its models that reasons, and where that SDK's adapter puts the
// reasoning a reply's step asks for. A model's reasoning was asked for only where REASONING.on's options named its
// adapter (anthropic, and an OpenAI-compatible host under the name deepseek); every other one got none. Perplexity's
// adapter takes no reasoning setting, and its reasoning models always reason.
const REASONING_PATHS = Object.freeze([
  ["@ai-sdk/openai-compatible", "opencode", "deepseek-v4-flash", body => body.reasoning_effort],
  ["@ai-sdk/openai-compatible", "zai", "glm-5", body => body.reasoning_effort],
  ["@ai-sdk/openai-compatible", "deepseek", "deepseek-v4-flash", body => body.reasoning_effort],
  ["@ai-sdk/anthropic", "anthropic", "claude-sonnet-4-6", body => body.output_config?.effort],
  ["@ai-sdk/openai", "openai", "gpt-5", body => body.reasoning?.effort],
  ["@ai-sdk/google", "google", "gemini-3-pro-preview", body => body.generationConfig?.thinkingConfig?.thinkingLevel],
  ["@ai-sdk/groq", "groq", "openai/gpt-oss-120b", body => body.reasoning_effort],
  ["@openrouter/ai-sdk-provider", "openrouter", "deepseek/deepseek-v4-flash", body => body.reasoning?.effort],
  ["@ai-sdk/cerebras", "cerebras", "gpt-oss-120b", body => body.reasoning_effort],
  ["@ai-sdk/mistral", "mistral", "magistral-medium-latest", body => body.reasoning_effort],
  ["@ai-sdk/togetherai", "togetherai", "deepseek-ai/DeepSeek-V4-Flash", body => body.reasoning_effort],
  ["@ai-sdk/xai", "xai", "grok-4.6", body => body.reasoning?.effort ?? body.reasoning_effort]
]);
for (const [sdkPackage, providerId, model, asked] of REASONING_PATHS) {
  test(`a reply's step asks ${providerId}'s ${model} (${sdkPackage}) to reason by default, in that SDK's own field`, async () => {
    assert.equal(asked(await firstRequest({ sdkPackage, providerId, model })), "high");
  });
}

test("a connection's declared effort reaches OpenRouter, whose adapter takes no standard setting", async () => {
  const body = await firstRequest({ sdkPackage: "@openrouter/ai-sdk-provider", providerId: "openrouter", model: "deepseek/deepseek-v4-flash", effort: "low" });
  assert.equal(body.reasoning?.effort, "low");
});

test("a provider that refuses to reason fails the reply, naming the setting that turns it off, and is not asked again without it", async () => {
  // An OpenAI-compatible host whose model takes no reasoning_effort answers it with 400, as some hosts do.
  const refusal = async () => Response.json({ error: { message: "reasoning_effort is not supported for this model" } }, { status: 400 });
  const refusing = (_count, body) => body.reasoning_effort ? refusal() : { text: "Done." };
  const f = fixture({ reply: refusing });
  await assert.rejects(f.run(), { message: /reasoning_effort is not supported for this model[^]*by default[^]*reasoning effort to "provider-default"/u });
  assert.deepEqual(f.streamed.map(body => body.reasoning_effort), ["high"], "Nothing is sent again without reasoning");
  // A declared effort's refusal names it, and provider-default, which sends no setting, lets that model answer.
  const declared = fixture({ connection: { effort: "low" }, reply: refusing });
  await assert.rejects(declared.run(), { message: /reasoning_effort is not supported for this model[^]*"low"[^]*"provider-default"/u });
  const off = fixture({ connection: { effort: "provider-default" }, reply: refusing });
  await off.run();
  assert.equal(off.messages.at(-1).text, "Done.");
});

test("a connection declaring an effort the engine does not support is refused before any model call", async () => {
  const f = fixture({ connection: { effort: "ultra" } });
  await assert.rejects(f.run(), { name: "TypeError", message: "The AI connection declares a reasoning effort the API engine does not support." });
  assert.equal(f.requests.length, 0);
});

test("a reply offering an unsaved tool asks the Responses APIs to keep nothing; one without leaves the default", async () => {
  const stored = async (sdkPackage, unsaved) => {
    const bodies = [];
    const driver = createApiConversationDriver({ connections: { resolve: async () => ({ providerId: "test", model: "exact-model",
      sdkPackage, apiKey: "test" }) }, fetch: async (_url, request) => {
      bodies.push(JSON.parse(request.body));
      return Response.json({ error: { message: "Stopped by the test", type: "invalid_request_error" } }, { status: 400 });
    } });
    const descriptors = [{ name: "surveys_open", unsaved, parameters: { type: "object" } }];
    await assert.rejects(driver.run({ configuration: { systemPrompt: "Use the supplied actions.", integrationId: "assistant" },
      context: {}, input: { messageId: "request", text: "Which surveys are open?" }, history: [],
      signal: new AbortController().signal, beforeDispatch: async () => {}, accept: async () => {}, onMessage: async () => {},
      tools: { descriptors, schemas: descriptors.map(schema), maximumArgumentBytes: 32768, execute: () => assert.fail("Nothing runs") } }),
    /Stopped by the test/);
    assert.equal(bodies.length, 1);
    return bodies[0].store;
  };
  assert.equal(await stored("@ai-sdk/openai", true), false);
  assert.equal(await stored("@ai-sdk/xai", true), false);
  assert.equal(await stored("@ai-sdk/openai", false), undefined, "A reply without unsaved tools is sent as before");
});

test("a step that only ran unsaved tools takes no reply number, so the saved ids show no gap", async () => {
  const descriptors = [{ name: "surveys_open", unsaved: true, parameters: { type: "object" } },
    { name: "action_execute", parameters: { type: "object" } }];
  const f = fixture({ descriptors, reply: round => round === 1 ? { call: "surveys_open", id: "private_call" }
    : round === 2 ? { call: "action_execute", id: "saved_call" } : { text: "Done." } });
  await f.run();
  assert.deepEqual(f.executions.map(({ id }) => id), ["reply-1:private_call", "reply-1:saved_call"]);
  assert.deepEqual(f.messages.filter(message => message.complete).map(({ id }) => id), ["reply-2"],
    "The answer is numbered as if the private step never happened");
});
