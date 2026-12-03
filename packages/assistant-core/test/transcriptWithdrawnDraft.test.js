import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { compileScript, parse } from "@vue/compiler-sfc";
import { createSSRApp, defineComponent, h } from "vue";
import { renderToString } from "vue/server-renderer";

const conversationUrl = new URL("../src/client/conversation/", import.meta.url).href;
const transcriptUrl = new URL("AssistantTranscript.vue", conversationUrl).href;
// The components that draw a message's words; the transcript's other components draw nothing here.
const compiled = new Set(["AssistantTranscript.vue", "LongTextPreviewBlocks.vue", "LongTextInlineParts.vue"].map(name => new URL(name, conversationUrl).href));
const textUrl = new URL("../src/client/i18n.js", import.meta.url).href;
// The real English texts, as en.json words them.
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

async function render(transcript, assistant, assistantLabel = "Ava") {
  const user = { messageId: "question", role: "user", text: "Book Friday." };
  const turns = [{ turnId: "1", user, assistant, messages: [user, assistant] }];
  const app = createSSRApp({ render: () => h(transcript, { turns, assistantLabel }) });
  app.component("VBtn", defineComponent({ setup: (_props, { slots }) => () => h("button", slots.default?.()) }));
  app.component("VIcon", defineComponent({ render: () => null }));
  return renderToString(app);
}

const visibleText = html => html.replace(/<!--[\s\S]*?-->/gu, "").replace(/<[^>]+>/gu, " ").replace(/&#39;/gu, "'").replace(/\s+/gu, " ").trim();

test("a withdrawn draft shows as a collapsed line above the rewrite, which says why it was rewritten, naming the assistant", async () => {
  const transcript = await importTranscript();
  const draft = "I've booked Friday at ten.";
  for (const [check, reason] of [
    ["unsupported", "Rewritten after checking: the first version said things Ava hadn't looked up."],
    ["stoppedShort", "Rewritten after checking: the first version stopped at saying what Ava would do next, without doing it."],
    ["markup", "Rewritten after checking: the first version showed raw markup instead of a readable answer."]
  ]) {
    const html = await render(transcript, { messageId: "1:reply-1", role: "assistant", text: "Friday at ten is booked.", withdrawn: { text: draft, check } });
    const toggle = /<button([^>]*class="[^"]*assistant-transcript__withdrawn-toggle[^"]*"[^>]*)>([\s\S]*?)<\/button>/u.exec(html);
    assert.ok(toggle, `${check}: the draft line is a button`);
    assert.match(toggle[1], /aria-expanded="false"/u, `${check}: closed`);
    assert.equal(visibleText(toggle[2]), "Withdrawn draft");
    assert.equal(html.includes("booked Friday at ten"), false, `${check}: the draft's words stay folded`);
    const shown = visibleText(html);
    assert.ok(shown.includes(`Withdrawn draft ${reason} Friday at ten is booked.`), `${check}: the line, then why, then the rewrite: ${shown}`);
  }
  const plain = await render(transcript, { messageId: "1:reply-1", role: "assistant", text: "Friday at ten is booked." });
  assert.equal(plain.includes("assistant-transcript__withdrawn"), false, "An answer no check sent back has no draft line");
  const rewriting = await render(transcript, { messageId: "1:reply-1", role: "assistant", text: "", withdrawn: { text: draft, check: "unsupported" } });
  assert.equal(visibleText(rewriting).includes("Rewritten after checking"), false, "Until a rewrite has words, nothing says it was rewritten");
  const unknown = await render(transcript, { messageId: "1:reply-1", role: "assistant", text: "Booked.", withdrawn: { text: draft, check: "later" } });
  assert.ok(visibleText(unknown).includes("Withdrawn draft Rewritten after checking. Booked."), "A check this client does not know still says it was rewritten");
});
