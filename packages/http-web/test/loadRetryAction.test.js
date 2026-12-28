import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { createRenderer, h, reactive } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import { createI18n } from "vue-i18n";
import { setJskitI18n } from "@jskit-ai/kernel/client/i18n";
import { SHELL_WEB_ERROR_RUNTIME_KEY } from "@jskit-ai/shell-web/client/error";
import { silentLogger } from "@jskit-ai/kernel/shared/support/silentLogger";
import { createShellRequestRecoveryRuntime } from "../../shell-web/src/client/requestRecovery/runtime.js";
import { useAddEdit } from "../src/client/composables/records/useAddEdit.js";
import { useCrudList } from "../src/client/composables/records/useCrudList.js";
import { useList } from "../src/client/composables/records/useList.js";
import { useView } from "../src/client/composables/records/useView.js";

// A failed load's notice offers Retry only while trying again may succeed. `status` undefined is an error that
// carries none, as a network failure or an error thrown before any request.
const LOAD_FAILURES = Object.freeze([
  { status: undefined, retry: true },
  { status: 408, retry: true },
  { status: 429, retry: true },
  { status: 500, retry: true },
  { status: 503, retry: true },
  { status: 401, retry: false },
  { status: 403, retry: false },
  { status: 404, retry: false },
  { status: 422, retry: false }
]);

const node = (type, text = "") => ({ type, text, props: {}, children: [], parent: null });
const renderer = createRenderer({
  createElement: node,
  createText: (text) => node("text", text),
  createComment: () => node("comment"),
  setText: (item, text) => { item.text = text; },
  setElementText: (item, text) => { item.text = text; item.children = []; },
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
  }
});

function describeStatus(status) {
  return status === undefined ? "no status" : String(status);
}

async function waitFor(check, message) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.fail(message);
}

// Mounts one runtime whose every read fails with `status` (and `message`, by default one of the server's own, and the
// server's `code` when given), and records what it reports to the shell. With `shellRequestRecovery`, shell-web's
// request recovery watches the same queries and reports to the same shell, as an app's shell has it.
async function mountFailingLoad(t, status, useRuntime, {
  message = `Contacts refused the read (${describeStatus(status)}).`,
  code,
  shellRequestRecovery = false
} = {}) {
  const requests = [];
  const client = {
    async request(path) {
      requests.push(path);
      const error = new Error(message);
      if (status !== undefined) {
        error.status = status;
      }
      if (code) {
        error.code = code;
      }
      throw error;
    }
  };
  const reports = [];
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/contacts/:recordId?", component: { render: () => h("div") } }]
  });
  await router.push("/contacts/7");
  await router.isReady();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let runtime = null;
  const app = renderer.createApp({
    setup() {
      runtime = useRuntime(client);
      return () => h("div");
    }
  });
  app.use(router);
  app.use(VueQueryPlugin, { queryClient });
  const shell = {
    report(event) {
      reports.push(event);
      return { presentationId: `presentation-${reports.length}` };
    },
    dismiss() {}
  };
  app.provide(SHELL_WEB_ERROR_RUNTIME_KEY, shell);
  const requestRecovery = shellRequestRecovery
    ? createShellRequestRecoveryRuntime({ queryClient, errorRuntime: shell, logger: silentLogger })
    : null;
  requestRecovery?.install();
  // The query cache calls its listeners in the order they subscribed, so once this one sees the read fail, the request
  // recovery observer, subscribed before it, has already seen that failure and reported it or left it out.
  let cacheSawFailure = false;
  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    cacheSawFailure ||= event.type === "updated" && event.action?.type === "error";
  });
  app.mount(node("root"));
  t.after(() => {
    unsubscribe();
    requestRecovery?.dispose();
    app.unmount();
    queryClient.clear();
  });

  await waitFor(
    () => reports.some((event) => event.intent === "resource-load"),
    `Expected a load notice for a ${describeStatus(status)} failure.`
  );
  return { runtime, reports, requests, cacheSawFailure: () => cacheSawFailure };
}

