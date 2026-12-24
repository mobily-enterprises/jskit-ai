import assert from "node:assert/strict";
import test from "node:test";
import { createSchema } from "json-rest-schema";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createConversationRuntime, createMemoryConversationStorage } from "../src/server/conversation/index.js";
import { MCP_TOOL_CATALOG_OPTIONS, createMcpToolServer } from "../src/server/lib/mcpToolServer.js";
import { createServiceToolCatalog } from "../src/server/lib/serviceToolCatalog.js";
import { KEPT_RESULT_CHARACTERS, KEPT_RESULT_MILLISECONDS, createToolResultParts } from "../src/server/lib/toolResultParts.js";

const KIB = 1024;
const context = Object.freeze({ actor: { id: "operator" }, surface: "app", applicationId: "test", subjectId: "operator", permissions: ["mail.read"] });
const frame = (delta, finish_reason = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
const stream = body => new Response(body, { headers: { "content-type": "text/event-stream" } });
// A part that ends on an unpaired backslash or inside a \u escape of the JSON text.
const ENDS_INSIDE_ESCAPE = /(?:^|[^\\])(?:\\\\)*\\(?:u[0-9a-fA-F]{0,3})?$/u;

/**
 * A mail conversation as an inbox reads it: 35 emails, each quoting the ones before, in several scripts, with quotes,
 * line breaks, emoji and a lone surrogate (which JSON writes as a \u escape). About 230 KB of JSON.
 */
function mailThread() {
  const messages = [];
  for (let index = 1; index <= 35; index += 1) {
    const quoted = messages.map((message) => `> ${message.bodyText.slice(0, 120)}`).join("\n");
    messages.push({
      id: String(index),
      fromName: `Agent ${index} — Ägypten 漢字`,
      subject: `Re: "MV Ocean" ETA 🚢 \ud800`,
      bodyText: `Dear all,\nETA update ${index}: berth 7 at 06:00 ✓.\n${"Cargo notes, line by line; \"hold 3\" clear. ".repeat(110)}\n${quoted}`
    });
  }
  return { id: "thread-9", subject: "MV Ocean port call", messages };
}

/** An application's mail actions: a conversation read that answers `read()`, and an unsaved one. */
function mailActions(read = mailThread) {
  const anyResult = { schema: createSchema({ result: { type: "none", required: false, nullable: true } }), mode: "replace" };
  const base = { version: 1, channels: ["automation"], surfaces: ["app"], permission: { require: "all", permissions: ["mail.read"] },
    input: { schema: createSchema({ threadId: { type: "string", required: true } }), mode: "replace" }, output: anyResult };
  const actions = createActionCatalogue();
  actions.register({ contributorId: "test.mail", domain: "test", actions: [
    { ...base, id: "mail.threads.read", kind: "query", execute: async () => ({ result: read() }) },
    { ...base, id: "mail.drafts.preview", kind: "query", extensions: { assistant: { unsaved: true } }, execute: async () => ({ result: read() }) }
  ] });
  return actions;
}

/** Every part of a cut result, read on from its first by each nextOffset with `readOn(part)`. */
async function readEveryPart(first, readOn) {
  const parts = [first];
  while (parts.at(-1).nextOffset !== null) parts.push(await readOn(parts.at(-1)));
  return parts;
}

/** That the parts hold `whole` exactly: each starts where the one before ended, each fits, and none splits an escape. */
function assertWhole(parts, whole, maxBytes) {
  assert.equal(parts[0].offset, 0);
  for (const [index, part] of parts.entries()) {
    if (index > 0) assert.equal(part.offset, parts[index - 1].nextOffset, "no gap and no overlap");
    assert.equal(part.total, whole.length);
    assert.ok(Buffer.byteLength(JSON.stringify({ toolResultPart: part })) <= maxBytes, `part ${index} fits the limit`);
    assert.equal(part.text, part.text.toWellFormed(), `part ${index} splits no character`);
    assert.doesNotMatch(part.text, ENDS_INSIDE_ESCAPE, `part ${index} ends outside an escape`);
  }
  assert.equal(parts.at(-1).nextOffset, null);
  assert.equal(parts.map((part) => part.text).join(""), whole);
}

test("an over-limit result reaches the model as its first part with a note and a handle, never a 413, and reading on gives the rest exactly", async t => {
  const requests = [];
  const runtime = createConversationRuntime({ storage: createMemoryConversationStorage(), actions: mailActions(), authorize: () => true,
    connections: { resolve: async () => ({ providerId: "test", model: "test-model", sdkPackage: "@ai-sdk/openai-compatible",
      apiKey: "test", baseURL: "http://test.invalid/v1" }) },
    async fetch(_url, request) {
      const body = JSON.parse(request.body);
      // A check of the reply's claims, when the engine makes one, finds none unsupported.
      if (!body.stream) return Response.json({ id: "check", object: "chat.completion", created: 0, model: "test-model",
        choices: [{ index: 0, message: { role: "assistant", content: '{"unsupported": []}' }, finish_reason: "stop" }] });
      requests.push(body);
      const last = body.messages.filter(message => message.role === "tool").at(-1);
      const part = last && JSON.parse(last.content).toolResultPart;
      const call = (name, input) => frame({ tool_calls: [{ index: 0, id: `call${requests.length}`, type: "function",
        function: { name, arguments: JSON.stringify(input) } }] }) + frame({}, "tool_calls");
      if (!last) return stream(call("mail_threads_read", { threadId: "thread-9" }));
      // The model reads on while the part says more follows.
      if (part?.nextOffset) return stream(call("assistant_result_read", { resultId: part.resultId, offset: part.nextOffset }));
      return stream(frame({ content: "The berth is 7." }) + frame({}, "stop"));
    } });
  t.after(() => runtime.close());
  const conversation = await runtime.open({ id: "mail", context, configuration: { systemPrompt: "Read the mail.", integrationId: "assistant" } });
  await conversation.send({ messageId: "ask", text: "Which berth?" });
  const turn = (await conversation.wait()).conversationLog[0];

  assert.equal(turn.metadata.runtime.status, "complete");
  const seen = requests.slice(1).map(body => body.messages.filter(message => message.role === "tool").at(-1).content);
  for (const content of seen) assert.ok(Buffer.byteLength(content) <= 48 * KIB, "each tool result the model reads fits the default limit");
  const parts = seen.map(content => JSON.parse(content).toolResultPart);
  assert.equal(typeof parts[0].resultId, "string");
  assert.match(parts[0].note, /^This part holds characters 0 to \d+ of the tool result's \d+-character JSON text, so \d+ characters are left out\. Read on only if what you need may be further on: call assistant_result_read with \{ resultId, offset \}/u);
  assert.ok(parts.length >= 5, `a result of about 230 KB comes in parts (${parts.length})`);
  assertWhole(parts, JSON.stringify({ result: mailThread() }), 48 * KIB);
  assert.deepEqual(JSON.parse(parts.map(part => part.text).join("")), { result: mailThread() });
  assert.deepEqual(turn.metadata.applicationTools.map(call => [call.name, call.result.ok]),
    [["mail_threads_read", true], ...parts.slice(1).map(() => ["assistant_result_read", true])], "no call failed, none for its size");
});

test("a direct tool set reads on with assistant_result_read, for the person the result answered while the action is still theirs", async () => {
  const catalog = createServiceToolCatalog(mailActions());
  const toolSet = catalog.resolveToolSet(context);
  assert.deepEqual(toolSet.tools.map(tool => tool.name), ["mail_threads_read", "assistant_result_read"], "unsaved tools stay out; the reader comes last");
  const call = (name, input, caller = context) =>
    catalog.executeToolCall({ toolName: name, argumentsText: JSON.stringify(input), context: caller, toolSet: catalog.resolveToolSet(caller) });

  const first = await call("mail_threads_read", { threadId: "thread-9" });
  assert.equal(first.ok, true);
  const part = first.result.toolResultPart;
  const parts = await readEveryPart(part, async previous => {
    const next = await call("assistant_result_read", { resultId: part.resultId, offset: previous.nextOffset });
    assert.equal(next.ok, true);
    return next.result.toolResultPart;
  });
  assertWhole(parts, JSON.stringify({ result: mailThread() }), 48 * KIB);
  // A part a model asks for again is the same part; past the end there is nothing left.
  assert.deepEqual((await call("assistant_result_read", { resultId: part.resultId, offset: parts[1].offset })).result.toolResultPart, parts[1]);
  assert.deepEqual((await call("assistant_result_read", { resultId: part.resultId, offset: parts[0].total + 10 })).result.toolResultPart,
    { note: `This part holds characters ${parts[0].total} to ${parts[0].total} of the tool result's ${parts[0].total}-character JSON text: it is the last part.`,
      resultId: part.resultId, offset: parts[0].total, nextOffset: null, total: parts[0].total, text: "" });

  const unknown = { ok: false, error: { code: "assistant_tool_result_unknown", status: 404,
    message: "This tool result is no longer kept. Call its tool again, asking for less if it was too long." } };
  const otherPerson = { ...context, actor: { id: "another-operator" } };
  assert.deepEqual(await call("assistant_result_read", { resultId: part.resultId, offset: 0 }, otherPerson), unknown, "another person cannot read it");
  assert.deepEqual(await call("assistant_result_read", { resultId: part.resultId, offset: 0 }, { ...context, surface: "admin" }),
    { ok: false, error: { code: "assistant_tool_unknown", message: "Unknown tool." } }, "a surface with no tools has no reader");
  const withdrawn = { ...context, permissions: ["mail.read.other"] };
  const withdrawnSet = catalog.resolveToolSet({ ...withdrawn, permissions: ["mail.read"] });
  assert.deepEqual(await catalog.executeToolCall({ toolName: "assistant_result_read", context: withdrawn, toolSet: withdrawnSet,
    argumentsText: JSON.stringify({ resultId: part.resultId, offset: 0 }) }), unknown, "nor can the person once the action is no longer theirs");
  assert.deepEqual(await call("assistant_result_read", { resultId: "not-kept", offset: 0 }), unknown);
  assert.equal((await call("assistant_result_read", { resultId: part.resultId, offset: -1 })).error.code, "assistant_tool_result_read_invalid");
});

test("a kept result is read on only in the workspace whose action call produced it", async () => {
  const catalog = createServiceToolCatalog(mailActions());
  const alpha = { ...context, workspace: { slug: "alpha" } };
  const beta = { ...context, workspace: { slug: "beta" } };
  const call = (name, input, caller) =>
    catalog.executeToolCall({ toolName: name, argumentsText: JSON.stringify(input), context: caller, toolSet: catalog.resolveToolSet(caller) });
  const part = (await call("mail_threads_read", { threadId: "thread-9" }, alpha)).result.toolResultPart;
  const read = await call("assistant_result_read", { resultId: part.resultId, offset: part.nextOffset }, alpha);
  assert.equal(read.ok, true, "the same person reads on in the same workspace");
  assert.deepEqual(await call("assistant_result_read", { resultId: part.resultId, offset: part.nextOffset }, beta),
    { ok: false, error: { code: "assistant_tool_result_unknown", status: 404,
      message: "This tool result is no longer kept. Call its tool again, asking for less if it was too long." } },
    "the same person cannot read it from another workspace");
});

test("a discovery tool set keeps its three tools and reads on through its execute tool, an over-limit contract included", async () => {
  const catalog = createServiceToolCatalog(mailActions(), { maxDirectTools: 0 });
  const toolSet = catalog.resolveToolSet(context);
  assert.deepEqual(toolSet.tools.map(tool => tool.name), ["assistant_action_search", "assistant_action_contract", "assistant_action_execute"],
    "a native thread's fixed discovery tools stay as they are");
  const call = (name, input) => catalog.executeToolCall({ toolName: name, argumentsText: JSON.stringify(input), context, toolSet });
  const readOn = async previous => {
    const next = await call("assistant_action_execute", { actionId: "assistant.result.read", input: { resultId: previous.resultId, offset: previous.nextOffset } });
    assert.equal(next.ok, true);
    return next.result.toolResultPart;
  };

  await call("assistant_action_contract", { actionId: "mail.threads.read" });
  const first = (await call("assistant_action_execute", { actionId: "mail.threads.read", input: { threadId: "thread-9" } })).result.toolResultPart;
  assert.match(first.note, /call assistant_action_execute with \{ actionId: "assistant\.result\.read", input: \{ resultId, offset \} \}/u);
  assertWhole(await readEveryPart(first, readOn), JSON.stringify({ actionId: "mail.threads.read", version: 1, result: { result: mailThread() } }), 48 * KIB);

  // A search with thirty filters, whose contract is about 3 KB.
  const filters = Object.fromEntries(Array.from({ length: 30 }, (_, index) =>
    [`filter${index}`, { type: "string", required: false, description: `Mail whose field ${index} holds this text, in any case.` }]));
  const searchActions = createActionCatalogue();
  searchActions.register({ contributorId: "test.mail", domain: "test", actions: [{ id: "mail.search", version: 1, kind: "query",
    channels: ["automation"], surfaces: ["app"], permission: { require: "authenticated" },
    input: { schema: createSchema(filters), mode: "patch" }, output: { schema: createSchema({ count: { type: "number", required: true } }), mode: "replace" },
    execute: async () => ({ count: 0 }) }] });
  const small = createServiceToolCatalog(searchActions, { maxDirectTools: 0, maxToolResultBytes: KIB });
  const smallSet = small.resolveToolSet(context);
  const contract = await small.executeToolCall({ toolName: "assistant_action_contract", context, toolSet: smallSet,
    argumentsText: JSON.stringify({ actionId: "mail.search" }) });
  assert.equal(contract.ok, true, "a contract over the limit is cut, not refused");
  const contractParts = await readEveryPart(contract.result.toolResultPart, async previous => (await small.executeToolCall({
    toolName: "assistant_action_execute", context, toolSet: smallSet,
    argumentsText: JSON.stringify({ actionId: "assistant.result.read", input: { resultId: previous.resultId, offset: previous.nextOffset } })
  })).result.toolResultPart);
  assert.ok(contractParts.length >= 3, `the contract comes in parts (${contractParts.length})`);
  const whole = contractParts.map(part => part.text).join("");
  assertWhole(contractParts, whole, KIB);
  assert.deepEqual(Object.keys(JSON.parse(whole).inputSchema.properties), Object.keys(filters));
});

test("an unsaved action's over-limit result is cut but not kept, since reading on would save its parts", async () => {
  const catalog = createServiceToolCatalog(mailActions());
  const toolSet = catalog.resolveToolSet(context, { offerUnsaved: true });
  const cut = await catalog.executeToolCall({ toolName: "mail_drafts_preview", argumentsText: '{"threadId":"thread-9"}', context, toolSet });
  assert.equal(cut.ok, true);
  const part = cut.result.toolResultPart;
  assert.equal(part.resultId, null);
  assert.equal(typeof part.nextOffset, "number");
  assert.match(part.note, /characters are left out and cannot be read on: ask for less, with a narrower filter, fewer fields or a smaller page\.$/u);
  assert.ok(Buffer.byteLength(JSON.stringify(cut.result)) <= 48 * KIB);
});

test("a call with no signed-in person gets its over-limit result cut with nothing kept, since no one could read on in it alone", async () => {
  const actions = createActionCatalogue();
  actions.register({ contributorId: "test.notices", domain: "test", actions: [{ id: "notices.read", version: 1, kind: "query",
    channels: ["automation"], surfaces: ["app"], permission: { require: "none" },
    input: { schema: createSchema({}), mode: "replace" },
    output: { schema: createSchema({ text: { type: "string", required: true } }), mode: "replace" },
    execute: async () => ({ text: "Public notice. ".repeat(5000) }) }] });
  const catalog = createServiceToolCatalog(actions);
  const visitor = { surface: "app" };
  const toolSet = catalog.resolveToolSet(visitor);
  const cut = await catalog.executeToolCall({ toolName: "notices_read", argumentsText: "{}", context: visitor, toolSet });
  assert.equal(cut.result.toolResultPart.resultId, null);
  assert.match(cut.result.toolResultPart.note, /cannot be read on/u);
});

test("a cut ends between two items when one is near, else after a space in a long string, else after a whole character", async () => {
  const parts = createToolResultParts({ maxResultBytes: 2 * KIB });
  const owner = "operator";
  const readAll = async result => {
    const first = parts.fit(result, { owner, source: null, keep: true, readOn: "read on" }).toolResultPart;
    return readEveryPart(first, async previous => parts.read({ resultId: first.resultId, offset: previous.nextOffset },
      { owner, isReadable: () => true, readOn: "read on" }).toolResultPart);
  };

  const items = { rows: Array.from({ length: 200 }, (_, index) => ({ id: index, name: `Row ${index} "é"` })) };
  const rowParts = await readAll(items);
  assertWhole(rowParts, JSON.stringify(items), 2 * KIB);
  for (const part of rowParts.slice(0, -1)) assert.ok(part.text.endsWith(","), "each part ends between two items or members");

  const words = { body: "The vessel berths at seven, weather permitting. ".repeat(200) };
  const wordParts = await readAll(words);
  assertWhole(wordParts, JSON.stringify(words), 2 * KIB);
  for (const part of wordParts.slice(0, -1)) assert.ok(part.text.endsWith(" "), "a long text is cut after a word");

  const dense = { body: "🚢\"\\\n\ud800é漢".repeat(600) };
  assertWhole(await readAll(dense), JSON.stringify(dense), 2 * KIB);
});

test("reading a kept result to its end scans its JSON text a bounded number of times, not once more for every part", async () => {
  const parts = createToolResultParts({ maxResultBytes: 16 * KIB });
  const reader = { owner: "operator", isReadable: () => true, readOn: "read on" };
  const result = { rows: Array.from({ length: 12_000 }, (_, index) => ({ id: index, note: `Row ${index}: "hold 3" clear, berth 7.` })) };
  const whole = JSON.stringify(result);
  // Every character the parts look at goes through charCodeAt; count those looks while the result is read to its end.
  const charCodeAt = String.prototype.charCodeAt;
  let looks = 0;
  String.prototype.charCodeAt = function countedCharCodeAt(index) { looks += 1; return charCodeAt.call(this, index); };
  let all;
  try {
    const first = parts.fit(result, { ...reader, source: null, keep: true }).toolResultPart;
    all = await readEveryPart(first, async previous => parts.read({ resultId: first.resultId, offset: previous.nextOffset }, reader).toolResultPart);
  } finally {
    String.prototype.charCodeAt = charCodeAt;
  }
  assertWhole(all, whole, 16 * KIB);
  assert.ok(all.length > 30, `the result is read in many parts (${all.length})`);
  assert.ok(looks < 8 * whole.length, `${looks} looks for ${whole.length} characters`);
});

test("kept results go after their time or when newer ones need the room, oldest first", () => {
  let time = 0;
  const parts = createToolResultParts({ maxResultBytes: 4 * KIB, now: () => time });
  const reader = { owner: "operator", isReadable: () => true, readOn: "read on" };
  const keep = text => parts.fit({ text }, { ...reader, source: null, keep: true }).toolResultPart.resultId;
  const readable = resultId => {
    try { return parts.read({ resultId, offset: 0 }, reader).toolResultPart.offset === 0; }
    catch (error) { assert.equal(error.code, "assistant_tool_result_unknown"); return false; }
  };

  const early = keep("a".repeat(10 * KIB));
  time = KEPT_RESULT_MILLISECONDS - 1;
  assert.equal(readable(early), true);
  time = KEPT_RESULT_MILLISECONDS;
  assert.equal(readable(early), false, "a result is kept for KEPT_RESULT_MILLISECONDS");

  // Each kept text is {"text":"…"}: 11 characters more than its text.
  const third = Math.floor(KEPT_RESULT_CHARACTERS / 3) - 20;
  const [first, second, last] = ["x", "y", "z"].map(letter => keep(letter.repeat(third)));
  assert.deepEqual([first, second, last].map(readable), [true, true, true], "three thirds fit the room");
  const newest = keep("w".repeat(third));
  assert.deepEqual([first, second, last, newest].map(readable), [false, true, true, true], "the oldest gives way to the newest");
  const tooLong = parts.fit({ text: "v".repeat(KEPT_RESULT_CHARACTERS) }, { ...reader, source: null, keep: true }).toolResultPart;
  assert.equal(tooLong.resultId, null, "a result longer than all the room is cut but not kept");
  assert.deepEqual([second, last, newest].map(readable), [true, true, true], "and pushes nothing out");
});

test("a remote client reads on in a result past its 256 KiB, one message at a time", async () => {
  const twoThreads = () => ({ threads: [mailThread(), { ...mailThread(), id: "thread-10" }] });
  const mcp = createMcpToolServer({ catalog: createServiceToolCatalog(mailActions(twoThreads), MCP_TOOL_CATALOG_OPTIONS),
    serverInfo: { name: "Mail", version: "1" } });
  let id = 0;
  const call = async (name, args) => {
    const answer = await mcp.handle({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }, context);
    assert.equal(answer.result.isError, false, answer.result.content[0].text);
    return JSON.parse(answer.result.content[0].text).toolResultPart;
  };
  const first = await call("mail_threads_read", { threadId: "thread-9" });
  const parts = await readEveryPart(first, previous => call("assistant_result_read", { resultId: first.resultId, offset: previous.nextOffset }));
  assert.ok(parts.length >= 2);
  assertWhole(parts, JSON.stringify({ result: twoThreads() }), 256 * KIB);
});

test("a caller whose model cannot call the reader gets its results cut with nothing kept to read on in", async () => {
  const catalog = createServiceToolCatalog(mailActions());
  const direct = catalog.resolveToolSet(context, { offerResultReader: false });
  assert.deepEqual(direct.tools.map(tool => tool.name), ["mail_threads_read"]);
  const cut = await catalog.executeToolCall({ toolName: "mail_threads_read", argumentsText: '{"threadId":"thread-9"}', context, toolSet: direct });
  assert.equal(cut.result.toolResultPart.resultId, null);
  assert.match(cut.result.toolResultPart.note, /cannot be read on/u);

  const discovery = catalog.resolveToolSet(context, { discoveryOnly: true, offerResultReader: false });
  const read = await catalog.executeToolCall({ toolName: "assistant_action_execute", context, toolSet: discovery,
    argumentsText: JSON.stringify({ actionId: "assistant.result.read", input: { resultId: "any", offset: 0 } }) });
  assert.equal(read.error.code, "assistant_action_unknown");
  assert.throws(() => catalog.resolveToolSet(context, { offerResultReader: "no" }), /offerResultReader must be a boolean/u);
});
