import assert from "node:assert/strict";
import test from "node:test";
import { toIsoString } from "@jskit-ai/database-runtime/shared";
import { resolveWorkspaceThemePalettes } from "@jskit-ai/workspaces-core/shared/settings";
import { createRepository } from "../src/server/workspaceSettings/workspaceSettingsRepository.js";

// What the repository sends to the workspace_settings handle. The handle here stores what it is sent as it is sent; how
// the real table stores it (colours in upper case, among others) is proved on migrated tables in
// repositories.integration.test.js ("workspace settings and invitation lifecycle preserve logical IDs ...").
const DEFAULT_WORKSPACE_THEME = resolveWorkspaceThemePalettes({});
const STORED_AT = toIsoString("2026-03-09 00:26:35.710");

// The workspace_settings handle, over one stored row, recording each call.
function createWorkspaceSettingsHandleStub(row = { id: "1", lightPrimaryColor: DEFAULT_WORKSPACE_THEME.light.color, invitesEnabled: true }) {
  const state = { queries: [], creates: [], patches: [], row };
  const workspaceSettings = {
    async query(spec) {
      state.queries.push(spec);
      const found = state.row && String(state.row.id) === String(spec.filters?.id);
      return { records: found ? [{ ...state.row }] : [], page: { size: 1, hasMore: false, next: null } };
    },
    async create(data, options) {
      assert.equal(options.returning, "none");
      state.creates.push(data);
      state.row = { ...data, createdAt: STORED_AT, updatedAt: STORED_AT };
      return null;
    },
    async patch(id, data, options) {
      assert.equal(options.returning, "none");
      state.patches.push([id, data]);
      state.row = { ...state.row, ...data };
      return null;
    }
  };
  return { workspaceSettings, state };
}

const repositoryOn = (workspaceSettings, defaultColorSettings = {}) => createRepository({
  defaultInvitesEnabled: true,
  defaultInvitesRequireSameEmail: false,
  defaultColorSettings,
  workspaceSettings
});

test("workspaceSettingsRepository.findByWorkspaceId reads one row by the workspace id, and nothing for an invalid id", async () => {
  const { workspaceSettings, state } = createWorkspaceSettingsHandleStub();
  const repository = repositoryOn(workspaceSettings);

  assert.deepEqual(await repository.findByWorkspaceId(" 1 "), state.row);
  assert.equal(await repository.findByWorkspaceId("2"), null);
  assert.deepEqual(state.queries, [
    { filters: { id: "1" }, page: { size: 1 } },
    { filters: { id: "2" }, page: { size: 1 } }
  ]);
  assert.equal(await repository.findByWorkspaceId("not-an-id"), null);
  assert.equal(state.queries.length, 2, "an invalid id reads nothing");
});

test("workspaceSettingsRepository.updateSettingsByWorkspaceId sends only the settings fields, stamped, and answers the row read again", async () => {
  const { workspaceSettings, state } = createWorkspaceSettingsHandleStub();
  const repository = repositoryOn(workspaceSettings);

  const before = Date.now();
  const updated = await repository.updateSettingsByWorkspaceId("1", {
    lightPrimaryColor: "#123abc",
    invitesEnabled: false,
    name: "not a setting"
  });

  assert.equal(state.creates.length, 0, "the row exists, so none is made");
  assert.equal(state.patches.length, 1);
  const [[id, { updatedAt, ...fields }]] = state.patches;
  assert.equal(id, "1");
  assert.deepEqual(fields, { lightPrimaryColor: "#123abc", invitesEnabled: false });
  assert.ok(Date.parse(updatedAt) >= before - 1000 && Date.parse(updatedAt) <= Date.now(), updatedAt);
  assert.deepEqual(updated, state.row);
  assert.equal(state.queries.length, 2, "read to ensure the row, and again after the patch");

  // A patch naming no setting sends nothing and answers the row.
  assert.deepEqual(await repository.updateSettingsByWorkspaceId("1", { name: "still not a setting" }), state.row);
  assert.equal(state.patches.length, 1);
});

test("workspaceSettingsRepository.ensureForWorkspaceId creates a missing row from the theme's defaults and answers it read again", async () => {
  const { workspaceSettings, state } = createWorkspaceSettingsHandleStub(null);
  const repository = repositoryOn(workspaceSettings);

  const record = await repository.ensureForWorkspaceId("5");

  assert.deepEqual(state.creates, [{
    id: "5",
    lightPrimaryColor: DEFAULT_WORKSPACE_THEME.light.color,
    lightSecondaryColor: DEFAULT_WORKSPACE_THEME.light.secondaryColor,
    lightSurfaceColor: DEFAULT_WORKSPACE_THEME.light.surfaceColor,
    lightSurfaceVariantColor: DEFAULT_WORKSPACE_THEME.light.surfaceVariantColor,
    darkPrimaryColor: DEFAULT_WORKSPACE_THEME.dark.color,
    darkSecondaryColor: DEFAULT_WORKSPACE_THEME.dark.secondaryColor,
    darkSurfaceColor: DEFAULT_WORKSPACE_THEME.dark.surfaceColor,
    darkSurfaceVariantColor: DEFAULT_WORKSPACE_THEME.dark.surfaceVariantColor,
    invitesEnabled: true,
    invitesRequireSameEmail: false
  }]);
  assert.deepEqual(record, state.row);
  assert.equal(state.queries.length, 2, "read, then read again after the create");

  // An existing row is answered as it is, and nothing is created.
  assert.deepEqual(await repository.ensureForWorkspaceId("5"), state.row);
  assert.equal(state.creates.length, 1);
});

test("workspaceSettingsRepository.ensureForWorkspaceId starts new workspaces from the app's default colors", async () => {
  const { workspaceSettings, state } = createWorkspaceSettingsHandleStub(null);
  const repository = repositoryOn(workspaceSettings, {
    lightPrimaryColor: "#1C1C1C",
    darkPrimaryColor: "#F5F5F5"
  });

  await repository.ensureForWorkspaceId("5");

  assert.equal(state.creates[0].lightPrimaryColor, "#1C1C1C");
  assert.equal(state.creates[0].darkPrimaryColor, "#F5F5F5");
  assert.equal(state.creates[0].lightSecondaryColor, DEFAULT_WORKSPACE_THEME.light.secondaryColor);
  assert.equal(state.creates[0].darkSurfaceColor, DEFAULT_WORKSPACE_THEME.dark.surfaceColor);
});