// The load notices' Retry, checked against what the failure should offer: the action, or null for a refusal.
function assertRetryOffer({ reports }, { status, retry }) {
  const notices = reports.filter((event) => event.intent === "resource-load");
  const actions = notices.map((event) => event.action).filter(Boolean);
  if (!retry) {
    assert.deepEqual(actions, [], `A ${describeStatus(status)} refusal offers no Retry.`);
    return null;
  }

  assert.equal(actions.length, 1, `A ${describeStatus(status)} failure offers Retry.`);
  assert.equal(actions[0].label, "Retry");
  assert.equal(actions[0].dismissOnRun, true);
  return actions[0];
}

// Runs the Retry, which loads again. The status is read before: the new attempt clears the failed one's error.
async function assertRetryLoadsAgain({ requests }, retryAction) {
  if (!retryAction) {
    return;
  }

  const requestsBefore = requests.length;
  retryAction.handler();
  await waitFor(() => requests.length > requestsBefore, "Retry loads again.");
}

function listOptions(client) {
  return {
    apiSuffix: "/contacts",
    ownershipFilter: "public",
    client,
    queryKeyFactory: () => ["contacts"]
  };
}

for (const failure of LOAD_FAILURES) {
  const label = describeStatus(failure.status);

  test(`useView: a ${label} load failure ${failure.retry ? "offers" : "does not offer"} Retry and exposes its status`, async (t) => {
    const mounted = await mountFailingLoad(t, failure.status, (client) => useView({
      apiSuffix: "/contacts/7",
      ownershipFilter: "public",
      client,
      queryKeyFactory: () => ["contacts", "7"]
    }));

    const retryAction = assertRetryOffer(mounted, failure);
    assert.equal(mounted.runtime.errorStatus, failure.status ?? 0);
    await assertRetryLoadsAgain(mounted, retryAction);
  });

  test(`useList: a ${label} load failure ${failure.retry ? "offers" : "does not offer"} Retry and exposes its status`, async (t) => {
    const mounted = await mountFailingLoad(t, failure.status, (client) => useList(listOptions(client)));

    const retryAction = assertRetryOffer(mounted, failure);
    assert.equal(mounted.runtime.loadError, `Contacts refused the read (${label}).`, "The server's message stays.");
    assert.equal(mounted.runtime.errorStatus, failure.status ?? 0);
    await assertRetryLoadsAgain(mounted, retryAction);
  });
}

test("useCrudList offers no Retry after a refused load, and exposes its status", async (t) => {
  const mounted = await mountFailingLoad(t, 403, (client) => useCrudList(listOptions(client)));

  assertRetryOffer(mounted, { status: 403, retry: false });
  assert.equal(mounted.runtime.loadError, "Contacts refused the read (403).");
  assert.equal(mounted.runtime.errorStatus, 403);
});

test("useCrudList offers Retry after a network failure, whose status is 0", async (t) => {
  const mounted = await mountFailingLoad(t, undefined, (client) => useCrudList(listOptions(client)));

  const retryAction = assertRetryOffer(mounted, { status: undefined, retry: true });
  assert.equal(mounted.runtime.errorStatus, 0);
  await assertRetryLoadsAgain(mounted, retryAction);
});

for (const failure of [{ status: 503, retry: true }, { status: 403, retry: false }]) {
  test(`useAddEdit: a ${failure.status} load failure ${failure.retry ? "offers" : "does not offer"} Retry`, async (t) => {
    const mounted = await mountFailingLoad(t, failure.status, (client) => useAddEdit({
      apiSuffix: "/contacts/7",
      ownershipFilter: "public",
      client,
      queryKeyFactory: () => ["contacts", "7", "edit"],
      model: reactive({ name: "" })
    }));

    assert.equal(mounted.runtime.canRetryLoad, true, "The form's own Retry button is unchanged.");
    await assertRetryLoadsAgain(mounted, assertRetryOffer(mounted, failure));
  });
}

