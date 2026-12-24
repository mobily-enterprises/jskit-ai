import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// The commands, the read, the router and the shell stand in for http-web's, vue-router's and shell-web's, so the test
// holds an invitation answer open and sees what a second answer does meanwhile. A command, like http-web's, sends
// nothing and answers null while it runs. `landing` records each command run, each notice and each navigation.
const vueUrl = import.meta.resolve("vue");
const MOCKS = {
  [import.meta.resolve("@jskit-ai/http-web/client/composables/useCommand")]: [
    `import { reactive } from ${JSON.stringify(vueUrl)};`,
    "export const landing = globalThis.__workspacesLandingTest ||= { runs: [], notices: [], pushes: [], pending: [] };",
    "export const useCommand = ({ apiSuffix, model }) => {",
    "  const command = reactive({ isRunning: false, async run() {",
    "    if (command.isRunning) { return null; }",
    "    command.isRunning = true;",
    "    landing.runs.push({ apiSuffix, ...model });",
    "    try { return await new Promise((resolve) => landing.pending.push(resolve)); }",
    "    finally { command.isRunning = false; }",
    "  } });",
    "  return command;",
    "};"
  ].join("\n"),
  [import.meta.resolve("@jskit-ai/http-web/client/composables/useView")]: [
    `import { reactive, ref } from ${JSON.stringify(vueUrl)};`,
    "export const useView = ({ model }) => {",
    "  globalThis.__workspacesLandingTest.model = model;",
    "  return { isLoading: false, isRefetching: false, loadError: '', resource: { data: ref(null) },",
    "    async refresh() {} };",
    "};"
  ].join("\n"),
  [import.meta.resolve("@jskit-ai/http-web/client/composables/useRealtimeQueryInvalidation")]:
    "export const useRealtimeQueryInvalidation = () => {};",
  [import.meta.resolve("@jskit-ai/shell-web/client/navigation/usePaths")]:
    "export const usePaths = () => ({ page: (_path, { params }) => `/w/${params.workspaceSlug}` });",
  [import.meta.resolve("@jskit-ai/shell-web/client/placement")]: [
    `import { ref } from ${JSON.stringify(vueUrl)};`,
    "export const useWebPlacementContext = () => ({ context: ref({}) });",
    "export const resolveSurfaceNavigationTargetFromPlacementContext = (_context, { path }) =>",
    "  ({ sameOrigin: true, href: path });"
  ].join("\n"),
  [import.meta.resolve("@jskit-ai/shell-web/client/error")]: [
    "export const useShellWebErrorRuntime = () => ({",
    "  report(entry) { globalThis.__workspacesLandingTest.notices.push(entry.message); }",
    "});"
  ].join("\n"),
  [import.meta.resolve("vue-router")]: [
    "export const useRoute = () => ({ path: '/home/workspaces' });",
    "export const useRouter = () => ({",
    "  async push(href) { globalThis.__workspacesLandingTest.pushes.push(href); },",
    "  async replace() {}",
    "});"
  ].join("\n"),
  [new URL("../src/client/composables/useWorkspaceSurfaceId.js", import.meta.url).href]: [
    `import { ref } from ${JSON.stringify(vueUrl)};`,
    "export const useWorkspaceSurfaceId = () => ({ workspaceSurfaceId: ref('app') });"
  ].join("\n")
};

const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (Object.hasOwn(MOCKS, url)) {
      return { format: "module", shortCircuit: true, source: MOCKS[url] };
    }
    return nextLoad(url, context);
  }
});
const { landing } = await import(import.meta.resolve("@jskit-ai/http-web/client/composables/useCommand"));
const { useWorkspacesLanding } = await import("../src/client/composables/useWorkspacesLanding.js");
hooks.deregister();

const ZEN = Object.freeze({ id: "5", workspaceSlug: "zen", workspaceName: "Zen", token: "zen-token", roleSid: "member" });
const ACME = Object.freeze({ id: "6", workspaceSlug: "acme", workspaceName: "Acme", token: "acme-token", roleSid: "member" });

test("a second invitation answer while one is being sent sends nothing and reports nothing", async () => {
  const page = useWorkspacesLanding();
  landing.model.workspaceInvitesEnabled = true;
  landing.model.pendingInvites = [ZEN, ACME];

  const joining = page.acceptInvite(ZEN);
  await page.refuseInvite(ACME);

  assert.deepEqual(
    landing.runs.map(({ token, decision }) => ({ token, decision })),
    [{ token: "zen-token", decision: "accept" }],
    "Only the first answer reaches the server."
  );
  assert.deepEqual(landing.notices, [], "Nothing says the second invitation was refused.");
  assert.deepEqual(
    page.pendingInvites.value.map((invite) => invite.token),
    ["zen-token", "acme-token"],
    "The second invitation stays on the list."
  );
  assert.deepEqual(page.inviteAction.value, { token: "zen-token", decision: "accept" }, "The first answer still shows.");

  landing.pending.shift()({});
  await joining;
  assert.deepEqual(landing.pushes, ["/w/zen"], "The first answer opens its workspace once it is sent.");
  assert.deepEqual(page.pendingInvites.value.map((invite) => invite.token), ["acme-token"]);
});
