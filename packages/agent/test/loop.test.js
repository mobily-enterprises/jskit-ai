import assert from "node:assert/strict";
import test from "node:test";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { z } from "zod";
import { chatModel, compactMessages, createTool, runLoop } from "../src/server/index.js";

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 }
};
const answering = (text) => new MockLanguageModelV4({
  doGenerate: async () => ({ content: [{ type: "text", text }], finishReason: { unified: "stop", raw: "stop" }, usage: USAGE, warnings: [] })
});
const failing = () => new MockLanguageModelV4({
  doGenerate: async () => {
    throw new Error("The model is down.");
  }
});
// The error lines a run logs, which the test asserts instead of printing.
const errors = (t) => {
  const logged = t.mock.method(console, "error", () => {});
  return () => logged.mock.calls.map((call) => call.arguments.join(" "));
};
const loop = (options) => runLoop({ name: "Helper", instructions: "Help.", history: [{ role: "user", content: "Hello" }], maxSteps: 2, ...options });

// A wrong callback would otherwise fail inside a model step, where the AI SDK drops the error.
test("a callback option given as null fails at runLoop entry with a TypeError naming it", async () => {
  for (const option of ["onSteps", "onStep", "clean", "throwIf"]) {
    const model = answering("Hi.");
    await assert.rejects(loop({ model, [option]: null }), { name: "TypeError", message: `runLoop: ${option} must be a function, or left out for its default.` });
    assert.equal(model.doGenerateCalls.length, 0, `${option} is refused before the model is called`);
  }
  await assert.rejects(compactMessages({ model: answering("Summary."), messages: [], onCompacting: null }), {
    name: "TypeError",
    message: "compactMessages: onCompacting must be a function, or left out for its default."
  });
});

test("an omitted callback option takes its named default", async (t) => {
  const logged = errors(t);
  const answered = await loop({ model: answering("Hi there.") });
  assert.equal(answered.text, "Hi there.", "with no onStep or onSteps, the steps finish unheard");
  const stopped = await loop({ model: failing() });
  assert.match(stopped.text, /^I stopped before finishing, because something went wrong on my side\./u, "with no throwIf, a failed call ends with an account");
  await assert.rejects(loop({ model: failing(), throwIf: () => true }), { message: "The model is down." });
  assert.deepEqual(logged(), ["Helper's reply stopped: The model is down."], "a run that ends with an account logs why; one that throws does not");
});

// A model call that fails before any step finished leaves nothing to account for: a summing-up given only the request
// said the request back as if it were a finding ("My check for your birthday plans didn't actually run…"). So no model
// is asked; the reply is the plain line.
test("a turn cut off before any step finished ends with the plain line, without asking the model to sum up", async (t) => {
  const logged = errors(t);
  let calls = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      calls++;
      if (calls === 1) throw new Error("The model is down.");
      return { content: [{ type: "text", text: "I didn't get anywhere: your Hello wasn't answered." }], finishReason: { unified: "stop", raw: "stop" }, usage: USAGE, warnings: [] };
    }
  });
  const stopped = await loop({ model });
  assert.equal(stopped.text, "I stopped before finishing, because something went wrong on my side. Ask me to carry on and I'll pick it up from where things are.");
  assert.equal(calls, 1, "no summing-up call");
  assert.deepEqual(logged(), ["Helper's reply stopped: The model is down."]);
});

