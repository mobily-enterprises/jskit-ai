import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { compileScript, parse } from "@vue/compiler-sfc";
import { createSSRApp, defineComponent, h } from "vue";
import { renderToString } from "vue/server-renderer";

// In a conversation a workspace shares, a person's message by someone other than the reader names its author above it;
// the reader's own messages, and a conversation that names no authors, show none.
const conversationUrl = new URL("../src/client/conversation/", import.meta.url).href;
const transcriptUrl = new URL("AssistantTranscript.vue", conversationUrl).href;
const compiled = new Set(["AssistantTranscript.vue", "LongTextPreviewBlocks.vue", "LongTextInlineParts.vue"].map(name => new URL(name, conversationUrl).href));
const textUrl = new URL("../src/client/i18n.js", import.meta.url).href;
const ENGLISH = `const texts = ${readFileSync(new URL("../locales/en.json", import.meta.url), "utf8")};
const t = (key, params = {}) => key.split(".").reduce((value, part) => value?.[part], texts).replace(/\\{(\\w+)\\}/gu, (_match, name) => String(params[name]));
export function useJskitText() { return { t, locale: "en", serverMessage: ({ message }) => message, formatDateTime: () => "" }; }`;

async function importTranscript() {
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      if (url === textUrl) return { format: "module", shortCircuit: true, source: ENGLISH };
      if (!url.endsWith(".vue")) return nextLoad(url, context);
      if (!compiled.has(url)) return { format: "module", shortCircuit: true, source: "export default { render: () => null };" };
      const { descriptor } = parse(readFileSync(new URL(url), "utf8"));
      return { format: "module", shortCircuit: true,
        source: compileScript(descriptor, { id: url.split("/").at(-1).replace(".vue", ""), inlineTemplate: true }).content };
    }
  });
  try {
    return (await import(transcriptUrl)).default;
  } finally {
    hooks.deregister();
  }
}

async function authorsShown(transcript, authors) {
  const turns = authors.map((author, index) => {
    const user = { messageId: `m${index}`, role: "user", text: `Message ${index}.`, ...(author ? { author } : {}) };
    return { turnId: String(index + 1), user, messages: [user] };
  });
  const app = createSSRApp({ render: () => h(transcript, { turns }) });
  app.component("VBtn", defineComponent({ setup: (_props, { slots }) => () => h("button", slots.default?.()) }));
  app.component("VIcon", defineComponent({ render: () => null }));
  const html = await renderToString(app);
  return [...html.matchAll(/<p class="assistant-transcript__author[^"]*">([\s\S]*?)<\/p>/gu)].map(match => match[1].trim());
}

test("another person's message names its author; the reader's own and an unnamed conversation's show none", async () => {
  const transcript = await importTranscript();
  assert.deepEqual(await authorsShown(transcript, [
    { id: "1", name: "Ava Moretti", mine: false },
    { id: "2", name: "Ben Okafor", mine: true },
    { id: "3", name: "", mine: false }
  ]), ["Ava Moretti", "Another person"]);
  assert.deepEqual(await authorsShown(transcript, [null, null]), [], "A private conversation's messages name no one");
});

test("the author label sits 0.25rem above its message, and a pending message still dims its own footer", () => {
  const css = readFileSync(new URL("../src/client/conversation/AssistantTranscript.css", import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//gu, "");
  const rules = new Map([...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].map(match => [match[1].replace(/\s+/gu, " ").trim(), match[2]]));
  // The user bubble lays its parts out 0.75rem apart: the label takes back 0.5rem of that, so the name reads as its message's.
  assert.match(rules.get(".assistant-transcript__message--user") || "", /gap: 0\.75rem;/u);
  assert.match(rules.get(".assistant-transcript__author") || "", /margin: 0 0 -0\.5rem;/u);
  assert.match(rules.get(".assistant-transcript__message--pending .assistant-transcript__message-footer") || "",
    /color: rgba\(var\(--v-theme-on-surface\), 0\.7\);/u);
});
