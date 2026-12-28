import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { nextTick } from "vue";

// The reads, the route and the actions stand in for http-web's, shell-web's and this package's own, so the test sets
// the pages each list answers and sees what the invite form holds afterwards. `reads` holds each read by its suffix and
// `refreshes` each reload or refresh by its suffix; `granted` is the person's permissions, and `routeWorkspaceSlug` the
// workspace the route names.
const listUrl = import.meta.resolve("@jskit-ai/http-web/client/composables/useList");
const viewUrl = import.meta.resolve("@jskit-ai/http-web/client/composables/useView");
const accessUrl = import.meta.resolve("@jskit-ai/http-web/client/composables/useAccess");
const pathsUrl = import.meta.resolve("@jskit-ai/shell-web/client/navigation/usePaths");
const routeContextUrl = new URL("../src/client/composables/useWorkspaceRouteContext.js", import.meta.url).href;
const actionsUrl = new URL("../src/client/composables/useWorkspaceMembersActions.js", import.meta.url).href;
const vueUrl = import.meta.resolve("vue");

const readSource = (kind) =>
  [
    `import { reactive } from ${JSON.stringify(vueUrl)};`,
    "export const reads = globalThis.__workspaceMembersPageReads ||= {};",
    "export const refreshes = globalThis.__workspaceMembersPageRefreshes ||= [];",
    `export const ${kind} = ({ apiSuffix }) => (reads[apiSuffix] = reactive({`,
    "  record: null, pages: [], items: [], loadError: '', isLoading: false, isInitialLoading: false,",
    "  isRefetching: false, isFetching: false, hasMore: false, isLoadingMore: false,",
    "  async reload() { refreshes.push(apiSuffix); }, async refresh() { refreshes.push(apiSuffix); }, async loadMore() {}",
    "}));"
  ].join("\n");

const MOCKS = {
  [listUrl]: readSource("useList"),
  [viewUrl]: readSource("useView"),
  [accessUrl]: [
    `import { ref } from ${JSON.stringify(vueUrl)};`,
    "export const granted = { permissions: null };",
    "const has = (permission) => granted.permissions === null || granted.permissions.includes(permission);",
    "export const useAccess = () => ({",
    "  can: has, canAny: (permissions) => permissions.some(has), permissionsUnavailableError: ref('')",
    "});"
  ].join("\n"),
  [pathsUrl]: "export const usePaths = () => ({ api: (suffix) => `/api/w/team${suffix}` });",
  [routeContextUrl]: [
    `import { ref } from ${JSON.stringify(vueUrl)};`,
    "export const routeWorkspaceSlug = ref('team');",
    "export const useWorkspaceRouteContext = () => ({",
    "  route: { fullPath: '/w/team/members' }, currentSurfaceId: ref('app'), workspaceSlugFromRoute: routeWorkspaceSlug",
    "});"
  ].join("\n"),
  [actionsUrl]: [
    "const command = () => ({ isRunning: false });",
    "export const useWorkspaceMembersActions = () => ({",
    "  inviteCreateCommand: command(), revokeInviteCommand: command(), memberRoleCommand: command(),",
    "  memberRemoveCommand: command(), revokeInviteId: { value: '' }, removeMemberUserId: { value: '' },",
    "  updateRoleMemberUserId: { value: '' }, createdInviteUrl: { value: '' },",
    "  createdInviteDeliveryStatus: { value: '' }, isCopyingInviteLink: { value: false },",
    "  clearMessages() {}, clearProgress() {}, actions: {}",
    "});"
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
const { reads, refreshes } = await import(listUrl);
const { granted } = await import(accessUrl);
const { routeWorkspaceSlug } = await import(routeContextUrl);
const { useWorkspaceMembersPage } = await import("../src/client/composables/useWorkspaceMembersPage.js");
hooks.deregister();

function membersPage(members = []) {
  return {
    members,
    roleCatalog: {
      roles: [
        { id: "admin", label: "Admin", assignable: true },
        { id: "member", label: "Member", assignable: true }
      ],
      assignableRoleIds: ["admin", "member"],
      defaultInviteRole: "member"
    }
  };
}

test("a members or invites reload keeps the role the admin chose for the invitation", async () => {
  const { forms } = useWorkspaceMembersPage();

  reads["/members"].pages = [membersPage()];
  await nextTick();
  assert.equal(forms.invite.roleSid, "member", "The form starts on the catalogue's default invite role.");

  forms.invite.roleSid = "admin";
  reads["/members"].pages = [membersPage([{ userId: "4", roleSid: "member" }])];
  await nextTick();
  assert.equal(forms.invite.roleSid, "admin", "A members reload leaves the chosen role.");

  reads["/invites"].pages = [{ invites: [], roleCatalog: membersPage().roleCatalog }];
  await nextTick();
  assert.equal(forms.invite.roleSid, "admin", "An invites reload leaves the chosen role.");
});

test("the invite form follows the default invite role until the admin chooses one, and leaves a role that is gone", async () => {
  const { forms } = useWorkspaceMembersPage();

  const catalog = (assignableRoleIds, defaultInviteRole) => ({
    roleCatalog: { roles: [], assignableRoleIds, defaultInviteRole }
  });

  reads["/roles"].record = catalog(["viewer", "member"], "viewer");
  await nextTick();
  assert.equal(forms.invite.roleSid, "viewer");

  reads["/roles"].record = catalog(["viewer", "member"], "member");
  await nextTick();
  assert.equal(forms.invite.roleSid, "member", "An untouched form follows a changed default.");

  forms.invite.roleSid = "viewer";
  reads["/roles"].record = catalog(["member"], "member");
  await nextTick();
  assert.equal(forms.invite.roleSid, "member", "A chosen role that is no longer assignable falls back to the default.");
});

test("a members page whose route names no workspace says the slug is required and offers no retry", async (t) => {
  t.after(() => {
    routeWorkspaceSlug.value = "team";
  });
  routeWorkspaceSlug.value = "";
  const page = useWorkspaceMembersPage();

  assert.equal(page.loadError.value, "Workspace slug is required in the URL.");
  assert.equal(page.canRetryLoad.value, false);
  refreshes.length = 0;
  await page.refreshLoad();
  assert.deepEqual(refreshes, [], "Retry reads nothing.");
});

// What Retry reloads for each set of permissions: settings only for an inviter, roles for anyone who sees or invites
// members, and the member and invite lists only for whoever may see members.
const RETRY_READS = Object.freeze([
  {
    permissions: ["workspace.members.view"],
    reads: ["/members", "/invites", "/roles"]
  },
  {
    permissions: ["workspace.members.manage"],
    reads: ["/members", "/invites", "/roles"]
  },
  {
    permissions: ["workspace.members.invite"],
    reads: ["/roles", "/settings"]
  },
  {
    permissions: ["workspace.members.view", "workspace.members.invite"],
    reads: ["/invites", "/members", "/roles", "/settings"]
  },
  {
    permissions: [],
    reads: []
  }
]);

for (const { permissions, reads: expectedReads } of RETRY_READS) {
  test(`Retry with ${JSON.stringify(permissions)} reloads ${JSON.stringify(expectedReads)}`, async (t) => {
    t.after(() => {
      granted.permissions = null;
    });
    granted.permissions = permissions;
    const page = useWorkspaceMembersPage();
    assert.equal(page.canRetryLoad.value, true);

    refreshes.length = 0;
    await page.refreshLoad();

    assert.deepEqual([...refreshes].sort(), [...expectedReads].sort());
  });
}
