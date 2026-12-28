import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { compileScript, parse } from "@vue/compiler-sfc";
import { createRenderer, defineComponent, h, nextTick, reactive } from "vue";

const clientUrl = new URL("../../src/client/", import.meta.url);
const textUrl = new URL("i18n.js", clientUrl).href;

// The real English texts, as en.json words them; a text with "|" choices picks by its count.
const ENGLISH_TEXT = `const texts = ${readFileSync(new URL("../../locales/en.json", import.meta.url), "utf8")};
export function useJskitText() {
  return { t: (key, params = {}) => {
    const choices = String(key.split(".").reduce((value, part) => value?.[part], texts)).split(" | ");
    const text = choices.length > 1 && params.count !== 1 ? choices[1] : choices[0];
    return text.replace(/\\{(\\w+)\\}/gu, (_match, name) => String(params[name]));
  } };
}`;

/**
 * Imports a component under src/client (`path` relative to it), each .vue file it uses compiled from its source and
 * its texts in English. `stubs` maps a .vue path under src/client to a module source that replaces it.
 */
async function importComponent(path, { stubs = {} } = {}) {
  const componentUrl = new URL(path, clientUrl).href;
  const stubSources = new Map(Object.entries(stubs).map(([file, source]) => [new URL(file, clientUrl).href, source]));
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      if (url === textUrl) return { format: "module", shortCircuit: true, source: ENGLISH_TEXT };
      if (stubSources.has(url)) return { format: "module", shortCircuit: true, source: stubSources.get(url) };
      if (!url.endsWith(".vue")) return nextLoad(url, context);
      const { descriptor } = parse(readFileSync(new URL(url), "utf8"));
      return { format: "module", shortCircuit: true, source: compileScript(descriptor, { id: url, inlineTemplate: true }).content };
    }
  });
  try {
    return (await import(componentUrl)).default;
  } finally {
    hooks.deregister();
  }
}

// The element that last took focus, as the browser's document.activeElement.
let focused = null;
// An element as this renderer keeps it. Its parent is not enumerable, so a failed assertion shows the element and its
// children, not the whole tree around it.
const node = (type, text = "") => Object.defineProperty({ type, text, props: {}, children: [], focus() { focused = this; } },
  "parent", { value: null, writable: true });
const renderer = createRenderer({
  createElement: node,
  createText: (text) => node("#text", text),
  createComment: () => node("#comment"),
  setText: (item, text) => { item.text = text; },
  setElementText: (item, text) => { item.children = text ? [Object.assign(node("#text", text), { parent: item })] : []; },
  patchProp: (item, key, _previous, value) => { item.props[key] = value; },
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
    item.parent = null;
  }
});

/** A Vuetify component drawn as an element named `tag`, keeping its attributes and drawing each slot it is given. */
function stub(tag) {
  return defineComponent({
    inheritAttrs: false,
    setup(_props, { attrs, slots }) {
      return () => h(tag, { ...attrs }, Object.entries(slots).map(([name, slot]) => (name === "default"
        ? h("slot", {}, slot())
        : h(`slot:${name}`, {}, slot({ props: {} })))));
    }
  });
}

function textOf(item) {
  if (item.type === "#text") return item.text;
  if (item.type === "#comment") return "";
  return item.children.map(textOf).join(" ");
}

function findAll(item, predicate, found = []) {
  if (predicate(item)) found.push(item);
  for (const child of item.children) findAll(child, predicate, found);
  return found;
}

/**
 * Mounts `component` with `props` (changed later through `props`, which is reactive) and Vuetify's `components`
 * stubbed by name. Each of `events` it emits is kept in `emitted`, as `[name, ...arguments]`, and given to `onEmit`,
 * where a test answers it as the parent would, before the component goes on.
 */
function mountComponent(component, initialProps = {}, { components = [], events = [], slots, onEmit = () => {} } = {}) {
  const props = reactive({ ...initialProps });
  const emitted = [];
  const listeners = Object.fromEntries(events.map((name) => [
    `on${name.replace(/(?:^|-)(\w)/gu, (_match, letter) => letter.toUpperCase())}`,
    (...args) => { emitted.push([name, ...args]); onEmit(name, ...args); }
  ]));
  const root = node("#root");
  const app = renderer.createApp({ render: () => h(component, { ...props, ...listeners }, slots) });
  for (const name of components) app.component(name, stub(name.replace(/[A-Z]/gu, (letter, at) => `${at ? "-" : ""}${letter.toLowerCase()}`)));
  focused = null;
  app.mount(root);
  return {
    props,
    emitted,
    root,
    text: () => textOf(root).replace(/\s+/gu, " ").trim(),
    findAll: (predicate) => findAll(root, predicate),
    /** The elements named `tag` whose text is `text`. */
    byText: (tag, text) => findAll(root, (item) => item.type === tag && textOf(item).replace(/\s+/gu, " ").trim() === text),
    /** The element that last took focus since the mount. */
    focused: () => focused,
    unmount: () => app.unmount(),
    settle: () => nextTick()
  };
}

export { importComponent, mountComponent, textOf };
