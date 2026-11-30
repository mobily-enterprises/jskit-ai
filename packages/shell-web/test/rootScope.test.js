import assert from "node:assert/strict";
import test from "node:test";
import { createRenderer, defineComponent, getCurrentInstance, h, renderSlot, withCtx } from "vue";
import { rootScopeAttributes } from "../src/client/support/rootScope.js";

// A renderer that keeps, for each element, the scope ids Vue itself gives it and the attributes it is bound, so each
// case compares what rootScopeAttributes binds on an inner element with what Vue gives the component's root.
function node(tag) {
  return { tag, scopes: [], props: {}, children: [], parent: null };
}

const renderer = createRenderer({
  createElement: node,
  createText: () => node("#text"),
  createComment: () => node("#comment"),
  setText() {},
  setElementText() {},
  patchProp(element, key, _previous, next) {
    element.props[key] = next;
  },
  setScopeId(element, scopeId) {
    element.scopes.push(scopeId);
  },
  parentNode: (item) => item.parent,
  nextSibling: () => null,
  insert(item, parent) {
    item.parent = parent;
    parent.children.push(item);
  },
  remove(item) {
    item.parent?.children.splice(item.parent.children.indexOf(item), 1);
  }
});

// As ShellPageTitle is: its attributes go to its h1, inside the row that is its root.
const Title = defineComponent({
  __scopeId: "data-v-title",
  inheritAttrs: false,
  setup(_props, { attrs }) {
    const scope = rootScopeAttributes(getCurrentInstance());
    return () => h("div", { class: "row" }, [h("h1", { ...scope, ...attrs })]);
  }
});

function find(element, matches) {
  return matches(element) ? element : element.children.map((child) => find(child, matches)).find(Boolean) ?? null;
}

// The scope ids on the title's root (all Vue's) and on its h1 (Vue's, then the ones bound), sorted.
function titleScopes(component) {
  const root = node("#root");
  const app = renderer.createApp(component);
  app.mount(root);
  const row = find(root, (element) => element.props.class === "row");
  const title = find(root, (element) => element.tag === "h1");
  const bound = Object.keys(title.props).filter((name) => name.startsWith("data-v-"));
  app.unmount();
  return { root: [...row.scopes].sort(), h1: [...new Set([...title.scopes, ...bound])].sort() };
}

test("the h1 gets the scope of the template that renders the title, as the title's root does", () => {
  const Page = defineComponent({ __scopeId: "data-v-page", render: () => h("section", [h(Title)]) });

  assert.deepEqual(titleScopes(Page), {
    root: ["data-v-page", "data-v-title"],
    h1: ["data-v-page", "data-v-title"]
  });
});

test("the h1 gets the scope of each component whose root the title is, and of the template that renders the last", () => {
  const AppTitle = defineComponent({ __scopeId: "data-v-app-title", render: () => h(Title) });
  const Page = defineComponent({ __scopeId: "data-v-page", render: () => h("section", [h(AppTitle)]) });
  // The page is not the root of the one that renders it, so that one's scope reaches neither.
  const Outer = defineComponent({ __scopeId: "data-v-outer", render: () => h("main", [h(Page)]) });

  assert.deepEqual(titleScopes(Outer), {
    root: ["data-v-app-title", "data-v-page", "data-v-title"],
    h1: ["data-v-app-title", "data-v-page", "data-v-title"]
  });
});

test("the h1 gets the slot scope of the component whose slot the title renders in", () => {
  const Holder = defineComponent({
    __scopeId: "data-v-holder",
    render() {
      return h("div", { class: "holder" }, [renderSlot(this.$slots, "default")]);
    }
  });
  // As a compiled template writes a slot: its content belongs to the page.
  const Page = defineComponent({
    __scopeId: "data-v-page",
    render: () => h(Holder, null, { default: withCtx(() => [h(Title)]) })
  });

  const scopes = titleScopes(defineComponent({ render: () => h("main", [h(Page)]) }));
  assert.deepEqual(scopes.h1, scopes.root);
  assert.deepEqual(scopes.h1, ["data-v-holder-s", "data-v-page", "data-v-title"]);
});

test("a title rendered where no template has scoped styles binds no scope", () => {
  assert.deepEqual(titleScopes(defineComponent({ render: () => h("section", [h(Title)]) })), {
    root: ["data-v-title"],
    h1: ["data-v-title"]
  });
});
