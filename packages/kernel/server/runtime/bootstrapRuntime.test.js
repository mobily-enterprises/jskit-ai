import assert from "node:assert/strict";
import test from "node:test";
import { createBootstrapRuntime } from "./bootstrapRuntime.js";

test("bootstrap contributors run by order, then in registration order, each seeing the payload so far", async () => {
  const bootstrap = createBootstrapRuntime();
  const seen = [];
  const contributor = (id, order, fields) => ({
    id,
    order,
    contribute({ payload, query }) {
      seen.push({ id, payload, query });
      return fields;
    }
  });
  bootstrap
    .register(contributor("late", 10, { late: true }))
    .register(contributor("first-zero", undefined, { zero: 1 }))
    .register(contributor("early", -5, { early: true, zero: 0 }))
    .register(contributor("second-zero", 0, { zero: 2 }));

  const payload = await bootstrap.resolve({ query: { tab: "home" } });

  assert.deepEqual(payload, { early: true, zero: 2, late: true });
  assert.deepEqual(seen, [
    { id: "early", payload: {}, query: { tab: "home" } },
    { id: "first-zero", payload: { early: true, zero: 0 }, query: { tab: "home" } },
    { id: "second-zero", payload: { early: true, zero: 1 }, query: { tab: "home" } },
    { id: "late", payload: { early: true, zero: 2 }, query: { tab: "home" } }
  ]);
});

test("a contribution that is not a record adds nothing", async () => {
  const bootstrap = createBootstrapRuntime();
  bootstrap.register({ id: "kept", contribute: () => ({ kept: true }) });
  for (const [id, contribution] of [["none", undefined], ["text", "text"], ["list", ["a"]], ["async-null", Promise.resolve(null)]]) {
    bootstrap.register({ id, contribute: () => contribution });
  }
  bootstrap.register({ id: "async", contribute: async () => ({ later: 1 }) });

  assert.deepEqual(await bootstrap.resolve(), { kept: true, later: 1 });
});

test("bootstrap registration closes once the first payload is resolved", async () => {
  const bootstrap = createBootstrapRuntime();
  bootstrap.register({ id: "one", contribute: () => ({ one: 1 }) });
  assert.deepEqual(bootstrap.diagnostics(), { sealed: false, contributorIds: ["one"] });

  await bootstrap.resolve();

  assert.deepEqual(bootstrap.diagnostics(), { sealed: true, contributorIds: ["one"] });
  assert.throws(() => bootstrap.register({ id: "two", contribute: () => ({}) }), {
    name: "Error",
    message: "Bootstrap registration is closed after the first payload is resolved."
  });
});

test("bootstrap registration refuses a missing id, a missing contribute() and a duplicate id", () => {
  const bootstrap = createBootstrapRuntime();
  bootstrap.register({ id: "session", contribute: () => ({}) });
  for (const [contributor, name, message] of [
    [undefined, "TypeError", "Bootstrap contributor id is required."],
    [{ id: "  ", contribute: () => ({}) }, "TypeError", "Bootstrap contributor id is required."],
    [{ id: "theme" }, "TypeError", 'Bootstrap contributor "theme" requires contribute().'],
    [{ id: "theme", contribute: { theme: "dark" } }, "TypeError", 'Bootstrap contributor "theme" requires contribute().'],
    [{ id: " session ", contribute: () => ({}) }, "Error", 'Bootstrap contributor "session" is duplicated.']
  ]) {
    assert.throws(() => bootstrap.register(contributor), { name, message });
  }
  assert.deepEqual(bootstrap.diagnostics().contributorIds, ["session"]);
});
