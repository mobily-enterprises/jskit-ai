import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { compileScript, parse } from "@vue/compiler-sfc";
import { camelize, createRenderer, defineComponent, h } from "vue";

// Mounting one of the package's components in Node, without a browser: the component's own script and template run
// as written, its child components and the shell modules a test names are stand-ins, and it renders into a tree of
// plain nodes a test reads (each node's type, props, text and children).

const COMPONENTS_URL = new URL("../../src/client/components/", import.meta.url);

/**
 * Imports the component `fileName` (under src/client/components) with its template compiled inline. Each other .vue
 * file it imports renders nothing, or is the source `vueStubs` gives for its file name; each module of `moduleStubs`,
 * by the specifier the component imports it with, is the source given for it. A stubbed module stays the stub for the
 * rest of the file's process, so a test imports it afterwards to reach what the stub exports. The component itself is
 * its own module (its URL marked `?mounted`), so a file can mount one component and stub it as another's child.
 * @param {string} fileName
 * @param {{ vueStubs?: Record<string, string>, moduleStubs?: Record<string, string> }} [stubs]
 */
async function importComponent(fileName, { vueStubs = {}, moduleStubs = {} } = {}) {
  const fileUrl = new URL(fileName, COMPONENTS_URL);
  const componentUrl = `${fileUrl.href}?mounted`;
  const stubbedModules = new Map(
    Object.entries(moduleStubs).map(([specifier, source]) => [import.meta.resolve(specifier), source])
  );
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      if (stubbedModules.has(url)) {
        return { format: "module", shortCircuit: true, source: stubbedModules.get(url) };
      }
      if (url === componentUrl) {
        const { descriptor } = parse(readFileSync(fileUrl, "utf8"));
        return {
          format: "module",
          shortCircuit: true,
          source: compileScript(descriptor, { id: fileName, inlineTemplate: true }).content
        };
      }
      if (!url.endsWith(".vue")) {
        return nextLoad(url, context);
      }
      const name = url.slice(url.lastIndexOf("/") + 1);
      return { format: "module", shortCircuit: true, source: vueStubs[name] ?? "export default { render: () => null };" };
    }
  });
  try {
    return (await import(componentUrl)).default;
  } finally {
    hooks.deregister();
  }
}

const node = (type, text = "") => ({ type, text, props: {}, children: [], parent: null });
const renderer = createRenderer({
  createElement: node,
  createText: (text) => node("text", text),
  createComment: () => node("comment"),
  setText: (item, text) => { item.text = text; },
  setElementText: (item, text) => { item.text = text; item.children = []; },
  // A prop as a component reads it: a kebab-case one (`:model-value`) under its camelCase name too, as Vue gives it to
  // a component's props; aria- and data- attributes keep only their own names.
  patchProp(item, key, _previous, value) {
    item.props[key] = value;
    if (key.includes("-") && !/^(aria|data)-/u.test(key)) item.props[camelize(key)] = value;
  },
  parentNode: (item) => item.parent,
  nextSibling: (item) => item.parent?.children[item.parent.children.indexOf(item) + 1] ?? null,
  insert(item, parent, anchor) {
    if (item.parent) item.parent.children.splice(item.parent.children.indexOf(item), 1);
    item.parent = parent;
    const index = anchor ? parent.children.indexOf(anchor) : -1;
    if (index < 0) parent.children.push(item); else parent.children.splice(index, 0, item);
  },
  remove(item) {
    if (item.parent) item.parent.children.splice(item.parent.children.indexOf(item), 1);
  }
});

/** A node's text with its descendants', as a person reads it, with runs of white space as one space. */
function textOf(item) {
  const raw = (item.type === "comment" ? "" : item.text || "") + item.children.map(textOf).join(" ");
  return raw.replace(/\s+/gu, " ").trim();
}

/** `item` and every node under it, in document order. */
function nodesOf(item) {
  return [item, ...item.children.flatMap((child) => nodesOf(child))];
}

/**
 * Registers a stand-in for each Vuetify component `tags` names, rendering that tag around its default slot. The
 * component's attributes and listeners fall through to the tag, so a test reads them on the node and calls them.
 * @param {import("vue").App} app
 * @param {Record<string, string>} tags
 */
function stubComponents(app, tags) {
  for (const [name, tag] of Object.entries(tags)) {
    app.component(name, defineComponent({ name, setup: (_props, { slots }) => () => h(tag, {}, slots.default?.()) }));
  }
}

/**
 * Mounts `rootComponent` into a tree of plain nodes, unmounted when the test ends. `install(app)` adds plugins,
 * provides and stand-ins first.
 * @param {import("node:test").TestContext} t
 * @param {import("vue").Component} rootComponent
 * @param {(app: import("vue").App) => void} [install]
 */
function mountNodes(t, rootComponent, install = () => {}) {
  const app = renderer.createApp(rootComponent);
  install(app);
  const root = node("root");
  app.mount(root);
  t.after(() => app.unmount());
  const all = () => nodesOf(root);
  return {
    app,
    root,
    all,
    /** Every node of type `type` whose text is `text`. */
    byText: (type, text) => all().filter((item) => item.type === type && textOf(item) === text)
  };
}

/**
 * Waits for `check()` to hold, polling every 2 ms up to 500 times, then asserts it with `message`.
 * @param {() => boolean} check
 * @param {string} message
 */
async function waitFor(check, message) {
  for (let attempt = 0; attempt < 500 && !check(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.ok(check(), message);
}

export { importComponent, mountNodes, nodesOf, stubComponents, textOf, waitFor };