// What a screen says about a refused load (`loadRefusalMessage`): the server's message when the error carries one,
// else a neutral text for the refusal's kind; empty where trying again may help. A message of `null` is the one the
// HTTP client builds when the server sent none ("Request failed with status 403.").
const LOAD_REFUSALS = Object.freeze([
  { label: "a network failure", status: undefined, message: "Network request failed.", refusal: "" },
  { label: "a 503", status: 503, message: null, refusal: "" },
  { label: "a 401 without a message", status: 401, message: null, refusal: "Sign in again to see this." },
  { label: "a 403 without a message", status: 403, message: null, refusal: "You don't have access to this." },
  { label: "a 404 without a message", status: 404, message: null, refusal: "This wasn't found." },
  { label: "a 422 without a message", status: 422, message: null, refusal: "This couldn't be loaded." },
  {
    label: "a 403 with the server's message",
    status: 403,
    message: "Only editors can read contacts.",
    refusal: "Only editors can read contacts."
  }
]);

const REFUSAL_RUNTIMES_OPTIONS = Object.freeze({
  view: (client) => ({ apiSuffix: "/contacts/7", ownershipFilter: "public", client, queryKeyFactory: () => ["contacts", "7"] }),
  addEdit: (client) => ({
    apiSuffix: "/contacts/7",
    ownershipFilter: "public",
    client,
    queryKeyFactory: () => ["contacts", "7", "edit"],
    model: reactive({ name: "" })
  })
});
const REFUSAL_RUNTIMES = Object.freeze({
  useList: (client) => useList(listOptions(client)),
  useView: (client) => useView(REFUSAL_RUNTIMES_OPTIONS.view(client)),
  useAddEdit: (client) => useAddEdit(REFUSAL_RUNTIMES_OPTIONS.addEdit(client))
});

for (const [name, useRuntime] of Object.entries(REFUSAL_RUNTIMES)) {
  for (const { label, status, message, refusal } of LOAD_REFUSALS) {
    test(`${name}: loadRefusalMessage after ${label} is ${refusal ? `"${refusal}"` : "empty"}`, async (t) => {
      const mounted = await mountFailingLoad(t, status, useRuntime, {
        message: message ?? `Request failed with status ${status}.`
      });

      assert.equal(mounted.runtime.loadRefusalMessage, refusal);
    });
  }
}

// A list that asks for a query key it does not take (crud-core's 400 crud.query.undeclaredKeys): the person reads the
// server's plain sentence and is offered no Retry, since the same page asks for the same key again.
test("useCrudList: a 400 for a query key the list does not take says the server's plain sentence and offers no Retry", async (t) => {
  const sentence = "This page asked for something the server doesn't recognise, so nothing was loaded. Reload the page; " +
    "if it keeps happening, tell support.";
  const mounted = await mountFailingLoad(t, 400, (client) => useCrudList(listOptions(client)), {
    message: sentence,
    code: "crud.query.undeclaredKeys"
  });

  assertRetryOffer(mounted, { status: 400, retry: false });
  assert.equal(mounted.runtime.errorStatus, 400);
  assert.equal(mounted.runtime.loadRefusalMessage, sentence);
});

// A network failure of a screen's read shows once: the screen shows the runtime's `loadError` with Retry, and the shell
// gets its one load notice, whose channel the app's error policy picks. shell-web's request recovery, which reports a
// network failure of a read as its own banner with its own Retry, leaves these reads out.
const SCREEN_READS = Object.freeze({
  ...REFUSAL_RUNTIMES,
  useCrudList: (client) => useCrudList(listOptions(client))
});
const NETWORK_FAILURE = "Failed to fetch";

for (const [name, useRuntime] of Object.entries(SCREEN_READS)) {
  test(`${name}: a network failure shows once, as its own load notice, not again as the shell's request recovery banner`, async (t) => {
    const mounted = await mountFailingLoad(t, undefined, useRuntime, {
      message: NETWORK_FAILURE,
      shellRequestRecovery: true
    });
    // The request recovery observer reports from the query cache's events: it has spoken once the cache told of the failure.
    await waitFor(mounted.cacheSawFailure, "Expected the query cache to tell of the failed read.");

    assert.deepEqual(mounted.reports.map((event) => event.intent), ["resource-load"]);
    assertRetryOffer(mounted, { status: undefined, retry: true });
    assert.equal(mounted.runtime.loadError, NETWORK_FAILURE);
  });
}