// A prompt cache reuses only an unchanged start, and the state note changes every turn (it
// carries the time): ahead of the history it would leave the whole history uncached. Replayed
// as the model read and wrote it (the note in its place, the reasoning, the model's own argument
// order, results as sent), the previous turn caches through its end.
test("the next turn's request begins, byte for byte, with the previous turn's last request and its output", async () => {
  const bodies = [];
  const outputs = [
    { reasoning_content: "They want the account named.", content: "",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "rename", arguments: '{"acknowledgement":"On it","name":"Ada"}' } }] },
    { reasoning_content: "Renamed; say so.", content: "Renamed it to Ada." },
    { reasoning_content: "Nothing to look up.", content: "Tomorrow is clear." }
  ];
  const fetch = async (_url, request) => {
    bodies.push(JSON.parse(request.body));
    const message = { role: "assistant", ...outputs[bodies.length - 1] };
    return new Response(JSON.stringify({ id: `r${bodies.length}`, created: 0, model: "deepseek-v4-flash",
      choices: [{ index: 0, message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), { headers: { "content-type": "application/json" } });
  };
  const model = chatModel({ apiKey: "test", model: "deepseek-v4-flash", baseURL: "http://deepseek.test", fetch });
  const inputs = [];
  // The schema lists the keys in another order than the model writes them, and adds a default.
  const tools = { rename: createTool({ id: "rename", description: "Rename the account.",
    inputSchema: z.object({ name: z.string(), acknowledgement: z.string(), loud: z.boolean().default(false) }),
    execute: (input) => {
      inputs.push(input);
      return { renamed: true, log: "x".repeat(10000) };
    } }) };
  const note = (time) => `Current state, from the system:\n- The time: ${time} UTC.`;
  const ask = (history, time) => loop({ model, tools, history, state: note(time), maxSteps: 5 });

  const first = await ask([{ role: "user", content: "Rename me to Ada" }], "10:00");
  await ask([{ role: "user", content: "Rename me to Ada" }, ...first.transcript, { role: "user", content: "And tomorrow?" }], "10:10");

  assert.deepEqual(inputs, [{ name: "Ada", acknowledgement: "On it", loud: false }], "The tool still gets its parsed input");
  const [, last, next] = bodies;
  const output = { role: "assistant", content: outputs[1].content, reasoning_content: outputs[1].reasoning_content };
  const replayed = JSON.stringify([...last.messages, output]).slice(0, -1);
  assert.equal(JSON.stringify(next.messages).slice(0, replayed.length), replayed);
  assert.equal(last.messages.find((message) => message.tool_calls).tool_calls[0].function.arguments, outputs[0].tool_calls[0].function.arguments, "The model's own arguments, within the turn too");
  assert.equal(next.messages.at(-1).content, note("10:10"), "The new note is the last message");
});

// A step finished (a look), then the model failed: the account sums up from the person's request and that step.
test("the account of a reply that stopped early reads the person's request, not the state note", async (t) => {
  const logged = errors(t);
  let calls = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      calls++;
      if (calls === 1) return { content: [{ type: "tool-call", toolCallId: "c1", toolName: "look", input: "{}" }],
        finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: USAGE, warnings: [] };
      if (calls === 2) throw new Error("The model is down.");
      return { content: [{ type: "text", text: "I looked, then couldn't reach the model." }], finishReason: { unified: "stop", raw: "stop" }, usage: USAGE, warnings: [] };
    }
  });
  const stopped = await loop({ model, tools: lookTool([]), state: "Current state, from the system:\n- The time: 10:00 UTC." });
  assert.equal(stopped.account, "I looked, then couldn't reach the model.");
  assert.match(model.doGenerateCalls[2].prompt.at(-1).content[0].text, /^The request: Hello\n/u);
  assert.deepEqual(logged(), ["Helper's reply stopped: The model is down."]);
});

// A model that asks for `perStep(step)` tool calls in each step it is offered tools, and answers
// once a step withholds them (toolChoice "none"); `obeys: false` asks for calls even then.
function calling(perStep, { obeys = true, answer = "Here is what I found, and what I could not check." } = {}) {
  let step = 0;
  return new MockLanguageModelV4({
    doGenerate: async (options) => {
      if (options.toolChoice?.type === "none" && obeys) {
        return { content: [{ type: "text", text: answer }], finishReason: { unified: "stop", raw: "stop" }, usage: USAGE, warnings: [] };
      }
      step += 1;
      const content = Array.from({ length: perStep(step) }, (_, index) => ({
        type: "tool-call", toolCallId: `c${step}-${index}`, toolName: "look", input: "{}"
      }));
      return { content, finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: USAGE, warnings: [] };
    }
  });
}
function lookTool(runs) {
  return { look: { id: "look", description: "Look something up.", parameters: { type: "object", properties: {} },
    execute: async () => ({ seen: runs.push("look") }) } };
}
const withheld = (call) => call.toolChoice?.type === "none";
const lastText = (call) => call.prompt.at(-1).content.map((part) => part.text).join("");

