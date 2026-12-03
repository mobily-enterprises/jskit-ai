import assert from "node:assert/strict";
import test from "node:test";
import { createSSRApp, defineComponent, h, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { importComponent } from "../../../tooling/test-support/vueComponent.mjs";

// The notifications section as the app renders it over usePushSettings' state, without a browser: a refusal about a
// quiet hours end beside that field, Save reading "Saving…" while it runs, and Remove and the device switch staying
// focusable while they run. Vuetify's components and the shell's page actions are stand-ins that show the props the
// section gives them, as attributes.
const VIEW = new URL("../src/client/components/PushSettingsSection.vue", import.meta.url);
const STUBS = Object.freeze({
  "@jskit-ai/http-web/client": "export const getHttpWebClient = () => ({});",
  "@jskit-ai/shell-web/client/components/ShellPageAction": "export default globalThis.__pushSettingsTest.ShellPageAction;",
  "@jskit-ai/shell-web/client/components/ShellPageActions": "export default globalThis.__pushSettingsTest.ShellPageActions;",
  "@jskit-ai/shell-web/client/directives/vPending": "export const vPending = { getSSRProps: ({ value }) => ({ 'data-pending': String(value) }) };",
  "../PushClientProvider.js": "export const usePushClient = () => ({ available: true, kinds: [] });",
  "../composables/usePushSettings.js": "export const usePushSettings = () => globalThis.__pushSettingsTest.state;"
});

const importView = () => importComponent(VIEW, STUBS);

/** A Vuetify component as an element of `tag` carrying the props it was given, its slot inside. */
const stand = (tag, props = []) => defineComponent({
  inheritAttrs: false,
  props: Object.fromEntries(props.map((name) => [name, null])),
  setup: (given, { slots, attrs }) => () => h(tag, {
    ...Object.fromEntries(props.filter((name) => given[name] !== undefined && given[name] !== false).map((name) => [`data-${name}`, String(given[name])])),
    ...(attrs["data-pending"] ? { "data-pending": attrs["data-pending"] } : {})
  }, slots.default?.())
});

globalThis.__pushSettingsTest = {
  state: null,
  ShellPageActions: defineComponent({ setup: (_props, { slots }) => () => h("nav", slots.default?.()) }),
  ShellPageAction: defineComponent({
    props: { label: { type: String, default: "" }, pending: Boolean, loading: Boolean },
    setup: (props) => () => h("button", { "data-action": props.label, "data-pending": String(props.pending), "data-loading": String(props.loading) })
  })
};

async function render(state) {
  globalThis.__pushSettingsTest.state = state;
  const PushSettingsSection = await importView();
  const root = createSSRApp({ render: () => h(PushSettingsSection) });
  for (const [name, component] of Object.entries(VUETIFY)) root.component(name, component);
  return renderToString(root);
}

const VUETIFY = {
  VBtn: stand("button", ["ariaLabel"]),
  VAlert: stand("div"),
  VForm: stand("form"),
  VList: stand("ul"),
  VListItem: defineComponent({ props: { title: { type: String, default: "" } }, setup: (props, { slots }) => () => h("li", { "data-title": props.title }, slots.append?.()) }),
  VSwitch: stand("label", ["label"]),
  VTextField: stand("input", ["label", "errorMessages"])
};

function settings({ saving = false, fieldErrors = {}, removing = [], deviceBusy = false } = {}) {
  return {
    status: ref("ready"),
    loadError: ref(""),
    actionError: ref(""),
    fieldErrors: ref(fieldErrors),
    saving: ref(saving),
    deviceBusy: ref(deviceBusy),
    deviceOn: ref(false),
    devices: ref([{ id: "7", kind: "apns", label: "Ada's iPhone" }]),
    removing: ref(new Set(removing)),
    deviceLabel: (device) => device.label,
    form: { kindsOff: [], showText: true, quietFrom: "22:00", quietTo: "" },
    hasUnsavedEdits: ref(true),
    load() {},
    toggleDevice() {},
    setKind() {},
    save() {},
    removeDevice() {}
  };
}

test("a refusal about a quiet hours end shows beside that field", async () => {
  const html = await render(settings({ fieldErrors: { quietTo: "Choose when quiet hours end." } }));
  assert.match(html, /<input[^>]*data-errormessages="Choose when quiet hours end\."[^>]*data-label="To"|<input[^>]*data-label="To"[^>]*data-errormessages="Choose when quiet hours end\."/u);
});

test("while it saves, Save reads Saving… and stays a pending action rather than a spinner", async () => {
  const html = await render(settings({ saving: true }));
  assert.match(html, /data-action="Saving…" data-pending="true" data-loading="false"/u);
});

test("Remove and the device switch stay focusable while they run", async () => {
  const html = await render(settings({ removing: ["7"], deviceBusy: true }));
  assert.match(html, /<button data-arialabel="Remove Ada&#39;s iPhone" data-pending="true">/u);
  assert.match(html, /<label[^>]*data-pending="true"/u);
});
