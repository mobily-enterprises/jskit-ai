import assert from "node:assert/strict";
import test from "node:test";
import { createRenderer, defineComponent } from "vue";
import { SHELL_WEB_ERROR_RUNTIME_KEY } from "@jskit-ai/shell-web/client/error";
import { useSecondFactorSettings } from "../src/client/composables/useSecondFactorSettings.js";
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

const OFF = Object.freeze({ enabled: false, enabledAt: null, recoveryCodesLeft: 0 });

// Opens the settings with a clipboard whose writeText is `writeText`, the server answering a setup with `setupAnswer`
// ([payload, status]), and gives the view and what it reported.
async function openSettings(t, { writeText = async () => {}, setupAnswer = [{}, 200] } = {}) {
  const originalWindow = globalThis.window;
  globalThis.window = { location: { href: "https://example.com/account", origin: "https://example.com" }, navigator: { clipboard: { writeText } } };
  t.after(() => {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
    clearAuthCsrfTokenCache();
  });
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const key = `${String(init.method || "GET").toUpperCase()} ${url}`;
    if (key === "GET /api/session") return createJsonResponse({ authenticated: true, csrfToken: "csrf" });
    if (key === "POST /api/second-factor/setup") return createJsonResponse(...setupAnswer);
    return createJsonResponse(OFF);
  });

  const reports = [];
  let view = null;
  const app = renderer.createApp(
    defineComponent({
      setup() {
        view = useSecondFactorSettings();
        return () => null;
      }
    })
  );
  app.provide(SHELL_WEB_ERROR_RUNTIME_KEY, {
    report: (event) => {
      reports.push({ message: event.message, severity: event.severity, channel: event.channel });
      return { skipped: false };
    },
    dismiss: () => 0
  });
  app.mount(node("root"));
  t.after(() => app.unmount());
  for (let turn = 0; turn < 50 && view.load.value === "loading"; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return { view, reports };
}

test("a setup the server refuses stays on the status step and reports the reason as an error", async (t) => {
  const { view, reports } = await openSettings(t, { setupAnswer: [{ error: "Too many setups started; wait a minute." }, 429] });
  assert.equal(view.load.value, "ready");

  await view.startSetup();
  assert.equal(view.step.value, "status");
  assert.equal(view.setup.value, null);
  assert.equal(view.starting.value, false);
  assert.deepEqual(reports, [{ message: "Too many setups started; wait a minute.", severity: "error", channel: "snackbar" }]);
});

test("a started setup shows its secret in groups of four, as a person reads it out", async (t) => {
  const setup = { secret: "JBSWY3DPEHPK3PXPQ", otpauthUrl: "otpauth://totp/Example:ada@example.com?secret=JBSWY3DPEHPK3PXPQ&issuer=Example" };
  const { view, reports } = await openSettings(t, { setupAnswer: [setup, 200] });

  await view.startSetup();
  assert.equal(view.step.value, "setup");
  assert.equal(view.secretText.value, "JBSW Y3DP EHPK 3PXP Q");
  assert.deepEqual(reports, []);
});

test("copying reports Copied, and a clipboard that refuses says to select and copy the text instead", async (t) => {
  const written = [];
  let refuse = false;
  const { view, reports } = await openSettings(t, {
    writeText: async (text) => {
      if (refuse) throw new Error("Write permission denied.");
      written.push(text);
    }
  });
  assert.equal(view.canCopy, true);

  await view.copy("JBSW Y3DP");
  refuse = true;
  await view.copy("JBSW Y3DP");
  assert.deepEqual(written, ["JBSW Y3DP"]);
  assert.deepEqual(reports, [
    { message: "Copied.", severity: "success", channel: "snackbar" },
    { message: "Could not copy. Select the text and copy it instead.", severity: "error", channel: "snackbar" }
  ]);
});
