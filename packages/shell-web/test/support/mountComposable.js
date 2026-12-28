import { createRenderer, defineComponent, h } from "vue";

function node(type, text = "") {
  return { type, text, props: {}, children: [], parent: null };
}

// A tree of plain nodes: each node keeps the props it is given and its text, and a node inserted before an anchor
// goes before it, so a test reads what a component draws.
const renderer = createRenderer({
  createElement: node,
  createText: (text) => node("text", text),
  createComment: () => node("comment"),
  setText: (item, text) => { item.text = text; },
  setElementText: (item, text) => { item.text = text; },
  patchProp: (item, key, _previous, value) => { item.props[key] = value; },
  parentNode: (item) => item.parent,
  nextSibling: (item) => item.parent?.children[item.parent.children.indexOf(item) + 1] || null,
  insert(item, parent, anchor = null) {
    item.parent?.children.splice(item.parent.children.indexOf(item), 1);
    item.parent = parent;
    const at = anchor ? parent.children.indexOf(anchor) : -1;
    parent.children.splice(at < 0 ? parent.children.length : at, 0, item);
  },
  remove(item) {
    item.parent?.children.splice(item.parent.children.indexOf(item), 1);
    item.parent = null;
  }
});

// Runs a composable inside a mounted component, with what the application provides.
function mountComposable(useComposable, { provide = [], plugins = [] } = {}) {
  let result = null;
  const app = renderer.createApp(defineComponent({
    setup() {
      result = useComposable();
      return () => null;
    }
  }));
  for (const plugin of plugins) {
    app.use(plugin);
  }
  for (const [key, value] of provide) {
    app.provide(key, value);
  }
  app.mount(node("root"));
  return { app, result };
}

// Mounts `render` with each component `stubs` names (Vuetify's, say) as a stub that draws a node of its name with the
// attributes it is given, its activator slot (given `activatorProps[name]` as its props, as Vuetify's tooltip and menu
// give theirs) and then its default slot. Lists every node drawn, in document order.
function mountWithStubs(render, { stubs = [], activatorProps = {}, provide = [], plugins = [] } = {}) {
  const app = renderer.createApp({ render });
  for (const name of stubs) {
    app.component(name, defineComponent({
      inheritAttrs: false,
      setup: (_props, { attrs, slots }) => () =>
        h(name, attrs, [slots.activator?.({ props: activatorProps[name] || {} }), slots.default?.()])
    }));
  }
  for (const plugin of plugins) {
    app.use(plugin);
  }
  for (const [key, value] of provide) {
    app.provide(key, value);
  }
  const root = node("root");
  app.mount(root);
  const all = (item = root) => [item, ...item.children.flatMap((child) => all(child))];
  return { app, root, all, ofType: (type) => all().filter((item) => item.type === type) };
}

// A window whose listeners a test can dispatch to, and a document with what the shell's composables read.
function installPage(t, { window: windowMembers = {}, document: documentMembers = {} } = {}) {
  const listeners = new Map();
  const classes = new Set();
  globalThis.window = {
    location: { href: "https://app.test/", origin: "https://app.test" },
    addEventListener(type, handler) {
      listeners.set(type, handler);
    },
    removeEventListener(type, handler) {
      if (listeners.get(type) === handler) {
        listeners.delete(type);
      }
    },
    ...windowMembers
  };
  globalThis.document = {
    documentElement: {
      classList: {
        toggle(name, enabled) {
          if (enabled) {
            classes.add(name);
          } else {
            classes.delete(name);
          }
        },
        remove(name) {
          classes.delete(name);
        }
      }
    },
    ...documentMembers
  };
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
  });
  return {
    classes,
    listeners,
    dispatch(type, event) {
      listeners.get(type)({ preventDefault() {}, target: { closest: () => null, setPointerCapture() {} }, ...event });
    }
  };
}

export { installPage, mountComposable, mountWithStubs };
