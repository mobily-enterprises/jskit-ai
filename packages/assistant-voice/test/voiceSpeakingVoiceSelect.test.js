import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { compileScript, parse } from "@vue/compiler-sfc";
import { camelize, createSSRApp, defineComponent, h, ref } from "vue";
import { renderToString } from "vue/server-renderer";

const clientUrl = new URL("../src/client/", import.meta.url).href;
const COMPILED = new Set(["VoiceConversationSettings.vue", "VoiceSpeakingVoiceSelect.vue"].map(name => `${clientUrl}${name}`));

/** The client's modules, with the settings menu and the speaking-voice select compiled and every other component empty. */
async function importClient() {
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      if (!url.endsWith(".vue")) return nextLoad(url, context);
      if (!COMPILED.has(url)) return { format: "module", shortCircuit: true, source: "export default { render: () => null };" };
      const { descriptor } = parse(readFileSync(new URL(url), "utf8"));
      return { format: "module", shortCircuit: true, source: compileScript(descriptor, { id: url, inlineTemplate: true }).content };
    }
  });
  try {
    const [settings, select, index] = await Promise.all([
      import(`${clientUrl}VoiceConversationSettings.vue`),
      import(`${clientUrl}VoiceSpeakingVoiceSelect.vue`),
      import(`${clientUrl}index.js`)
    ]);
    return { VoiceConversationSettings: settings.default, VoiceSpeakingVoiceSelect: select.default, index };
  } finally {
    hooks.deregister();
  }
}

const slotted = tag => defineComponent({ setup: (_props, { slots }) => () => h(tag, slots.default?.()) });

function voiceSession(selected = "female") {
  return {
    selectedVoice: ref(selected),
    availableVoices: ref([{ id: "male", label: "Male voice" }, { id: "female", label: "Female voice" }]),
    async connect() {}
  };
}

/** Renders the settings menu, its activator and content both shown; `selects` collects each select's attributes, camel-cased. */
async function renderSettings(component, props) {
  const selects = [];
  const app = createSSRApp({ render: () => h(component, props) });
  app.component("VMenu", defineComponent({ setup: (_props, { slots }) => () => h("div", [
    slots.activator?.({ props: {} }), slots.default?.()
  ]) }));
  app.component("VBtn", slotted("button"));
  app.component("VIcon", slotted("i"));
  app.component("VCard", slotted("section"));
  app.component("VCardText", slotted("div"));
  app.component("VSelect", defineComponent({ inheritAttrs: false, setup: (_props, { attrs }) => {
    selects.push(Object.fromEntries(Object.entries(attrs).map(([name, value]) => [camelize(name), value])));
    return () => h("label", { class: "select" }, attrs.label);
  } }));
  return { html: await renderToString(app), selects };
}

test("the settings menu shows the speaking-voice select, which chooses the session's voice", async () => {
  const { VoiceConversationSettings } = await importClient();
  const voice = voiceSession();
  const { html, selects } = await renderSettings(VoiceConversationSettings, { voice });
  assert.match(html, /<label class="select">Speaking voice<\/label>/u);
  assert.equal(selects.length, 1);
  const [select] = selects;
  assert.equal(select.modelValue, "female");
  assert.deepEqual(select.items, voice.availableVoices.value);
  assert.equal(select.disabled, false);
  assert.equal(select.hint, "Applies to the next spoken reply");
  select["onUpdate:modelValue"]("male");
  assert.equal(voice.selectedVoice.value, "male");
});

test("the speaking-voice select stays disabled with one voice, and the menu has none without a voice session", async () => {
  const { VoiceConversationSettings } = await importClient();
  const voice = voiceSession();
  voice.availableVoices.value = [{ id: "female", label: "Female voice" }];
  assert.equal((await renderSettings(VoiceConversationSettings, { voice })).selects[0].disabled, true);
  const { html, selects } = await renderSettings(VoiceConversationSettings, { voice: null });
  assert.deepEqual(selects, []);
  assert.doesNotMatch(html, /Speaking voice/u);
});

test("the package exports the speaking-voice select for hosts that replace the menu's content", async () => {
  const { VoiceSpeakingVoiceSelect, index } = await importClient();
  assert.equal(index.VoiceSpeakingVoiceSelect, VoiceSpeakingVoiceSelect);
});
