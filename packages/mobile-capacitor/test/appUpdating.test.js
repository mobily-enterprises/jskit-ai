import assert from "node:assert/strict";
import test from "node:test";
import { createSSRApp, defineComponent, h, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { importComponent } from "../../../tooling/test-support/vueComponent.mjs";

// The "Updating…" screen as the app renders it over the live update runtime's state, without a browser: the progress
// bar while the bundle downloads, and when the phone can't fetch it, what went wrong and Try again. Vuetify's components
// are stand-ins that show what the screen gives them.
const VIEW = new URL("../src/client/components/AppUpdating.vue", import.meta.url);
const STUBS = Object.freeze({
  "vuetify/components": "export const { VAlert, VBtn, VDialog, VIcon, VProgressLinear } = globalThis.__appUpdatingTest;",
  "@jskit-ai/shell-web/client/directives/vPending": "export const vPending = { getSSRProps: () => ({}) };"
});

const importView = () => importComponent(VIEW, STUBS);

const stand = (tag) => defineComponent({ inheritAttrs: false, setup: (_props, { slots }) => () => h(tag, slots.default?.()) });
globalThis.__appUpdatingTest = {
  // A banner shows its type and text, as Vuetify's draws its icon and text.
  VAlert: defineComponent({
    props: { type: { type: String, default: "" }, text: { type: String, default: "" } },
    setup: (props) => () => h("div", { role: "alert", "data-type": props.type }, props.text)
  }),
  VIcon: defineComponent({ props: { icon: { type: String, default: "" } }, setup: (props) => () => h("i", { "data-icon": props.icon }) }),
  VBtn: stand("button"),
  VDialog: stand("section"),
  VProgressLinear: defineComponent({ setup: () => () => h("progress") })
};

async function render(updateFailed) {
  const AppUpdating = await importView();
  const mobile = { liveUpdates: { updating: ref(true), updateFailed: ref(updateFailed), forceUpdate: async () => {} } };
  return renderToString(createSSRApp({ render: () => h(AppUpdating, { mobile }) }));
}

test("while the bundle downloads the screen shows its icon tile and progress, and no error", async () => {
  const html = await render(false);
  assert.match(html, /<i data-icon="\$download"/u);
  assert.match(html, /<progress/u);
  assert.doesNotMatch(html, /role="alert"/u);
});

test("when the phone can't fetch the bundle the screen says so and offers Try again in place of the progress", async () => {
  const html = await render(true);
  assert.match(html, /role="alert" data-type="error"[^>]*>The latest screens didn&#39;t download\. Check the connection, then try again\.</u);
  assert.match(html, /<button[^>]*>\s*Try again\s*<\/button>/u);
  assert.doesNotMatch(html, /<progress/u);
});
