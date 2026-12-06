import assert from "node:assert/strict";
import test from "node:test";
import { createRenderer, defineComponent } from "vue";
import { useEmailChangeView } from "../src/client/composables/useEmailChangeView.js";
import { clearAuthCsrfTokenCache } from "../src/client/runtime/authHttpClient.js";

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

function createJsonResponse(payload = {}) {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name) => (String(name || "").toLowerCase() === "content-type" ? "application/json" : null)
    },
    json: async () => payload,
    text: async () => JSON.stringify(payload)
  };
}

// Opens the email change page with a link whose confirmation the server answers with `answer`, and gives what the
// page says once it is done.
async function openLink(t, answer) {
  const originalWindow = globalThis.window;
  globalThis.window = {
    location: { href: "https://example.com/auth/email-change?token=link-token", origin: "https://example.com", pathname: "/auth/email-change" },
    history: { state: null, replaceState() {} }
  };
  t.after(() => {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
    clearAuthCsrfTokenCache();
  });
  t.mock.method(globalThis, "fetch", async (url) =>
    createJsonResponse(String(url).endsWith("/confirm") ? answer : { ok: true, authenticated: false, csrfToken: "csrf" }));

  let view = null;
  const app = renderer.createApp(
    defineComponent({
      setup() {
        view = useEmailChangeView();
        return () => null;
      }
    })
  );
  app.mount(node("root"));
  t.after(() => app.unmount());
  for (let turn = 0; turn < 50 && view.status.value === "checking"; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return { status: view.status.value, message: view.message.value };
}

test("an email change link's page says the account's email is now the new one", async (t) => {
  assert.deepEqual(await openLink(t, { ok: true, email: "new@example.com" }),
    { status: "done", message: "Your email is now new@example.com." });
});

test("an address confirmation link's page says the address is confirmed", async (t) => {
  assert.deepEqual(await openLink(t, { ok: true, email: "ada@example.com", confirmed: true }),
    { status: "done", message: "Your email address ada@example.com is confirmed." });
});
