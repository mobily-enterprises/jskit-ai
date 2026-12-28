import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createSSRApp, h, reactive, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { createMemoryHistory, createRouter } from "vue-router";

// The pending-invitations read and the redeem command stand in for http-web's, so the section's runtime runs without a
// server: the read maps `viewPayload.value` into the section's model as the real read maps its bootstrap payload, and
// the command answers each run with nothing, as a redeemed invitation does.
const viewUrl = import.meta.resolve("@jskit-ai/http-web/client/composables/useView");
const commandUrl = import.meta.resolve("@jskit-ai/http-web/client/composables/useCommand");
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url === viewUrl) {
      return {
        format: "module",
        shortCircuit: true,
        source: [
          "export const viewPayload = { value: null };",
          "export const useView = (options) => {",
          "  options.mapLoadedToModel(options.model, viewPayload.value);",
          "  return { isLoading: false, isRefetching: false, async refresh() {} };",
          "};"
        ].join("\n")
      };
    }
    if (url === commandUrl) {
      return {
        format: "module",
        shortCircuit: true,
        source: "export const useCommand = () => ({ isRunning: false, async run() { return null; } });"
      };
    }
    return nextLoad(url, context);
  }
});
const { viewPayload } = await import(viewUrl);
const { createAccountSettingsInvitesRuntime } = await import("../src/client/account-settings/accountSettingsInvitesRuntime.js");
const { useAccountSettingsInvitesSectionRuntime } = await import(
  "../src/client/account-settings/useAccountSettingsInvitesSectionRuntime.js"
);
hooks.deregister();

const ACME_INVITE = Object.freeze({ token: "token-acme", workspaceSlug: "acme" });
const HARBOR_INVITE = Object.freeze({ token: "token-harbor", workspaceSlug: "harbor" });

// The runtime over a redeem command whose runs `answer` settles (by default each run succeeds); `reports` records the
// feedback it gives, `opened` each workspace it opens and `runs` each redeem it sends with its token and decision.
function invitesRuntime({ answer = async () => null } = {}) {
  const reports = [];
  const opened = [];
  const runs = [];
  const redeemInviteModel = reactive({ token: "", decision: "" });
  const isResolvingInvite = ref(false);
  const pendingInvitesModel = reactive({ pendingInvites: [ACME_INVITE, HARBOR_INVITE] });
  const runtime = createAccountSettingsInvitesRuntime({
    invitesAvailable: ref(true),
    isResolvingInvite,
    inviteAction: ref({ token: "", decision: "" }),
    redeemInviteModel,
    redeemInviteCommand: {
      async run() {
        runs.push({ token: redeemInviteModel.token, decision: redeemInviteModel.decision });
        isResolvingInvite.value = true;
        try {
          return await answer();
        } finally {
          isResolvingInvite.value = false;
        }
      }
    },
    pendingInvites: ref(pendingInvitesModel.pendingInvites),
    pendingInvitesModel,
    pendingInvitesView: { async refresh() {} },
    async openWorkspace(workspaceSlug) {
      opened.push(workspaceSlug);
    },
    reportAccountFeedback(feedback) {
      reports.push({ message: feedback.message, severity: feedback.severity, channel: feedback.channel });
    }
  });
  return { runtime, reports, opened, runs, pendingInvitesModel };
}

test("accepting an invitation redeems it, drops it from the list and opens its workspace", async () => {
  const { runtime, reports, opened, runs, pendingInvitesModel } = invitesRuntime();

  await runtime.accept(ACME_INVITE);

  assert.deepEqual(runs, [{ token: "token-acme", decision: "accept" }]);
  assert.deepEqual(opened, ["acme"]);
  assert.deepEqual(reports, []);
  assert.deepEqual(pendingInvitesModel.pendingInvites, [HARBOR_INVITE]);
});

test("refusing an invitation says it was refused and opens nothing", async () => {
  const { runtime, reports, opened, runs, pendingInvitesModel } = invitesRuntime();

  await runtime.refuse(ACME_INVITE);

  assert.deepEqual(runs, [{ token: "token-acme", decision: "refuse" }]);
  assert.deepEqual(opened, []);
  assert.deepEqual(reports, [{ message: "Invitation refused.", severity: "success", channel: "snackbar" }]);
  assert.deepEqual(pendingInvitesModel.pendingInvites, [HARBOR_INVITE]);
});

