import assert from "node:assert/strict";
import test from "node:test";
import { createSchema } from "json-rest-schema";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { readTextPart } from "@jskit-ai/assistant-core/server";
import { createServiceToolCatalog } from "../src/server/lib/serviceToolCatalog.js";

const KIB = 1024;
const context = Object.freeze({ actor: { id: "operator" }, surface: "app", permissions: ["mail.read"] });
const EMAIL_TEXT_PART = 2000;
const READ_ON_PART = 16_000;

/**
 * A 35-email conversation like the largest in production: each email quotes all the ones before, so the thread runs
 * to about 900 KB. Email 20's text has an emoji where its first part ends, so a part would end between its halves.
 */
function mailbox() {
  const emails = new Map();
  let quoted = "";
  for (let index = 1; index <= 35; index += 1) {
    const own = `Email ${index}: the agent confirms "berth 7" ✓.\n${"Cargo and crew notes, line by line. ".repeat(38)}`;
    const whole = `${own}\n${quoted}`;
    const text = index === 20 ? `${whole.slice(0, EMAIL_TEXT_PART - 1)}🚢${whole.slice(EMAIL_TEXT_PART - 1)}` : whole;
    emails.set(String(index), { id: String(index), threadId: "thread-9", direction: "in", subject: `Re: MV Ocean ${index}`, bodyText: text });
    quoted = `> ${text}`.replaceAll("\n", "\n> ");
  }
  emails.set("36", { id: "36", threadId: "thread-9", direction: "out", subject: "Thanks", bodyText: "Thank you." });
  return emails;
}

/**
 * An inbox's actions as an application declares them: the conversation read, whose emails' text is long text read
 * on by messages.read_text, the read itself, and one email read with its text at the top of its result. The text
 * fields are noTrim, as a part may start or end with a space.
 */
function inboxActions(emails, { longText } = {}) {
  const base = { version: 1, channels: ["automation"], surfaces: ["app"], permission: { require: "all", permissions: ["mail.read"] } };
  const anyResult = { schema: createSchema({ result: { type: "none", required: false, nullable: true } }), mode: "replace" };
  const actions = createActionCatalogue();
  actions.register({ contributorId: "test.inbox", domain: "test", actions: [{
    ...base, id: "inbox.threads.read", kind: "query", output: anyResult,
    input: { schema: createSchema({ threadId: { type: "string", required: true } }), mode: "replace" },
    extensions: { assistant: { description: "Read one inbox conversation.", longText: longText ?? {
      "result.messages[].bodyText": { partLength: EMAIL_TEXT_PART, readAction: "inbox.messages.read_text", input: (email) => ({ messageId: email.id }) }
    } } },
    execute: async ({ threadId }) => ({ result: { id: threadId, subject: "MV Ocean port call", messages: [...emails.values()] } })
  }, {
    ...base, id: "inbox.messages.read", kind: "query",
    input: { schema: createSchema({ messageId: { type: "string", required: true } }), mode: "replace" },
    output: { schema: createSchema({ id: { type: "string", required: true }, subject: { type: "string", required: true },
      bodyText: { type: "string", noTrim: true, required: true } }), mode: "replace" },
    extensions: { assistant: { longText: {
      bodyText: { partLength: EMAIL_TEXT_PART, readAction: "inbox.messages.read_text", input: (email) => ({ messageId: email.id }) }
    } } },
    execute: async ({ messageId }) => {
      const { id, subject, bodyText } = emails.get(messageId);
      return { id, subject, bodyText };
    }
  }, {
    ...base, id: "inbox.messages.read_text", kind: "query",
    input: { schema: createSchema({ messageId: { type: "string", required: true }, offset: { type: "integer", min: 0, required: false } }), mode: "replace" },
    output: { schema: createSchema({ messageId: { type: "string", required: true }, text: { type: "string", noTrim: true, required: true },
      offset: { type: "integer", required: true }, nextOffset: { type: "integer", nullable: true, required: true },
      total: { type: "integer", required: true } }), mode: "replace" },
    execute: async ({ messageId, offset = 0 }) => ({ messageId, ...readTextPart(emails.get(messageId).bodyText, offset, READ_ON_PART) })
  }] });
  return actions;
}

/** The inbox's tools on a surface whose result limit is 128 KiB, as the application's assistant surface sets it. */
function createInbox(emails = mailbox()) {
  const catalog = createServiceToolCatalog(inboxActions(emails), { maxToolResultBytes: 128 * KIB });
  const toolSet = catalog.resolveToolSet(context);
  const call = async (name, input) => {
    const outcome = await catalog.executeToolCall({ toolName: name, argumentsText: JSON.stringify(input), context, toolSet });
    assert.equal(outcome.ok, true, JSON.stringify(outcome.error));
    return outcome.result;
  };
  return { emails, toolSet, call };
}

