import assert from "node:assert/strict";
import test from "node:test";
import {
  ACCOUNT_SETTINGS_SECTION_TARGET,
  normalizeAccountSettingsSectionEntry,
  resolveAccountSettingsSections
} from "../src/client/account-settings/sections.js";

test("account settings sections use the standard placement target", () => {
  assert.equal(ACCOUNT_SETTINGS_SECTION_TARGET, "account-settings:sections");
});

test("resolveAccountSettingsSections normalizes, deduplicates, and sorts placement-backed account section entries", () => {
  const SectionA = {};
  const SectionB = {};

  const resolved = resolveAccountSettingsSections([
    {
      id: "users.profile.duplicate",
      order: 999,
      component: SectionA,
      props: {
        value: "profile",
        title: "Profile duplicate"
      }
    },
    {
      id: "workspaces.invites",
      order: 400,
      component: SectionA,
      props: {
        value: "invites",
        title: "Invites"
      }
    },
    {
      id: "invalid.missing-component",
      order: 250,
      props: {
        value: "broken",
        title: "Broken missing component"
      }
    },
    {
      id: "users.profile",
      order: 100,
      component: SectionB,
      props: {
        value: "profile",
        title: "Profile",
        usesSharedRuntime: true
      }
    },
    {
      id: "security.section",
      order: 350,
      component: SectionB,
      props: {
        value: "security",
        title: "Security",
        usesSharedRuntime: true
      }
    },
    {
      id: "workspaces.invites.duplicate",
      order: 100,
      component: SectionB,
      props: {
        value: "invites",
        title: "Second duplicate"
      }
    }
  ]);

  assert.deepEqual(
    resolved.map((entry) => ({
      value: entry.value,
      title: entry.title,
      order: entry.order,
      usesSharedRuntime: entry.usesSharedRuntime
    })),
    [
      { value: "invites", title: "Second duplicate", order: 100, usesSharedRuntime: false },
      { value: "profile", title: "Profile", order: 100, usesSharedRuntime: true },
      { value: "security", title: "Security", order: 350, usesSharedRuntime: true },
    ]
  );
});

test("normalizeAccountSettingsSectionEntry rejects malformed placement entries", () => {
  assert.equal(normalizeAccountSettingsSectionEntry(null), null);
  assert.equal(normalizeAccountSettingsSectionEntry({}), null);
  assert.equal(
    normalizeAccountSettingsSectionEntry({
      component: {},
      props: {
        value: "",
        title: "Broken"
      }
    }),
    null
  );
});

test("normalizeAccountSettingsSectionEntry keeps a message-key title for the host to translate", () => {
  const entry = normalizeAccountSettingsSectionEntry({
    component: {},
    props: {
      value: "billing",
      title: { key: "app.settings.billing", fallback: "Billing" }
    }
  });
  assert.deepEqual(entry.title, { key: "app.settings.billing", fallback: "Billing" });
  assert.equal(
    normalizeAccountSettingsSectionEntry({ component: {}, props: { value: "billing", title: {} } }),
    null
  );
});

test("each section has its icon: the placement's own, else users-web's for its own sections, else a settings icon", () => {
  const section = (value, icon) => ({ component: {}, props: { value, title: value, ...(icon === undefined ? {} : { icon }) } });
  const resolved = resolveAccountSettingsSections([
    section("profile"),
    section("preferences"),
    section("notifications"),
    section("push"),
    section("sign-in-methods"),
    section("delete-account"),
    section("billing"),
    section("invites", "$mail"),
    section("security", "  $lock  ")
  ]);
  assert.deepEqual(Object.fromEntries(resolved.map((entry) => [entry.value, entry.icon])), {
    profile: "$person",
    preferences: "$tune",
    notifications: "$notifications",
    push: "$notifications",
    "sign-in-methods": "$key",
    "delete-account": "$delete",
    billing: "$settings",
    invites: "$mail",
    security: "$lock"
  });
});

test("a placement's own icon wins over users-web's for its own section", () => {
  const entry = normalizeAccountSettingsSectionEntry({
    component: {},
    props: { value: "profile", title: "Profile", icon: "$accountCircle" }
  });
  assert.equal(entry.icon, "$accountCircle");
});

// A section's line under its title in the list says what it holds: the placement's own (plain text, a message key or
// { key, fallback }), else users-web's for its own sections, else none.
test("each section has its one-line summary: the placement's own, else users-web's for its own sections, else none", () => {
  const section = (value, summary) => ({
    component: {},
    props: { value, title: value, ...(summary === undefined ? {} : { summary }) }
  });
  const resolved = resolveAccountSettingsSections([
    section("profile"),
    section("preferences"),
    section("notifications"),
    section("push"),
    section("sign-in-methods"),
    section("delete-account"),
    section("billing"),
    section("invites", "  People you invited  "),
    section("security", { key: "app.settings.security.summary", fallback: "Two-step sign-in" })
  ]);
  assert.deepEqual(Object.fromEntries(resolved.map((entry) => [entry.value, entry.summary])), {
    profile: "jskit.users.accountSettings.summary.profile",
    preferences: "jskit.users.accountSettings.summary.preferences",
    notifications: "jskit.users.accountSettings.summary.notifications",
    push: "jskit.users.accountSettings.summary.push",
    "sign-in-methods": "jskit.users.accountSettings.summary.signInMethods",
    "delete-account": "jskit.users.accountSettings.summary.deleteAccount",
    billing: "",
    invites: "People you invited",
    security: { key: "app.settings.security.summary", fallback: "Two-step sign-in" }
  });
});

test("a placement's own props are kept for its section, apart from those the account settings use themselves", () => {
  const [section] = resolveAccountSettingsSections([
    { id: "users.web.account.delete", component: {}, props: { value: "delete-account", title: "Delete account", icon: "$delete", summary: "Gone", usesSharedRuntime: false, storeSubscriptions: false } }
  ]);
  assert.deepEqual(section.props, { storeSubscriptions: false });
});

test("users-web's Security section, placed without an icon or a summary, has the lock icon and its own summary", () => {
  const [section] = resolveAccountSettingsSections([{ component: {}, props: { value: "security", title: "Security" } }]);
  assert.equal(section.icon, "$lock");
  assert.equal(section.summary, "jskit.users.accountSettings.summary.security");
});