test("an invitation the server no longer has says it no longer exists, and another refusal shows its own message", async () => {
  const gone = invitesRuntime({
    answer: async () => {
      throw Object.assign(new Error("Not found."), { status: 404 });
    }
  });
  await gone.runtime.accept(ACME_INVITE);
  assert.deepEqual(gone.reports, [{ message: "Invitation no longer exists.", severity: "error", channel: "banner" }]);
  assert.deepEqual(gone.opened, []);
  assert.deepEqual(gone.pendingInvitesModel.pendingInvites, [ACME_INVITE, HARBOR_INVITE], "The list keeps the invitation.");

  const refused = invitesRuntime({
    answer: async () => {
      throw Object.assign(new Error("This invitation is for another email."), { status: 403 });
    }
  });
  await refused.runtime.refuse(ACME_INVITE);
  assert.deepEqual(refused.reports, [{ message: "This invitation is for another email.", severity: "error", channel: "banner" }]);
});

test("a second answer while one is sent sends nothing", async () => {
  let release = () => {};
  const { runtime, runs, opened } = invitesRuntime({
    answer: () => new Promise((resolve) => {
      release = resolve;
    })
  });

  const accepting = runtime.accept(ACME_INVITE);
  await runtime.refuse(HARBOR_INVITE);
  assert.deepEqual(runs, [{ token: "token-acme", decision: "accept" }], "The second answer sent nothing.");

  release(null);
  await accepting;
  assert.deepEqual(opened, ["acme"]);
});

// The account page on the `home` surface, with a workspace surface `app` whose `origin` is given, or none at all.
function surfaceConfig({ workspaceSurface = true, workspaceOrigin = "" } = {}) {
  const surfacesById = {
    home: { id: "home", enabled: true, routeBase: "/", pagesRoot: "", requiresWorkspace: false }
  };
  if (workspaceSurface) {
    surfacesById.app = {
      id: "app",
      enabled: true,
      routeBase: "/w/:workspaceSlug",
      pagesRoot: "w/[workspaceSlug]",
      requiresWorkspace: true,
      ...(workspaceOrigin ? { origin: workspaceOrigin } : {})
    };
  }
  return { defaultSurfaceId: "home", enabledSurfaceIds: Object.keys(surfacesById), surfacesById };
}

// Mounts the account page's invitations section and accepts the acme invitation it lists; answers the banners the
// section reports, with their source, and the route the page is on afterwards.
async function acceptFromAccountPage(config) {
  viewPayload.value = {
    app: { features: { workspaceInvites: true } },
    pendingInvites: [{ id: "1", workspaceId: "7", workspaceSlug: "acme", token: "token-acme" }]
  };
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/account", component: { render: () => h("div") } },
      { path: "/w/:workspaceSlug", component: { render: () => h("div") } }
    ]
  });
  await router.push("/account");
  const reports = [];
  let section;
  const app = createSSRApp({
    setup() {
      section = useAccountSettingsInvitesSectionRuntime();
      return () => h("div");
    }
  });
  app.use(router);
  app.provide("jskit.shell-web.runtime.web-placement.client", {
    getPlacements: () => [],
    getContext: () => ({ surfaceConfig: config }),
    subscribe: () => () => {}
  });
  app.provide("jskit.shell-web.runtime.web-error.client", {
    report(event) {
      reports.push({ source: event.source, message: event.message, severity: event.severity, channel: event.channel });
    }
  });
  await renderToString(app);

  assert.deepEqual(section.items.value.map((invite) => invite.token), ["token-acme"]);
  await section.accept(section.items.value[0]);
  return { reports, path: router.currentRoute.value.path };
}

test("an accepted invitation opens its workspace's home on the workspace surface", async () => {
  const { reports, path } = await acceptFromAccountPage(surfaceConfig());

  assert.deepEqual(reports, []);
  assert.equal(path, "/w/acme");
});

test("an accepted invitation with no workspace surface says the surface is not configured", async () => {
  const { reports, path } = await acceptFromAccountPage(surfaceConfig({ workspaceSurface: false }));

  assert.deepEqual(reports, [{
    source: "workspaces-web.account-settings-invites",
    message: "Workspace surface is not configured.",
    severity: "error",
    channel: "banner"
  }]);
  assert.equal(path, "/account");
});

test("an accepted invitation whose workspace is on another origin says so where there is no page to send", async () => {
  const { reports, path } = await acceptFromAccountPage(surfaceConfig({ workspaceOrigin: "https://work.example.test" }));

  assert.deepEqual(reports, [{
    source: "workspaces-web.account-settings-invites",
    message: "Cross-origin navigation is unavailable in this environment.",
    severity: "error",
    channel: "banner"
  }]);
  assert.equal(path, "/account");
});