/** An email's whole text as the model reads it: its first part, then the read action from each offset it is given. */
async function readOnFrom(call, email) {
  let text = email.bodyText;
  let next = email.bodyTextRest.input;
  while (next) {
    const part = await call("inbox_messages_read_text", next);
    assert.equal(part.offset, next.offset, "each part starts where the one before ended");
    text += part.text;
    next = part.nextOffset === null ? null : { ...next, offset: part.nextOffset };
  }
  return text;
}

test("a conversation's long email texts come as first parts with a Rest pointer, so the 900 KB thread fits whole", async () => {
  const { emails, call } = createInbox();
  const raw = JSON.stringify({ result: { id: "thread-9", subject: "MV Ocean port call", messages: [...emails.values()] } });
  assert.ok(raw.length > 800 * KIB, `the conversation as stored runs to ${raw.length} characters`);

  const thread = await call("inbox_threads_read", { threadId: "thread-9" });
  assert.equal(thread.toolResultPart, undefined, "the thread is not cut as a whole");
  assert.ok(Buffer.byteLength(JSON.stringify(thread)) <= 128 * KIB);
  const messages = thread.result.messages;
  assert.deepEqual(messages.map(email => email.id), [...emails.keys()]);
  for (const email of messages) {
    const stored = emails.get(email.id).bodyText;
    if (stored.length <= EMAIL_TEXT_PART) {
      assert.equal(email.bodyText, stored, "a short text comes whole");
      assert.equal(Object.hasOwn(email, "bodyTextRest"), false);
      continue;
    }
    assert.equal(stored.startsWith(email.bodyText), true);
    assert.deepEqual(email.bodyTextRest, { characters: stored.length - email.bodyText.length, actionId: "inbox.messages.read_text",
      input: { messageId: email.id, offset: email.bodyText.length } });
    assert.equal(await readOnFrom(call, email), stored, `email ${email.id} reads on to its whole text, with no gap or overlap`);
  }
  const twentieth = messages.find(email => email.id === "20");
  assert.equal(twentieth.bodyText.length, EMAIL_TEXT_PART - 1, "the first part ends before the emoji instead of between its halves");
  assert.equal(twentieth.bodyText, twentieth.bodyText.toWellFormed());
});

test("a typed result's long text is cut after its output check, and its tool tells the model how it comes", async () => {
  const { emails, toolSet, call } = createInbox();
  const email = await call("inbox_messages_read", { messageId: "12" });
  assert.deepEqual(Object.keys(email), ["id", "subject", "bodyText", "bodyTextRest"]);
  assert.equal(email.bodyText, emails.get("12").bodyText.slice(0, EMAIL_TEXT_PART));
  assert.equal(await readOnFrom(call, email), emails.get("12").bodyText);
  const short = await call("inbox_messages_read", { messageId: "36" });
  assert.deepEqual(short, { id: "36", subject: "Thanks", bodyText: "Thank you." });

  const description = toolSet.tools.find(tool => tool.name === "inbox_threads_read").description;
  assert.equal(description, "Read one inbox conversation. Long text in result.messages[].bodyText (then bodyTextRest) comes as its first part; " +
    "its Rest field says how many characters are left out and gives the actionId and input that read the next part, whose nextOffset says " +
    "where the one after starts (null at the end). Read on whenever what you need may be further on.");
  assert.equal(toolSet.tools.find(tool => tool.name === "inbox_messages_read_text").description, "Run inbox.messages.read_text.");
});

test("a wrong long-text declaration stops the catalogue, naming the action and the path", () => {
  const read = { partLength: 100, readAction: "inbox.messages.read_text", input: (email) => ({ messageId: email.id }) };
  const refusals = [
    [{ "messages[].": read }, /"messages\[\]\.": a path is field names joined by dots/u],
    [{ "messages.[]": read }, /a path is field names joined by dots/u],
    [{ "messages[].bodyText[]": read }, /ends in the text field/u],
    [{ bodyText: { ...read, partLength: 0 } }, /partLength must be a whole number of characters, 1 or more/u],
    [{ bodyText: { ...read, input: { messageId: "1" } } }, /input must be a function of the record/u],
    [{ bodyText: { ...read, readAction: "inbox.messages.missing" } }, /readAction must name a query action on the automation channel/u],
    [{ bodyText: { ...read, readAction: "inbox.threads.read" } }, null],
    [[], /it must map each text field's path/u]
  ];
  for (const [longText, refusal] of refusals) {
    const resolve = () => createServiceToolCatalog(inboxActions(mailbox(), { longText })).resolveToolSet(context);
    if (refusal) assert.throws(resolve, error => error instanceof TypeError && /^Action "inbox\.threads\.read"/u.test(error.message) &&
      refusal.test(error.message), JSON.stringify(Object.keys(longText)));
    else assert.doesNotThrow(resolve, "any automation query can read on");
  }
});
