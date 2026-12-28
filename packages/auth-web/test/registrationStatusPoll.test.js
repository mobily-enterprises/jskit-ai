import assert from "node:assert/strict";
import test from "node:test";
import { createRenderer, defineComponent, ref } from "vue";
import { useRegistrationStatusPoll } from "../src/client/composables/loginView/useRegistrationStatusPoll.js";

function node(type) {
  return { type, children: [], parent: null };
}

const renderer = createRenderer({
  createElement: node,
  createText: () => node("text"),
  createComment: () => node("comment"),
  setText() {},
  setElementText() {},
  patchProp() {},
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

test("a waiting tab checks every 4 seconds only while it is shown and waiting, and stops once unmounted", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  globalThis.window = { setInterval: (...args) => setInterval(...args), clearInterval: (id) => clearInterval(id) };
  const pageDocument = { visibilityState: "hidden" };
  globalThis.document = pageDocument;
  t.after(() => {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  });

  let checks = 0;
  const waiting = ref(true);
  const app = renderer.createApp(defineComponent({
    setup() {
      useRegistrationStatusPoll(() => {
        checks += 1;
      }, waiting);
      return () => null;
    }
  }));
  app.mount(node("root"));

  t.mock.timers.tick(8000);
  assert.equal(checks, 0, "a hidden tab does not check");

  pageDocument.visibilityState = "visible";
  t.mock.timers.tick(3999);
  assert.equal(checks, 0);
  t.mock.timers.tick(1);
  assert.equal(checks, 1, "a shown waiting tab checks on the next turn");
  t.mock.timers.tick(4000);
  assert.equal(checks, 2);

  waiting.value = false;
  t.mock.timers.tick(8000);
  assert.equal(checks, 2, "a tab no longer waiting does not check");

  waiting.value = true;
  app.unmount();
  t.mock.timers.tick(8000);
  assert.equal(checks, 2, "an unmounted page does not check");
});
