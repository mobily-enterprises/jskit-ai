import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "vue";
import {
  NO_SHELL_REQUEST_RECOVERY_RUNTIME,
  SHELL_REQUEST_RECOVERY_RUNTIME_KEY,
  isRecoverableRequestError,
  requestRecoveryMessage,
  useShellRequestRecoveryRuntime
} from "../src/client/requestRecovery/index.js";
import { createShellRequestRecoveryRuntime } from "../src/client/requestRecovery/runtime.js";
import { createErrorRuntime } from "../src/client/error/runtime.js";
import { createDefaultMaterialErrorPresenters } from "../src/client/error/presenters.js";
import { createErrorPresentationStore } from "../src/client/error/store.js";
import { silentLogger } from "@jskit-ai/kernel/shared/support/silentLogger";

test("shell request recovery classifier accepts transport failures only", () => {
  assert.equal(isRecoverableRequestError({ status: 0, message: "Network request failed." }), true);
  assert.equal(isRecoverableRequestError(new TypeError("Failed to fetch")), true);
  assert.equal(isRecoverableRequestError({ code: "ECONNREFUSED", message: "fetch failed" }), true);
  assert.equal(isRecoverableRequestError({ status: 422, message: "Invalid input." }), false);
  assert.equal(isRecoverableRequestError(new Error("Business rule failed.")), false);
  assert.equal(isRecoverableRequestError({ name: "AbortError", message: "The operation was aborted." }), false);
  assert.equal(isRecoverableRequestError({ code: "ERR_CANCELED", message: "canceled" }), false);
});

test("shell request recovery message uses app-facing labels", () => {
  assert.equal(
    requestRecoveryMessage(null, { label: "Project access" }),
    "Project access could not reach the server or network. Check the connection and try again."
  );
  assert.equal(
    requestRecoveryMessage(null, { message: "Custom recovery copy." }),
    "Custom recovery copy."
  );
});

test("shell request recovery runtime composable resolves NO_SHELL_REQUEST_RECOVERY_RUNTIME without the provider", async () => {
  const app = createApp({
    render() {
      return null;
    }
  });

  const runtime = app.runWithContext(() => useShellRequestRecoveryRuntime());

  assert.equal(runtime, NO_SHELL_REQUEST_RECOVERY_RUNTIME);
  assert.equal(runtime.report(new TypeError("Failed to fetch")), null);
  assert.equal(await runtime.reload(), false);
});

test("shell request recovery runtime composable resolves the provided public runtime", () => {
  const runtime = {
    report(error, options) {
      return { error, options };
    },
    async reload() {
      return true;
    }
  };
  const app = createApp({
    render() {
      return null;
    }
  });
  app.provide(SHELL_REQUEST_RECOVERY_RUNTIME_KEY, runtime);

  assert.equal(
    app.runWithContext(() => useShellRequestRecoveryRuntime()),
    runtime
  );
});

// The shell's error runtime presenting into a real store, and what it was asked to present.
function createRecoveryFixture(queryClient = null) {
  const store = createErrorPresentationStore({ now: () => 1000 });
  const errorRuntime = createErrorRuntime({
    presenters: createDefaultMaterialErrorPresenters({ store }),
    defaultPresenterId: "material.snackbar",
    logger: silentLogger
  });
  const reports = [];
  errorRuntime.subscribe(({ type, result }) => reports.push({ type, source: result.event.source, dedupeKey: result.decision.dedupeKey }));
  const runtime = createShellRequestRecoveryRuntime({ queryClient, errorRuntime, logger: silentLogger });
  const banners = () => store.getState().channels.banner;
  return { banners, reports, runtime };
}

// TanStack Query's cache at the seam the observer reads: its queries, and an event for each change to one.
function createQueryClientDouble() {
  const queries = [];
  const listeners = new Set();
  const refetched = [];
  const queryCache = {
    getAll: () => [...queries],
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
  };
  function addQuery(hash, { method = "GET", requestRecovery = undefined } = {}) {
    const query = {
      queryKey: [hash],
      queryHash: hash,
      meta: { jskit: { requestRecoveryMethod: method, ...(requestRecovery === undefined ? {} : { requestRecovery }) } },
      state: { status: "pending", fetchStatus: "fetching", error: null, errorUpdateCount: 0, data: undefined },
      active: true,
      isActive() {
        return this.active;
      }
    };
    queries.push(query);
    return query;
  }
  function change(query, update) {
    Object.assign(query, update.query || {});
    query.state = { ...query.state, ...(update.state || {}) };
    for (const listener of listeners) {
      listener({ type: "updated", query });
    }
  }
  function fail(query) {
    change(query, {
      state: { status: "error", fetchStatus: "idle", error: new TypeError("Failed to fetch"), errorUpdateCount: query.state.errorUpdateCount + 1 }
    });
  }
  return {
    addQuery,
    change,
    fail,
    listeners,
    refetched,
    getQueryCache: () => queryCache,
    async refetchQueries(filters, options) {
      refetched.push({ filters, options });
    }
  };
}

