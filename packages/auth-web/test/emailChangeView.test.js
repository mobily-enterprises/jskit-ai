import assert from "node:assert/strict";
import test from "node:test";
import { createRenderer, defineComponent } from "vue";
import { useEmailChangeView } from "../src/client/composables/useEmailChangeView.js";
import { clearAuthCsrfTokenCache } from "../src/client/runtime/authHttpClient.js";
import { SHELL_WEB_PLACEMENT_RUNTIME_KEY } from "@jskit-ai/shell-web/client/placement";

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

// Opens the email change page with a link whose confirmation the server answers with `answer`, and gives what the
// page says once it is done, and where its Continue goes. `placementContext` is the app's placement, when it has one;
// `options` are the view's own.
async function openLink(t, answer, { placementContext = null, options, href = "https://example.com/auth/email-change?token=link-token", answerStatus = 200, asked = [] } = {}) {
  const originalWindow = globalThis.window;
  globalThis.window = {
    location: { href, origin: "https://example.com", pathname: "/auth/email-change" },
    history: { state: null, replaceState() {} }
  };
  t.after(() => {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
    clearAuthCsrfTokenCache();
  });
  t.mock.method(globalThis, "fetch", async (url) => {
    asked.push(String(url));
    return String(url).endsWith("/confirm")
      ? createJsonResponse(answer, answerStatus)
      : createJsonResponse({ ok: true, authenticated: false, csrfToken: "csrf" });
  });

  let view = null;
  const app = renderer.createApp(
    defineComponent({
      setup() {
        view = useEmailChangeView(options);
        return () => null;
      }
    })
  );
  if (placementContext) {
    app.provide(SHELL_WEB_PLACEMENT_RUNTIME_KEY, {
      getContext: () => placementContext,
      setContext: () => placementContext,
      getPlacements: () => [],
      getRevision: () => 0,
      subscribe: () => () => {}
    });
  }
  app.mount(node("root"));
  t.after(() => app.unmount());
  for (let turn = 0; turn < 50 && view.status.value === "checking"; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return { status: view.status.value, message: view.message.value, continueTo: view.continueTo.value };
}

test("an email change link's page says the account's email is now the new one", async (t) => {
  assert.deepEqual(await openLink(t, { ok: true, email: "new@example.com" }),
    { status: "done", message: "Your email is now new@example.com.", continueTo: "/" });
});

test("an address confirmation link's page says the address is confirmed", async (t) => {
  assert.deepEqual(await openLink(t, { ok: true, email: "ada@example.com", confirmed: true }),
    { status: "done", message: "Your email address ada@example.com is confirmed.", continueTo: "/" });
});

test("a page opened without a link's token asks nothing and says to open it from the email", async (t) => {
  const asked = [];
  assert.deepEqual(await openLink(t, { ok: true, email: "new@example.com" }, { href: "https://example.com/auth/email-change", asked }),
    { status: "error", message: "Open this page from the link in the email.", continueTo: "/" });
  assert.deepEqual(asked, []);
});

test("a link the server refuses shows the server's reason", async (t) => {
  const refusal = { error: "This email change link has expired or was already used." };
  assert.deepEqual(await openLink(t, refusal, { answerStatus: 400 }),
    { status: "error", message: "This email change link has expired or was already used.", continueTo: "/" });
});

const APP_ON_HOME_SURFACE = Object.freeze({
  surfaceConfig: {
    tenancyMode: "none",
    defaultSurfaceId: "home",
    enabledSurfaceIds: ["home", "auth"],
    surfacesById: {
      home: { id: "home", enabled: true, pagesRoot: "home", routeBase: "/home", requiresWorkspace: false },
      auth: { id: "auth", enabled: true, pagesRoot: "auth", routeBase: "/auth", requiresWorkspace: false }
    }
  }
});

test("Continue goes where a sign-in lands: the app's default surface, never a website at the web root", async (t) => {
  const answer = { ok: true, email: "new@example.com" };
  assert.equal((await openLink(t, answer, { placementContext: APP_ON_HOME_SURFACE })).continueTo, "/home");
});

test("Continue goes to the view's fallbackReturnTo when the app names one", async (t) => {
  const answer = { ok: true, email: "new@example.com" };
  const opened = await openLink(t, answer, { placementContext: APP_ON_HOME_SURFACE, options: { fallbackReturnTo: "/settings" } });
  assert.equal(opened.continueTo, "/settings");
});
