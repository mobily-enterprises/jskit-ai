import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createRenderer, defineComponent, toRaw } from "vue";
import { configureHttpWebClient, getHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { useStoreProducts } from "../src/client/useStoreProducts.js";

// The provider reaches the page's HTTP client through @jskit-ai/http-web/client, whose index also exports .vue screens
// Node cannot load: that one import is sent to the module the client itself lives in, so the test configures the
// same client the provider uses.
const providerHooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@jskit-ai/http-web/client" && context.parentURL?.endsWith("/StorePurchasesClientProvider.js")) {
      return nextResolve("@jskit-ai/http-web/client/lib/httpClient", context);
    }
    return nextResolve(specifier, context);
  }
});
const { createStorePurchasesClient } = await import("../src/client/StorePurchasesClientProvider.js");
providerHooks.deregister();

const PRODUCTS = [{ id: "credits-100", kind: "consumable", appStoreProductId: "com.example.credits100", playProductId: "credits_100" }];

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** The page's HTTP client for one test: answers `answer(path, options)` and records each request. */
function useServer(t, answer) {
  const sent = [];
  const previous = getHttpWebClient();
  configureHttpWebClient({
    request: async (path, options) => {
      sent.push([options.method, path, options.body]);
      return answer(path, options);
    }
  });
  t.after(() => configureHttpWebClient(previous));
  return sent;
}

/** @capgo/native-purchases as Capacitor's bridge gives it: listeners it holds, and each transaction finished. */
function fakePlugin() {
  const listeners = new Map();
  const finished = [];
  let finishedOne = deferred();
  return {
    listeners,
    finished,
    nextFinish: () => finishedOne.promise,
    async addListener(event, listener) {
      listeners.set(event, listener);
      return {
        remove: async () => {
          listeners.delete(event);
        }
      };
    },
    async finishTransaction({ transactionId }) {
      finished.push(transactionId);
      finishedOne.resolve();
      finishedOne = deferred();
    }
  };
}

function fakeLogger() {
  const warnings = [];
  let warned = deferred();
  return {
    warnings,
    nextWarning: () => warned.promise,
    warn(fields, message) {
      warnings.push([fields, message]);
      warned.resolve();
      warned = deferred();
    }
  };
}

test("on the web the client has no store: nothing to buy or restore, and no plugin is asked for", async (t) => {
  const sent = useServer(t, (path) => (path === "/api/store-purchases/products" ? PRODUCTS : { appAccountToken: "token" }));
  const asked = [];
  for (const mobile of [null, { appShell: { native: false, platform: "web" }, nativePlugin: (name) => asked.push(name) }]) {
    const client = createStorePurchasesClient({ mobile, logger: fakeLogger() });
    client.start();
    assert.equal(client.available, false);
    assert.deepEqual(await client.offers(), []);
    assert.deepEqual(await client.restore(), []);
    await assert.rejects(client.buy({ productId: "credits-100", subjectId: "own-1" }), {
      message: "Purchases are made in the app from the App Store or Google Play."
    });
    client.stop();
  }
  assert.deepEqual(asked, []);
  assert.equal(sent.some(([, path]) => path.includes("/transactions") || path.includes("/purchases")), false, "nothing confirmed");
});

test("in the app a transaction the store delivers is confirmed, a failed one is logged, and stop removes the listener", async (t) => {
  const plugin = fakePlugin();
  const logger = fakeLogger();
  const asked = [];
  const mobile = {
    appShell: { native: true, platform: "ios" },
    nativePlugin(name) {
      asked.push(name);
      return plugin;
    }
  };
  const sent = useServer(t, (path, options) => {
    if (options.body?.signedTransaction === "jws-refused") throw new Error("This product is not for sale.");
    return { status: "granted", finish: true };
  });
  const client = createStorePurchasesClient({ mobile, logger });
  assert.equal(client.available, true);
  assert.deepEqual(asked, ["NativePurchases"]);

  client.start();
  await Promise.resolve();
  const delivered = plugin.listeners.get("transactionUpdated");
  assert.equal(typeof delivered, "function", "start listens for the store's own transactions");

  const finished = plugin.nextFinish();
  delivered({ transactionId: "2000000000000007", productIdentifier: "com.example.credits100", jwsRepresentation: "jws-renewal" });
  await finished;
  assert.deepEqual(sent, [["POST", "/api/store-purchases/apple/transactions", { signedTransaction: "jws-renewal" }]]);
  assert.deepEqual(plugin.finished, ["2000000000000007"], "finished once the server granted it");

  const warned = logger.nextWarning();
  delivered({ transactionId: "2000000000000008", productIdentifier: "com.example.credits100", jwsRepresentation: "jws-refused" });
  await warned;
  assert.deepEqual(logger.warnings, [[
    { error: "This product is not for sale." },
    "A store transaction could not be confirmed; restoring confirms it again."
  ]]);
  assert.deepEqual(plugin.finished, ["2000000000000007"], "a refused transaction is not finished");

  client.stop();
  // The listener's handle comes from a promise, so it is removed on the microtasks after stop; a macrotask turn has them done.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(plugin.listeners.has("transactionUpdated"), false);
});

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

test("useStoreProducts loads the offers when the screen mounts, keeps a failure as error, and reload tries again", async (t) => {
  const answers = [];
  const storePurchases = {
    offers() {
      const answer = deferred();
      answers.push(answer);
      return answer.promise;
    }
  };
  let products;
  const app = renderer.createApp(defineComponent({
    setup() {
      products = useStoreProducts(storePurchases);
      return () => null;
    }
  }));
  app.mount(node("root"));
  t.after(() => app.unmount());

  assert.equal(answers.length, 1, "mounting asks for the offers");
  assert.equal(products.loading.value, true);
  assert.deepEqual(products.offers.value, []);
  const failure = new Error("The store's prices didn't load. Check the connection, then try again.");
  answers[0].reject(failure);
  // reload's catch and finally run on the microtasks after the rejection; a macrotask turn has them all done.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(products.loading.value, false);
  assert.equal(toRaw(products.error.value), failure);
  assert.deepEqual(products.offers.value, []);

  const reloaded = products.reload();
  assert.equal(products.loading.value, true);
  assert.equal(products.error.value, null, "a reload clears the last failure");
  const offers = [{ productId: "credits-100", title: "100 credits", price: "€4.99" }];
  answers[1].resolve(offers);
  await reloaded;
  assert.equal(products.loading.value, false);
  assert.equal(products.error.value, null);
  assert.deepEqual(products.offers.value, offers);
});
