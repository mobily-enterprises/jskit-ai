import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { compileScript, parse } from "@vue/compiler-sfc";
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";

const conversationUrl = new URL("../src/client/conversation/", import.meta.url).href;
const elementUrl = new URL("AssistantConversationElement.vue", conversationUrl).href;
const promptUrl = new URL("AssistantPromptInput.vue", conversationUrl).href;
const textUrl = new URL("../src/client/i18n.js", import.meta.url).href;

// The element, with a prompt input that shows only whether Send is enabled and every other component drawing nothing.
async function importElement() {
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      if (url === textUrl) {
        return { format: "module", shortCircuit: true, source: "export function useJskitText() { return { t: (key) => key }; }" };
      }
      if (url === promptUrl) {
        return { format: "module", shortCircuit: true, source: "import { h } from \"vue\";\n" +
          "export default { props: { submitEnabled: Boolean }, render() { return h(\"div\", { \"data-send\": String(this.submitEnabled) }); } };" };
      }
      if (!url.endsWith(".vue")) return nextLoad(url, context);
      if (url !== elementUrl) return { format: "module", shortCircuit: true, source: "export default { render: () => null };" };
      const { descriptor } = parse(readFileSync(new URL(url), "utf8"));
      return { format: "module", shortCircuit: true,
        source: compileScript(descriptor, { id: "assistant-queue-while-sending", inlineTemplate: true }).content };
    }
  });
  try {
    return (await import(elementUrl)).default;
  } finally {
    hooks.deregister();
  }
}

// Whether Send is enabled while a reply is in progress, with `queueItems` in the attachment queue.
async function sendEnabled(element, queueItems) {
  const adapter = {
    conversation: { turns: [] },
    delivery: { state: { sending: true }, reconcile() {}, turns: turns => turns, find: () => null },
    composer: { canSend: true, queueWhileSending: true, draft: "Also check the totals." },
    attachments: { enabled: true, queueItems, canSubmit: true, canAddFiles: true },
    actions: { setDraft() {} }
  };
  const html = await renderToString(createSSRApp({ render: () => h(element, { adapter }) }));
  return /data-send="(true|false)"/u.exec(html)[1] === "true";
}

test("a cancelled attachment does not keep Send disabled while a message can be queued behind the reply", async () => {
  const element = await importElement();
  assert.equal(await sendEnabled(element, []), true, "Send queues a message while a reply is in progress");
  assert.equal(await sendEnabled(element, [{ clientId: "photo", phase: "cancelled" }]), true,
    "A cancelled attachment will not be sent, so Send still queues the message");
  assert.equal(await sendEnabled(element, [{ clientId: "photo", phase: "ready" }]), false,
    "An attachment to send waits for the reply in progress");
});
