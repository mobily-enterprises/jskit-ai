import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { shallowReactive } from "vue";

const entriesUrl = new URL("../src/client/conversation/transcriptEntries.js", import.meta.url).href;
const textUrl = new URL("../src/client/i18n.js", import.meta.url).href;
const blocksUrl = new URL("../src/shared/conversation/longTextBlocks.js", import.meta.url).href;

// The transcript's entries, with a message parser that counts its calls and the texts as their keys.
async function importEntries() {
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      if (url === textUrl) {
        return { format: "module", shortCircuit: true, source: "export function useJskitText() { return { locale: \"en\", " +
          "serverMessage: ({ message }) => message, formatDateTime: () => \"\" }; }" };
      }
      if (url === blocksUrl) {
        return { format: "module", shortCircuit: true, source: "export function parseLongTextReviewBlocks(text) { " +
          "globalThis.transcriptEntriesParses = (globalThis.transcriptEntriesParses || 0) + 1; return [text]; }" };
      }
      return nextLoad(url, context);
    }
  });
  try {
    return await import(`${entriesUrl}?counted`);
  } finally {
    hooks.deregister();
  }
}

const parses = () => globalThis.transcriptEntriesParses || 0;

function turn(index, reply = `Answer ${index}`) {
  const at = new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString();
  return { turnId: String(index), user: { messageId: `user-${index}`, text: `Question ${index}`, at },
    assistant: { messageId: `assistant-${index}`, role: "assistant", text: reply, at } };
}

test("a streamed token in a long transcript parses only the message that changed, past any cache size", async () => {
  const { useTranscriptEntries } = await importEntries();
  // 600 turns hold 1,200 messages, more than the 500 the cache once held.
  const turns = Array.from({ length: 600 }, (_value, index) => turn(index + 1));
  const props = shallowReactive({ turns });
  const { displayEntries } = useTranscriptEntries(props);
  assert.equal(displayEntries.value.length, 1200);
  const first = parses();
  props.turns = [...turns.slice(0, -1), turn(600, "Answer 600 and one more token")];
  assert.equal(displayEntries.value.at(-1).message.text, "Answer 600 and one more token");
  const streamed = parses() - first;
  // The changed reply's text and its (empty) closing text.
  assert.ok(streamed <= 2, `One streamed token parsed ${streamed} message texts of a 600-turn transcript.`);
});

test("the cache keeps only the messages the transcript still shows", async () => {
  const { useTranscriptEntries } = await importEntries();
  const turns = Array.from({ length: 3 }, (_value, index) => turn(index + 1));
  const props = shallowReactive({ turns });
  const { displayEntries } = useTranscriptEntries(props);
  assert.equal(displayEntries.value.length, 6);
  // The first turn leaves the transcript, then comes back: it is parsed again, as a message no longer shown is
  // not kept.
  props.turns = turns.slice(1);
  assert.equal(displayEntries.value.length, 4);
  const before = parses();
  props.turns = turns;
  assert.equal(displayEntries.value.length, 6);
  assert.ok(parses() - before >= 2, "A message the transcript stopped showing was kept in the cache.");
});
