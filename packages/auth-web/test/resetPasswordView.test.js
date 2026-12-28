import assert from "node:assert/strict";
import test from "node:test";
import { createRenderer, defineComponent } from "vue";
import { useResetPasswordView } from "../src/client/composables/useResetPasswordView.js";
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

function createJsonResponse(payload = {}, status = 200) {
  return {
    ok: status < 400,
    status,
    headers: {
      get: (name) => (String(name || "").toLowerCase() === "content-type" ? "application/json" : null)
    },
    json: async () => payload,
    text: async () => JSON.stringify(payload)
  };
}

const settle = async (done) => {
  for (let turn = 0; turn < 50 && !done(); turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

// Opens the reset page at `/auth/reset-password${suffix}` with the server answering each `METHOD path` from `answers`
// ([payload, status]), and gives the view and the requests it sent, once its recovery link is exchanged.
async function openResetPage(t, suffix, answers = {}) {
  const originalWindow = globalThis.window;
  const href = `https://example.com/auth/reset-password${suffix}`;
  globalThis.window = {
    location: { href, origin: "https://example.com", pathname: "/auth/reset-password" },
    history: { state: null, replaceState() {} }
  };
  t.after(() => {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
    clearAuthCsrfTokenCache();
  });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const key = `${String(init.method || "GET").toUpperCase()} ${url}`;
    if (key === "GET /api/session") return createJsonResponse({ authenticated: false, csrfToken: "csrf" });
    requests.push({ key, body: init.body ? JSON.parse(init.body) : null });
    const [payload, status] = answers[key] || [{ ok: true }, 200];
    return createJsonResponse(payload, status);
  });

  let view = null;
  const app = renderer.createApp(
    defineComponent({
      setup() {
        view = useResetPasswordView();
        return () => null;
      }
    })
  );
  app.mount(node("root"));
  t.after(() => app.unmount());
  await settle(() => view.status.value !== "checking");
  return { view, requests };
}

test("the new password must match its confirmation, and a refused submit sends nothing", async (t) => {
  const { view, requests } = await openResetPage(t, "?token=recovery-code");
  assert.deepEqual(requests, [{ key: "POST /api/password/recovery", body: { code: "recovery-code", type: "recovery" } }]);
  assert.equal(view.status.value, "ready");

  // Pressed with nothing typed, each field says what is missing.
  await view.submitReset();
  assert.deepEqual(view.passwordError.value, ["Use at least 8 characters."]);
  assert.deepEqual(view.confirmPasswordError.value, []);

  view.password.value = "Correct-horse-1";
  view.confirmPassword.value = "Different-horse-1";
  assert.deepEqual(view.passwordError.value, []);
  assert.deepEqual(view.confirmPasswordError.value, ["Passwords must match."]);
  assert.equal(view.canSubmit.value, false);
  await view.submitReset();
  assert.equal(requests.length, 1, "a refused reset sends nothing");
  assert.equal(view.status.value, "ready");

  view.confirmPassword.value = "Correct-horse-1";
  assert.deepEqual(view.confirmPasswordError.value, []);
  await view.submitReset();
  assert.deepEqual(requests.at(-1), { key: "POST /api/password/reset", body: { password: "Correct-horse-1" } });
  assert.equal(view.status.value, "done");
  assert.equal(view.password.value, "");
  assert.equal(view.confirmPassword.value, "");
});

test("a page without a recovery link is ready at once and exchanges nothing", async (t) => {
  const { view, requests } = await openResetPage(t, "");
  assert.equal(view.status.value, "ready");
  assert.deepEqual(requests, []);
});

test("a recovery link the server refuses shows its reason", async (t) => {
  const { view } = await openResetPage(t, "?token=stale", {
    "POST /api/password/recovery": [{ error: "Recovery link expired." }, 400]
  });
  assert.equal(view.status.value, "error");
  assert.equal(view.errorMessage.value, "Recovery link expired.");
});

test("an update the server refuses keeps the page ready, shows the reason and lets the person try again", async (t) => {
  const { view, requests } = await openResetPage(t, "?token=recovery-code", {
    "POST /api/password/reset": [{ error: "That password was used before." }, 400]
  });
  view.password.value = "Correct-horse-1";
  view.confirmPassword.value = "Correct-horse-1";
  await view.submitReset();
  assert.equal(requests.length, 2);
  assert.equal(view.status.value, "ready");
  assert.equal(view.errorMessage.value, "That password was used before.");
  assert.equal(view.loading.value, false);
  assert.equal(view.canSubmit.value, true);
});
