import assert from "node:assert/strict";
import test from "node:test";
import { createSSRApp, defineComponent, h, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { importComponent } from "../../../tooling/test-support/vueComponent.mjs";

// AuthProfileMenuLinkItem as an app renders it, shell-web's ShellMenuLinkItem a stand-in that shows the props it is
// given as attributes (disabled as data-disabled, which server rendering writes as given, never as a boolean
// attribute), so what reaches the shared menu link is what is rendered.
globalThis.__menuItemTest = {
  context: ref(null),
  ShellMenuLinkItem: defineComponent({
    props: {
      label: { type: String, default: undefined },
      to: { type: String, default: undefined },
      icon: { type: String, default: undefined },
      disabled: Boolean
    },
    setup: (props) => () => h("menu-link", { label: props.label, to: props.to, icon: props.icon, "data-disabled": String(props.disabled) })
  })
};

const AuthProfileMenuLinkItem = await importComponent(new URL("../src/client/views/AuthProfileMenuLinkItem.vue", import.meta.url), {
  "@jskit-ai/shell-web/client/components/ShellMenuLinkItem": "export default globalThis.__menuItemTest.ShellMenuLinkItem;",
  "@jskit-ai/shell-web/client/placement": "export const useWebPlacementContext = () => ({ context: globalThis.__menuItemTest.context });",
  "vue-router": "export const useRoute = () => ({ fullPath: '/w/acme/jobs?tab=open', path: '/w/acme/jobs' });",
  "../i18n.js": "export const useJskitText = () => ({ text: (label) => typeof label === 'string' ? label : label.fallback });"
});

const render = (props) => renderToString(createSSRApp({ render: () => h(AuthProfileMenuLinkItem, props) }));

test("the profile menu's link renders through shell-web's menu link, disabled when it is", async () => {
  const props = { label: { key: "jskit.auth.profile.settings", fallback: "Settings" }, to: "/account", icon: "$settings" };
  assert.equal(
    await render({ ...props, disabled: true }),
    '<menu-link label="Settings" to="/account?returnTo=%2Fw%2Facme%2Fjobs%3Ftab%3Dopen" icon="$settings" data-disabled="true"></menu-link>'
  );
  assert.match(await render(props), /data-disabled="false"/u, "enabled unless the menu says otherwise");
});