test("a model asking for two tool calls a step ends, near its tool-call limit, with a step that answers without tools", async () => {
  const runs = [];
  const model = calling(() => 2);
  const result = await loop({ model, tools: lookTool(runs), maxSteps: 20, maxToolCalls: 5 });
  assert.equal(runs.length, 4, "Two steps of two calls; a third would pass the limit of five");
  assert.deepEqual(model.doGenerateCalls.map(withheld), [false, false, true], "The third step withholds the tools");
  assert.match(lastText(model.doGenerateCalls[2]), /answer the person from what you have gathered/u);
  assert.match(lastText(model.doGenerateCalls[2]), /what you could not check/u);
  assert.equal(result.transcript.at(-2).content, lastText(model.doGenerateCalls[2]), "The transcript keeps the note where the model read it");
  assert.equal(result.text, "Here is what I found, and what I could not check.");
  assert.equal(result.account, undefined);
  assert.equal(result.unfinished, undefined);
});

test("a step that asks for more tool calls than are left runs only those left, and the next step answers without tools", async () => {
  const runs = [];
  const model = calling((step) => (step === 1 ? 1 : 3));
  const result = await loop({ model, tools: lookTool(runs), maxSteps: 20, maxToolCalls: 3 });
  assert.equal(runs.length, 3, "No call past the limit runs");
  assert.deepEqual(model.doGenerateCalls.map(withheld), [false, false, true]);
  const results = model.doGenerateCalls[2].prompt.filter((message) => message.role === "tool").flatMap((message) => message.content);
  assert.equal(results.length, 4);
  assert.match(JSON.stringify(results.at(-1).output), /Not run/u, "The call past the limit is answered without running");
  assert.equal(result.text, "Here is what I found, and what I could not check.");
});

test("a reply that reaches its tool-call limit exactly at a step's end answers in one more step, without tools", async () => {
  const runs = [];
  const model = calling(() => 2);
  const result = await loop({ model, tools: lookTool(runs), maxSteps: 20, maxToolCalls: 4 });
  assert.equal(runs.length, 4);
  assert.deepEqual(model.doGenerateCalls.map(withheld), [false, false, true]);
  assert.equal(result.text, "Here is what I found, and what I could not check.");
});

test("a final step that asks for tools anyway runs none of them, and ends the reply with throwIf's error or an account", async (t) => {
  const logged = errors(t);
  const runs = [];
  await assert.rejects(loop({ model: calling(() => 1, { obeys: false }), tools: lookTool(runs), maxSteps: 20, maxToolCalls: 2, throwIf: () => true }),
    { code: "agent_tool_call_limit" });
  assert.equal(runs.length, 2, "The final step's call does not run");
  const accounted = await loop({ model: calling(() => 1, { obeys: false }), tools: lookTool([]), maxSteps: 20, maxToolCalls: 2 });
  assert.match(accounted.text, /because I reached the most tool calls I make in one go/u);
  assert.deepEqual(logged(), ["Helper's reply stopped: The reply reached its tool-call limit, and its final step asked for tools again instead of answering."]);
});

test("maxToolCalls is a whole number of calls, 0 answering at once without tools; anything else is refused", async () => {
  const runs = [];
  const model = calling(() => 1);
  const result = await loop({ model, tools: lookTool(runs), maxToolCalls: 0 });
  assert.equal(runs.length, 0);
  assert.deepEqual(model.doGenerateCalls.map(withheld), [true]);
  assert.equal(result.text, "Here is what I found, and what I could not check.");
  for (const maxToolCalls of [-1, 1.5, "3", null]) {
    await assert.rejects(loop({ model: answering("Hi."), maxToolCalls }), { name: "TypeError", message: /^runLoop: maxToolCalls must be/u });
  }
});