// The errors a reader's setup throws, as the app's error handler receives them.
async function setupErrors(t, useRuntime) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/contacts/:recordId?", component: { render: () => h("div") } }]
  });
  await router.push("/contacts/7");
  await router.isReady();
  const errors = [];
  const app = renderer.createApp({
    setup() {
      useRuntime({ async request() { return {}; } });
      return () => h("div");
    }
  });
  app.config.errorHandler = (error) => errors.push(error);
  app.use(router);
  app.use(VueQueryPlugin, { queryClient: new QueryClient() });
  app.provide(SHELL_WEB_ERROR_RUNTIME_KEY, { report: () => ({}), dismiss() {} });
  app.mount(node("root"));
  t.after(() => app.unmount());
  return errors;
}

// A label names the banner, which a screen read leaves out: given without requestRecovery: true it names nothing, as
// in an application written before this default, so the read is refused and the error says what to change.
const LABELLED_SCREEN_READS = Object.freeze([
  ["useList", "useList", (client) => useList({ ...listOptions(client), requestRecoveryLabel: "Contacts" })],
  ["useList with requestRecovery: false", "useList", (client) => useList({
    ...listOptions(client),
    requestRecovery: false,
    requestRecoveryLabel: "Contacts"
  })],
  ["useView", "useView", (client) => useView({ ...REFUSAL_RUNTIMES_OPTIONS.view(client), requestRecoveryLabel: "Contact" })],
  ["useAddEdit", "useAddEdit", (client) => useAddEdit({ ...REFUSAL_RUNTIMES_OPTIONS.addEdit(client), requestRecoveryLabel: "Contact" })],
  ["useCrudList", "useList", (client) => useCrudList({ ...listOptions(client), requestRecoveryLabel: "Contacts" })]
]);

for (const [name, caller, useRuntime] of LABELLED_SCREEN_READS) {
  test(`${name}: a requestRecoveryLabel without requestRecovery: true is refused, naming the fix`, async (t) => {
    const errors = await setupErrors(t, useRuntime);
    assert.equal(errors.length, 1);
    assert.ok(errors[0] instanceof TypeError);
    assert.equal(errors[0].message, `${caller}() was given requestRecoveryLabel, which names the shell's request ` +
      "recovery banner, but its read leaves the banner out unless requestRecovery is true: its screen shows the failure " +
      "as loadError. Pass requestRecovery: true for a read whose screen shows no loadError (a lookup's options), or " +
      "drop requestRecoveryLabel where the screen shows loadError (a CRUD screen always does).");
  });
}

// A read whose screen shows no load error (a lookup's options) asks for the banner, and gets it with its Retry.
test("useList with requestRecovery: a network failure also shows as the shell's request recovery banner", async (t) => {
  const mounted = await mountFailingLoad(t, undefined, (client) => useList({
    ...listOptions(client),
    requestRecovery: true,
    requestRecoveryLabel: "Contacts"
  }), { message: NETWORK_FAILURE, shellRequestRecovery: true });

  await waitFor(
    () => mounted.reports.some((event) => event.intent === "app-recoverable"),
    "Expected the shell's request recovery banner."
  );
  const banner = mounted.reports.find((event) => event.intent === "app-recoverable");
  assert.equal(banner.message, "Contacts could not reach the server or network. Check the connection and try again.");
  assert.equal(banner.action.label, "Retry");
});

// The default load failure text is a message key rendered when shown, so a language switch after setup changes it.
test("useAddEdit's default load failure text follows a language switch made after setup", async (t) => {
  t.after(() => setJskitI18n(null));
  const mounted = await mountFailingLoad(t, 503, (client) => {
    const runtime = useAddEdit(REFUSAL_RUNTIMES_OPTIONS.addEdit(client));
    setJskitI18n(createI18n({
      legacy: false,
      locale: "xx",
      messages: { xx: { jskit: { http: { resource: { loadFailed: "[xx] Unable to load resource." } } } } }
    }));
    return runtime;
  }, { message: "Request failed with status 503." });

  assert.equal(mounted.runtime.loadError, "[xx] Unable to load resource.");
});
