import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { compileScript, parse } from "@vue/compiler-sfc";
import { createSSRApp, defineComponent, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { createMemoryHistory, createRouter } from "vue-router";

// The workspace menu's Members and Workspace settings items as an app renders them, with shell-web's real route context
// and paths over a placement context that holds the person's permissions. Vuetify's v-list-item is a stand-in that
// shows the title, link and icon it is given, so the test sees whether each item is shown and where it goes.
const COMPONENTS_URL = new URL("../src/client/components/", import.meta.url).href;
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith(COMPONENTS_URL) || !url.endsWith(".vue")) {
      return nextLoad(url, context);
    }
    const { descriptor } = parse(readFileSync(new URL(url), "utf8"));
    return { format: "module", shortCircuit: true, source: compileScript(descriptor, { id: url, inlineTemplate: true }).content };
  }
});
const { default: WorkspaceMembersMenuItem } = await import("../src/client/components/WorkspaceMembersMenuItem.vue");
const { default: WorkspaceSettingsMenuItem } = await import("../src/client/components/WorkspaceSettingsMenuItem.vue");
hooks.deregister();

const ListItem = defineComponent({
  props: {
    title: { type: String, default: undefined },
    to: { type: String, default: undefined },
    prependIcon: { type: String, default: undefined }
  },
  setup: (props) => () => h("menu-item", { title: props.title, to: props.to, icon: props.prependIcon })
});

const SURFACE_CONFIG = Object.freeze({
  defaultSurfaceId: "app",
  enabledSurfaceIds: ["app"],
  surfacesById: {
    app: { id: "app", enabled: true, routeBase: "/w/:workspaceSlug", pagesRoot: "w/[workspaceSlug]", requiresWorkspace: true }
  }
});

async function renderMenuItem(component, permissions) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/w/:workspaceSlug/:rest(.*)*", component: { render: () => h("div") } }]
  });
  await router.push("/w/acme");
  const app = createSSRApp({ render: () => h(component) });
  app.use(router);
  app.component("VListItem", ListItem);
  app.provide("jskit.shell-web.runtime.web-placement.client", {
    getPlacements: () => [],
    getContext: () => ({ surfaceConfig: SURFACE_CONFIG, permissions }),
    subscribe: () => () => {}
  });
  return renderToString(app);
}

const MENU_ITEMS = Object.freeze([
  {
    name: "Members",
    component: WorkspaceMembersMenuItem,
    shown: '<menu-item title="Members" to="/w/acme/members" icon="$group"></menu-item>',
    permissions: ["workspace.members.view", "workspace.members.manage"],
    others: ["workspace.settings.view", "workspace.members.invite"]
  },
  {
    name: "Workspace settings",
    component: WorkspaceSettingsMenuItem,
    shown: '<menu-item title="Workspace settings" to="/w/acme/workspace/settings" icon="$settings"></menu-item>',
    permissions: ["workspace.settings.view", "workspace.settings.update"],
    others: ["workspace.members.view", "workspace.members.manage"]
  }
]);

for (const { name, component, shown, permissions, others } of MENU_ITEMS) {
  test(`the ${name} menu item links to its page for a person with ${permissions.join(" or ")}`, async () => {
    for (const permission of permissions) {
      assert.equal(await renderMenuItem(component, [permission]), shown, permission);
    }
  });

  test(`the ${name} menu item is not shown without ${permissions.join(" or ")}`, async () => {
    assert.equal(await renderMenuItem(component, others), "<!--v-if-->");
    assert.equal(await renderMenuItem(component, []), "<!--v-if-->");
  });
}
