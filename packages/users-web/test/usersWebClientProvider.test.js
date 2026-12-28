import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// What users-web's client provider gives the app: the home tools widget and the profile element as components, the
// account settings' Security and Delete account sections as components loaded only when opened, and the bootstrap
// handler that puts the signed-in user in the placement context. Its single-file components are stand-ins, as Node
// loads no .vue file.
const PROVIDER = new URL("../src/client/providers/UsersWebClientProvider.js", import.meta.url);
const STUBS = Object.freeze({
  "../components/UsersHomeToolsWidget.vue": "export default { name: 'UsersHomeToolsWidget' };",
  "../components/ProfileClientElement.vue": "export default { name: 'ProfileClientElement' };",
  "../account-settings/SecuritySection.vue": "export default { name: 'SecuritySection' };",
  "../account-settings/DeleteAccountSection.vue": "export default { name: 'DeleteAccountSection' };"
});
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === PROVIDER.href && Object.hasOwn(STUBS, specifier)) {
      return { url: `data:text/javascript,${encodeURIComponent(STUBS[specifier])}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  }
});
const { UsersWebClientProvider } = await import(PROVIDER.href);
// The sections are imported when first shown, after this file has loaded, so the hooks stay for the whole file.
test.after(() => hooks.deregister());

function setUp() {
  const registered = new Map();
  const handlers = [];
  UsersWebClientProvider.setup({
    components: { register: (token, component) => registered.set(token, component) },
    shell: { bootstrapHandlers: { register: (handler) => handlers.push(handler) } }
  });
  return { registered, handlers };
}

test("the provider requires the client's components and shell", () => {
  assert.equal(UsersWebClientProvider.id, "users.web.client");
  assert.deepEqual(Object.keys(UsersWebClientProvider.requires).sort(), ["components", "shell"]);
});

test("setup registers its four components by their tokens", () => {
  const { registered } = setUp();
  assert.deepEqual([...registered.keys()], [
    "users.web.home.tools.widget",
    "users.web.profile.element",
    "users.web.account.security",
    "users.web.account.delete"
  ]);
  assert.equal(registered.get("users.web.home.tools.widget").name, "UsersHomeToolsWidget");
  assert.equal(registered.get("users.web.profile.element").name, "ProfileClientElement");
});

test("the Security and Delete account sections load only when first shown, each its own component", async () => {
  const { registered } = setUp();
  for (const [token, name] of [["users.web.account.security", "SecuritySection"], ["users.web.account.delete", "DeleteAccountSection"]]) {
    const section = registered.get(token);
    // defineAsyncComponent's wrapper: nothing is loaded until the section renders.
    assert.equal(section.name, "AsyncComponentWrapper", token);
    assert.equal(section.__asyncResolved, undefined, token);
    assert.equal((await section.__asyncLoader()).name, name, token);
  }
});

// What the handler does with a payload is bootstrap.test.js's.
test("setup registers the users bootstrap handler", () => {
  const { handlers } = setUp();
  assert.deepEqual(handlers.map(({ handlerId, order }) => ({ handlerId, order })), [{ handlerId: "users.web.bootstrap.user", order: 50 }]);
});