// A last step the output limit stopped while still thinking, before any words of its own, is unfinished, not an empty
// answer: the reply says so and can carry on. One the limit stopped after it had written its answer is that answer.
for (const written of ["", "Here is most of what I found"]) {
  test(`a last step stopped by the output limit ${written ? "after writing its answer is that answer" : "before any words is unfinished, and resumable"}`, async () => {
    let calls = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        calls++;
        if (calls === 1) return { content: [{ type: "reasoning", text: "Thinking about it at length…" }, ...(written ? [{ type: "text", text: written }] : [])],
          finishReason: { unified: "length", raw: "length" }, usage: USAGE, warnings: [] };
        return { content: [{ type: "text", text: "I thought about it at length and stopped before answering." }], finishReason: { unified: "stop", raw: "stop" }, usage: USAGE, warnings: [] };
      }
    });
    const result = await loop({ model, maxSteps: 4 });
    if (written) {
      assert.equal(result.text, written);
      assert.equal(result.unfinished, undefined);
      assert.equal(result.account, undefined);
    } else {
      assert.equal(result.unfinished, "my thinking ran past the most I write in one go");
      assert.equal(result.account, "I thought about it at length and stopped before answering.");
    }
  });
}

// A model call that waits until it is aborted, as a provider does on a slow step.
const waiting = () => new MockLanguageModelV4({
  doGenerate: ({ abortSignal }) => new Promise((_resolve, reject) => {
    abortSignal.addEventListener("abort", () => reject(abortSignal.reason), { once: true });
  })
});

