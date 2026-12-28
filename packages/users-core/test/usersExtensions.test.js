import assert from "node:assert/strict";
import test from "node:test";
import { createUsersExtensions } from "../src/server/usersExtensions.js";

const contributor = (contributorId, order) => ({ contributorId, ...(order === undefined ? {} : { order }), async afterIdentityProfileSynced() {} });

test("profile sync contributors run by order, then in the order they registered", () => {
  const extensions = createUsersExtensions();
  assert.equal(extensions.registerProfileSyncLifecycleContributor(contributor("late", 10)), extensions);
  extensions
    .registerProfileSyncLifecycleContributor(contributor(" unordered "))
    .registerProfileSyncLifecycleContributor(contributor("early", -5))
    .registerProfileSyncLifecycleContributor(contributor("also-unordered", "first"));
  assert.deepEqual(extensions.diagnostics(), {
    sealed: false,
    profileSyncLifecycleContributorIds: ["also-unordered", "early", "late", "unordered"]
  });
  assert.deepEqual(
    extensions.profileSyncLifecycleContributors().map(({ contributorId, order }) => [contributorId, order]),
    [["early", -5], ["unordered", 0], ["also-unordered", 0], ["late", 10]]
  );
  assert.equal(extensions.diagnostics().sealed, true);
});

test("a malformed or duplicated contributor is refused, and so is any registration after sync starts", () => {
  const extensions = createUsersExtensions();
  const register = (value) => () => extensions.registerProfileSyncLifecycleContributor(value);
  for (const value of [null, "contributor", [contributor("in-array")]]) {
    assert.throws(register(value), { name: "TypeError", message: "Profile synchronization lifecycle contributor must be an object." });
  }
  assert.throws(register({ contributorId: "  ", afterIdentityProfileSynced() {} }), {
    name: "TypeError",
    message: "Profile synchronization lifecycle contributor requires contributorId."
  });
  assert.throws(register({ contributorId: "no-hook" }), {
    name: "TypeError",
    message: 'Profile synchronization lifecycle contributor "no-hook" requires afterIdentityProfileSynced().'
  });
  extensions.registerProfileSyncLifecycleContributor(contributor("audit"));
  assert.throws(register(contributor(" audit ")), {
    message: 'Profile synchronization lifecycle contributor "audit" is duplicated.'
  });

  extensions.profileSyncLifecycleContributors();
  assert.throws(register(contributor("too-late")), {
    message: "User extension registration is closed after profile synchronization starts."
  });
  assert.deepEqual(extensions.profileSyncLifecycleContributors().map(({ contributorId }) => contributorId), ["audit"]);
});
