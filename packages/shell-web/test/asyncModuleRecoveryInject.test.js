import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "vue";
import {
  NO_SHELL_ASYNC_MODULE_RECOVERY_RUNTIME,
  SHELL_ASYNC_MODULE_RECOVERY_RUNTIME_KEY,
  useShellAsyncModuleRecoveryRuntime
} from "../src/client/asyncModuleRecovery/index.js";
import { createShellAsyncModuleRecoveryRuntime } from "../src/client/asyncModuleRecovery/runtime.js";
import { silentLogger } from "@jskit-ai/kernel/shared/support/silentLogger";

test("shell async module recovery runtime composable resolves NO_SHELL_ASYNC_MODULE_RECOVERY_RUNTIME without the provider", async () => {
  const app = createApp({
    render() {
      return null;
    }
  });

  const runtime = app.runWithContext(() => useShellAsyncModuleRecoveryRuntime());

  assert.equal(runtime, NO_SHELL_ASYNC_MODULE_RECOVERY_RUNTIME);
  assert.equal(runtime.notify(new Error("failed")), null);
  assert.equal(await runtime.reload(), false);
});

test("shell async module recovery runtime composable resolves the provided public runtime", async () => {
  const runtime = {
    notify(error, options) {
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
  app.provide(SHELL_ASYNC_MODULE_RECOVERY_RUNTIME_KEY, runtime);

  assert.equal(
    app.runWithContext(() => useShellAsyncModuleRecoveryRuntime()),
    runtime
  );
});

test("the shell's async module recovery logs a report the error runtime refuses, reports again when a reload fails, and installs once", async (t) => {
  const logged = [];
  const reports = [];
  let refuse = true;
  const errorRuntime = {
    report(entry) {
      if (refuse) {
        throw new Error("presenter offline");
      }
      reports.push(entry);
      return { presentationId: `banner-${reports.length}` };
    }
  };
  const routerErrorHandlers = [];
  const router = {
    onError(handler) {
      routerErrorHandlers.push(handler);
      return () => routerErrorHandlers.splice(routerErrorHandlers.indexOf(handler), 1);
    }
  };
  const runtime = createShellAsyncModuleRecoveryRuntime({
    router,
    errorRuntime,
    logger: { ...silentLogger, error: (fields, message) => logged.push({ fields, message }) }
  });

  assert.equal(runtime.notify(new TypeError("Failed to fetch dynamically imported module: /src/x.js")), null);
  assert.deepEqual(logged, [{
    fields: { label: "App module", error: "presenter offline" },
    message: "Async module recovery could not report through the shell error runtime."
  }]);

  // The page's own address does not answer, so the reload keeps the page and says why.
  refuse = false;
  let reloadedPages = 0;
  const pageListeners = new Set();
  globalThis.window = {
    location: { href: "https://app.test/contacts", reload: () => { reloadedPages += 1; } },
    addEventListener: (type, handler) => pageListeners.add(`${type}:${typeof handler}`),
    removeEventListener: (type, handler) => pageListeners.delete(`${type}:${typeof handler}`)
  };
  t.after(() => {
    delete globalThis.window;
  });
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("Failed to fetch");
  });
  assert.equal(await runtime.reload(), false);
  assert.equal(reloadedPages, 0);
  assert.equal(reports.length, 1);
  assert.equal(
    reports[0].message,
    "The app cannot reload because the app server is not reachable. Restart the server, then click Reload."
  );
  assert.equal(reports[0].dedupeKey, "shell-web.async-module-recovery.2");
  assert.equal(reports[0].action.label, "Reload");

  const installed = runtime.install();
  assert.equal(runtime.install(), installed);
  assert.equal(routerErrorHandlers.length, 1);
  assert.deepEqual([...pageListeners], ["unhandledrejection:function"]);
  runtime.dispose();
  assert.equal(routerErrorHandlers.length, 0);
  assert.equal(pageListeners.size, 0);
});