test("request recovery shows a GET query's network failure once, and takes the banner back when the query recovers or goes inactive", async () => {
  const queryClient = createQueryClientDouble();
  const { banners, reports, runtime } = createRecoveryFixture(queryClient);
  const contacts = queryClient.addQuery("[\"contacts\"]");
  const installed = runtime.install();
  assert.equal(runtime.install(), installed, "installing twice observes once");
  assert.equal(queryClient.listeners.size, 1);

  queryClient.fail(contacts);
  assert.deepEqual(reports.map((report) => report.dedupeKey), ["shell-web.request-recovery.query.[\"contacts\"].1"]);
  assert.deepEqual(banners().map((banner) => [banner.message, banner.severity, banner.action?.label]), [[
    "The app could not reach the server or network. Check the connection and try again.",
    "error",
    "Retry"
  ]]);
  queryClient.change(contacts, {});
  assert.equal(reports.length, 1, "the same failure is not reported again");

  await banners()[0].action.handler();
  assert.deepEqual(queryClient.refetched, [{
    filters: { queryKey: ["[\"contacts\"]"], exact: true, type: "active" },
    options: { throwOnError: false }
  }], "Retry refetches that query");

  queryClient.change(contacts, { state: { status: "success", error: null } });
  assert.deepEqual(banners(), [], "a recovered query takes its banner back");

  queryClient.fail(contacts);
  assert.equal(reports.length, 2, "a later failure is a new one");
  assert.equal(banners().length, 1);
  queryClient.change(contacts, { query: { active: false } });
  assert.deepEqual(banners(), [], "so does a query nothing shows any more");

  queryClient.fail(contacts);
  assert.equal(reports.length, 2, "an inactive query reports nothing");

  runtime.dispose();
  assert.equal(queryClient.listeners.size, 0);
});

test("request recovery leaves a query that writes, or one that opts out, to the screen that ran it", () => {
  const queryClient = createQueryClientDouble();
  const { reports, runtime } = createRecoveryFixture(queryClient);
  const save = queryClient.addQuery("[\"contacts\",\"save\"]", { method: "POST" });
  const quiet = queryClient.addQuery("[\"contacts\",\"quiet\"]", { requestRecovery: false });
  const head = queryClient.addQuery("[\"contacts\",\"head\"]", { method: "head" });
  runtime.install();

  queryClient.fail(save);
  queryClient.fail(quiet);
  assert.deepEqual(reports, []);
  queryClient.fail(head);
  assert.deepEqual(reports.map((report) => report.dedupeKey), ["shell-web.request-recovery.query.[\"contacts\",\"head\"].1"]);
  runtime.dispose();
});

test("request recovery dismisses what it showed when it is disposed", () => {
  const queryClient = createQueryClientDouble();
  const { banners, runtime } = createRecoveryFixture(queryClient);
  const contacts = queryClient.addQuery("[\"contacts\"]");
  queryClient.fail(contacts);
  runtime.install();
  assert.equal(banners().length, 1, "a query that failed before install is shown too");
  runtime.dispose();
  assert.deepEqual(banners(), []);
});

test("a reload the server refuses shows a forced banner with Reload each time, under a new dedupe key", async (t) => {
  const { banners, reports, runtime } = createRecoveryFixture();
  // The page whose own address the reload checks first: unreachable once, then answering 503.
  let reloadedPages = 0;
  globalThis.window = { location: { href: "https://app.test/contacts", reload: () => { reloadedPages += 1; } } };
  t.after(() => {
    delete globalThis.window;
  });
  const checked = [];
  const answers = [
    async () => { throw new TypeError("Failed to fetch"); },
    async () => ({ ok: false, status: 503 })
  ];
  t.mock.method(globalThis, "fetch", async (url) => {
    checked.push(url);
    return answers[checked.length - 1]();
  });

  assert.equal(await runtime.reload(), false);
  assert.equal(await runtime.reload(), false);
  assert.deepEqual(checked, ["https://app.test/contacts", "https://app.test/contacts"], "each reload asks the server first");
  assert.equal(reloadedPages, 0, "a refused reload keeps the page");
  assert.deepEqual(reports.map((report) => [report.type, report.source, report.dedupeKey]), [
    ["reported", "shell-web.request-recovery.reload", "shell-web.request-recovery.reload.1"],
    ["reported", "shell-web.request-recovery.reload", "shell-web.request-recovery.reload.2"]
  ]);
  assert.deepEqual(banners().map((banner) => [banner.message, banner.action?.label]), [[
    "The app cannot reload because the app server is not reachable. Restart the server, then click Reload.",
    "Reload"
  ]]);
});

test("a Retry whose retry fails on the network again shows the failure again; any other failure is the caller's", async () => {
  const { banners, reports, runtime } = createRecoveryFixture();
  let failure = new TypeError("Failed to fetch");
  const retry = async () => {
    throw failure;
  };
  runtime.report(new TypeError("Failed to fetch"), { label: "Contacts", retry, dedupeKey: "contacts.load", dedupeWindowMs: 0 });
  assert.equal(reports.length, 1);

  await banners()[0].action.handler();
  assert.equal(reports.length, 2);
  assert.equal(banners()[0].message, "Contacts could not reach the server or network. Check the connection and try again.");

  failure = new Error("Contact is archived.");
  await assert.rejects(banners()[0].action.handler(), (error) => error === failure);
  assert.equal(reports.length, 2);
});
