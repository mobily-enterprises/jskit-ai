import assert from "node:assert/strict";
import test from "node:test";
import { createSSRApp, defineComponent, h, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { importComponent } from "../../../tooling/test-support/vueComponent.mjs";

// The account settings page as the app renders it, without a browser: the bar's Done shows only where Up can't take the
// person back (a page without a parent, or a returnTo on another of the app's origins), and settings that fail to load
// say so with a Retry. The shell's navigation, the settings runtime and the page's parts are stand-ins; a page action
// shows the label and target it is given, as attributes.
const VIEW = new URL("../src/client/components/AccountSettingsClientElement.vue", import.meta.url);
const STATE = "globalThis.__accountSettingsElementTest";
const part = (name) => `export default { name: '${name}', render() { return null; } };`;
const STUBS = Object.freeze({
  "vue-router":
    `export const useRoute = () => ({ params: {}, query: {} }); export const onBeforeRouteLeave = () => {}; export const onBeforeRouteUpdate = () => {};`,
  "@jskit-ai/shell-web/client/components/ShellListDetail": part("ShellListDetail"),
  "@jskit-ai/shell-web/client/components/ShellPageAction": `export default ${STATE}.PageAction;`,
  "@jskit-ai/shell-web/client/components/ShellPageActions": `export default ${STATE}.PageActions;`,
  "@jskit-ai/shell-web/client/composables/useShellPageTitle": "export const useShellPageTitle = () => {};",
  "@jskit-ai/shell-web/client/composables/useShellWindowSizeClass":
    `export const useShellWindowSizeClass = () => ${STATE}.windowSize;`,
  "@jskit-ai/shell-web/client/navigation/usePaths": "export const usePaths = () => ({ page: (path) => path });",
  "@jskit-ai/shell-web/client/navigation/useShellNavigation":
    `export const useShellNavigation = () => ${STATE}.navigation; export const useShellNavigationRuntime = () => ${STATE}.navigationRuntime;`,
  "../composables/useAccountSettingsRuntime.js": `export const useAccountSettingsRuntime = () => ${STATE}.runtime;`,
  "./AccountSettingsForm.vue": part("AccountSettingsForm"),
  "./AccountSettingsHeader.vue": part("AccountSettingsHeader"),
  "./AccountSettingsList.vue": part("AccountSettingsList"),
  "./AccountSettingsListItem.vue": part("AccountSettingsListItem"),
  "../account-settings/sections.js": `export const useAccountSettingsSections = () => ${STATE}.sections;`
});

const importView = () => importComponent(VIEW, STUBS);

/** A Vuetify component as an element of `tag` carrying the props it was given, its slot inside. */
const stand = (tag, props = []) => defineComponent({
  inheritAttrs: false,
  props: Object.fromEntries(props.map((name) => [name, null])),
  setup: (given, { slots }) => () => h(tag, Object.fromEntries(props
    .filter((name) => given[name] !== undefined && given[name] !== false)
    .map((name) => [`data-${name}`, String(given[name])])), slots.default?.())
});

globalThis.__accountSettingsElementTest = {
  PageAction: stand("a", ["label", "to", "href"]),
  PageActions: stand("nav"),
  navigation: null,
  navigationRuntime: { trail: ref([]), setPageClose: () => () => {} },
  // A phone's one pane, with no sections placed.
  windowSize: { isExpanded: ref(false), isLarge: ref(false) },
  sections: ref([]),
  runtime: null
};

const VUETIFY = {
  VSkeletonLoader: stand("div"),
  VBtn: stand("button", ["loading"]),
  VProgressLinear: stand("div"),
  VDialog: stand("div"),
  VCard: stand("div"),
  VCardTitle: stand("div"),
  VCardText: stand("div"),
  VCardActions: stand("div"),
  VSpacer: stand("span")
};

function runtime({ sameOrigin = true, href = "/home", loading = true, loadError = "" } = {}) {
  return {
    backNavigationTarget: ref({ sameOrigin, href }),
    loadingSettings: ref(loading),
    settingsLoadError: ref(loadError),
    refreshingSettings: ref(false),
    refreshSettings() {},
    hasUnsavedEdits: ref(false),
    discardEdits() {}
  };
}

async function render({ canGoUp, ...settings }) {
  globalThis.__accountSettingsElementTest.navigation = { canGoUp: ref(canGoUp), finish() {} };
  globalThis.__accountSettingsElementTest.runtime = runtime(settings);
  const AccountSettingsClientElement = await importView();
  const root = createSSRApp({ render: () => h(AccountSettingsClientElement) });
  for (const [name, component] of Object.entries(VUETIFY)) root.component(name, component);
  return renderToString(root);
}

test("a page without a parent shows Done, leading to returnTo in the app", async () => {
  const html = await render({ canGoUp: false, sameOrigin: true, href: "/home?tab=2" });
  assert.match(html, /<nav><a data-label="Done" data-to="\/home\?tab=2"><\/a><\/nav>/u);
});

test("a page Up can leave shows no Done, the bar's Up being the way back", async () => {
  const html = await render({ canGoUp: true, sameOrigin: true });
  assert.doesNotMatch(html, /data-label="Done"/u);
});

test("a returnTo on another of the app's origins shows Done as a link there, even where Up could go back", async () => {
  const html = await render({ canGoUp: true, sameOrigin: false, href: "https://admin.example.test/home" });
  assert.match(html, /<nav><a data-label="Done" data-href="https:\/\/admin\.example\.test\/home"><\/a><\/nav>/u);
});

test("settings that fail to load say so, in the server's words, with a Retry", async () => {
  const html = await render({ canGoUp: true, loading: false, loadError: "Settings refused." });
  assert.match(html, /<h2[^>]*>Unable to load account settings<\/h2>/u);
  assert.match(html, /<p[^>]*>Settings refused\.<\/p>/u);
  assert.match(html, /<button>\s*Retry\s*<\/button>/u);
});