// A reply that runs out of time is unfinished and carries on by itself; Stop ends the run at once.
test("a reply past its deadline ends unfinished, with an account, and resumable", async (t) => {
  const logged = errors(t);
  const stopped = await loop({ model: waiting(), deadlineMs: 20, carriesOn: true });
  assert.equal(stopped.unfinished, "it was taking too long");
  assert.equal(stopped.account, "I paused because it was taking too long, and I'm carrying on from where things are by myself now.");
  assert.equal(stopped.text, stopped.account);
  assert.equal(logged().length, 1);
  assert.match(logged()[0], /^Helper's reply stopped: /u);
});

test("aborting the given signal ends the run at once with the signal's reason, without an account", async () => {
  const controller = new AbortController();
  const reason = new Error("The person pressed Stop.");
  const running = loop({ model: waiting(), signal: controller.signal, throwIf: () => false });
  setTimeout(() => controller.abort(reason), 5);
  await assert.rejects(running, (error) => error === reason);
});

// A model that looks something up in its first step and answers in its second.
function lookingThenAnswering(answer = "Found it.") {
  let calls = 0;
  return new MockLanguageModelV4({
    doGenerate: async () => {
      calls++;
      if (calls === 1) return { content: [{ type: "tool-call", toolCallId: "c1", toolName: "look", input: "{}" }],
        finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: USAGE, warnings: [] };
      return { content: [{ type: "text", text: answer }], finishReason: { unified: "stop", raw: "stop" }, usage: USAGE, warnings: [] };
    }
  });
}

test("onStep hears each finished step, and onSteps gets the cleaned transcript so far after each", async () => {
  const steps = [];
  const saved = [];
  const result = await loop({ model: lookingThenAnswering(), tools: lookTool([]), maxSteps: 4,
    onStep: (step) => steps.push({ calls: step.toolCalls.map((call) => call.toolName), text: step.text }),
    onSteps: async (transcript) => saved.push(transcript) });
  assert.equal(result.text, "Found it.");
  assert.deepEqual(steps, [{ calls: ["look"], text: "" }, { calls: [], text: "Found it." }]);
  assert.deepEqual(saved.map((transcript) => transcript.map((message) => message.role)), [["assistant", "tool"], ["assistant", "tool", "assistant"]]);
  assert.deepEqual(saved.at(-1), result.transcript, "the last save is the reply's transcript");
  assert.ok(saved.flat().every((message) => !Array.isArray(message.content) || message.content.every((part) => part.type === "reasoning" || !("providerOptions" in part))),
    "saved without the provider's bookkeeping");
});

// Saving steps is the app's business: a save that fails is logged, and the reply still finishes.
test("an onSteps that rejects is logged, and the reply still finishes", async (t) => {
  const logged = errors(t);
  const result = await loop({ model: lookingThenAnswering(), tools: lookTool([]), maxSteps: 4, onSteps: async () => {
    throw new Error("The disk is full.");
  } });
  assert.equal(result.text, "Found it.");
  assert.equal(result.account, undefined);
  assert.deepEqual(logged(), ["Saving Helper's steps: The disk is full.", "Saving Helper's steps: The disk is full."], "one line for each step's save");
});

// A reply that ends with no words gets an account, unless it may only chime in (quietIfEmpty).
test("a reply that writes nothing ends with an account, unless quietIfEmpty lets it say nothing", async () => {
  const silent = () => {
    let calls = 0;
    return new MockLanguageModelV4({ doGenerate: async () => {
      calls++;
      return { content: [{ type: "text", text: calls === 1 ? "" : "I looked into it but had nothing to add." }], finishReason: { unified: "stop", raw: "stop" }, usage: USAGE, warnings: [] };
    } });
  };
  const model = silent();
  const accounted = await loop({ model });
  assert.equal(accounted.text, "I looked into it but had nothing to add.");
  assert.equal(accounted.account, "I looked into it but had nothing to add.");
  assert.equal(accounted.unfinished, undefined, "an empty answer is not resumable");
  assert.deepEqual(accounted.transcript.at(-1), { role: "assistant", content: "I looked into it but had nothing to add." });
  assert.match(model.doGenerateCalls[1].prompt[0].content, /stopped early because I didn't write anything at the end\./u);

  const quietModel = silent();
  const quiet = await loop({ model: quietModel, quietIfEmpty: true });
  assert.equal(quiet.text, "");
  assert.equal(quiet.account, undefined);
  assert.equal(quiet.unfinished, undefined);
  assert.equal(quietModel.doGenerateCalls.length, 1, "nothing is summed up");
});

// A streaming model: each call answers with the next list of stream parts.
function streaming(...calls) {
  let index = 0;
  return new MockLanguageModelV4({ doStream: async () => ({ stream: convertArrayToReadableStream(calls[index++]) }) });
}
const words = (id, ...deltas) => [{ type: "text-start", id }, ...deltas.map((delta) => ({ type: "text-delta", id, delta })), { type: "text-end", id }];
const finish = (unified) => ({ type: "finish", finishReason: { unified, raw: unified }, usage: USAGE });

test("with onText the reply streams each step's words so far, starting again at each step", async () => {
  const heard = [];
  const model = streaming(
    [{ type: "stream-start", warnings: [] }, ...words("t1", "Let me ", "look."), { type: "tool-call", toolCallId: "c1", toolName: "look", input: "{}" }, finish("tool-calls")],
    [{ type: "stream-start", warnings: [] }, ...words("t2", "Found ", "it."), finish("stop")]
  );
  const runs = [];
  const result = await loop({ model, tools: lookTool(runs), maxSteps: 4, onText: (text) => heard.push(text) });
  assert.deepEqual(heard, ["Let me ", "Let me look.", "Found ", "Found it."]);
  assert.equal(runs.length, 1);
  assert.equal(result.text, "Let me look.\n\nFound it.");
  assert.equal(result.account, undefined);
  assert.equal(result.unfinished, undefined);
});

test("a streamed reply whose stream fails ends with an account, or with the error when throwIf says so", async (t) => {
  const logged = errors(t);
  const broken = () => streaming([{ type: "stream-start", warnings: [] }, ...words("t1", "Let me "), { type: "error", error: new Error("The stream broke.") }]);
  const heard = [];
  const stopped = await loop({ model: broken(), onText: (text) => heard.push(text) });
  assert.deepEqual(heard, ["Let me "]);
  assert.equal(stopped.text, "I stopped before finishing, because something went wrong on my side. Ask me to carry on and I'll pick it up from where things are.");
  assert.deepEqual(logged(), ["Helper's reply stopped: The stream broke."]);
  await assert.rejects(loop({ model: broken(), onText: () => {}, throwIf: () => true }), { message: "The stream broke." });
});
