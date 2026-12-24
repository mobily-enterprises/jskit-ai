import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createRenderer, defineComponent, h } from "vue";
import { importSfcs } from "./support/importSfc.js";

const TEST_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = path.resolve(TEST_DIRECTORY, "..");

const componentUrl = new URL("../src/client/components/ShellOutletMenuWidget.vue", import.meta.url).href;
// The nested outlet is a stub that draws what it is given, so the test sees the target the widget passes it.
const outletStubUrl = `data:text/javascript,${encodeURIComponent(
  "import { h } from \"vue\";" +
  "export default { name: \"ShellOutlet\", props: { target: String }, setup: (props) => () => h(\"ShellOutlet\", { target: props.target }) };"
)}`;
const [ShellOutletMenuWidget] = await importSfcs([componentUrl], (specifier) =>
  specifier === "./ShellOutlet.vue" ? outletStubUrl : null);

// Mounts the widget with Vuetify's components as stubs that keep their props, and lists every node it draws.
function mountWidget(props) {
  const node = (type) => ({ type, props: {}, children: [], parent: null });
  const renderer = createRenderer({
    createElement: node, createText: () => node("text"), createComment: () => node("comment"),
    setText() {}, setElementText() {},
    patchProp: (item, key, _previous, value) => { item.props[key] = value; },
    parentNode: (item) => item.parent,
    nextSibling: () => null,
    insert(item, parent) { item.parent = parent; parent.children.push(item); },
    remove(item) { item.parent?.children.splice(item.parent.children.indexOf(item), 1); }
  });
  const app = renderer.createApp(ShellOutletMenuWidget, props);
  for (const name of ["VMenu", "VBtn", "VIcon", "VList"]) {
    app.component(name, defineComponent({
      inheritAttrs: false,
      setup: (_props, { attrs, slots }) => () =>
        h(name, attrs, [slots.activator?.({ props: {} }), slots.default?.()])
    }));
  }
  const root = node("root");
  app.mount(root);
  const all = (item = root) => [item, ...item.children.flatMap((child) => all(child))];
  return { app, all };
}

test("shell-web outlet menu widget draws its placements from the outlet it is given, behind a $settings button", () => {
  const { app, all } = mountWidget({ target: "page.tools-menu" });
  assert.equal(all().find((item) => item.type === "ShellOutlet")?.props.target, "page.tools-menu");
  assert.equal(all().find((item) => item.type === "VIcon")?.props.icon, "$settings");
  app.unmount();

  const custom = mountWidget({ target: "page.tools-menu", icon: "$tune" });
  assert.equal(custom.all().find((item) => item.type === "VIcon")?.props.icon, "$tune");
  custom.app.unmount();
});

test("shell-web exports the outlet menu widget from both client index and package exports", async () => {
  const clientIndexSource = await readFile(path.join(PACKAGE_DIR, "src", "client", "index.js"), "utf8");
  assert.match(clientIndexSource, /export \{ default as ShellOutletMenuWidget \} from "\.\/components\/ShellOutletMenuWidget\.vue";/);

  const packageJson = JSON.parse(await readFile(path.join(PACKAGE_DIR, "package.json"), "utf8"));
  assert.equal(
    packageJson?.exports?.["./client/components/ShellOutletMenuWidget"],
    "./src/client/components/ShellOutletMenuWidget.vue"
  );
});
