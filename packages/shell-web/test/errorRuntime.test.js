import assert from "node:assert/strict";
import test from "node:test";
import { createDefaultErrorPolicy } from "../src/client/error/policy.js";
import { createErrorRuntime } from "../src/client/error/runtime.js";
import { createDefaultMaterialErrorPresenters } from "../src/client/error/presenters.js";
import { createErrorPresentationStore } from "../src/client/error/store.js";
import { silentLogger } from "@jskit-ai/kernel/shared/support/silentLogger";

function createPresenter(id, {
  channels = ["snackbar", "banner", "dialog"],
  calls = []
} = {}) {
  const supported = new Set(channels);
  return Object.freeze({
    id,
    supports(channel = "") {
      return supported.has(String(channel || "").trim().toLowerCase());
    },
    present(payload = {}) {
      calls.push({
        presenterId: id,
        payload
      });
      return `${id}-${calls.length}`;
    },
    dismiss() {
      return 0;
    }
  });
}

test("default error policy maps intent to presentation instead of status alone", () => {
  const policy = createDefaultErrorPolicy();

  assert.equal(policy({ intent: "resource-load", message: "Load failed" }).channel, "silent");
  assert.equal(policy({ intent: "action-feedback", message: "Save failed" }).channel, "snackbar");
  assert.equal(policy({ intent: "app-recoverable", message: "Offline" }).channel, "banner");
  assert.equal(policy({ intent: "blocking", message: "Fatal" }).channel, "dialog");
  assert.equal(policy({ blocking: true, message: "Fatal" }).channel, "dialog");
  assert.equal(policy({ status: 500, message: "Server failed" }).channel, "snackbar");
  assert.equal(
    policy({ intent: "resource-load", channel: "banner", message: "Load failed" }).channel,
    "banner"
  );
});

test("error runtime treats resource load errors as silent by default", () => {
  const calls = [];
  const runtime = createErrorRuntime({
    presenters: [
      createPresenter("module.presenter", { calls })
    ],
    moduleDefaultPresenterId: "module.presenter",
    logger: silentLogger
  });

  const result = runtime.report({
    kind: "resource-load",
    message: "Unable to load records.",
    status: 500,
    action: {
      label: "Retry",
      handler() {}
    }
  });

  assert.equal(result.skipped, true);
  assert.equal(result.reason, "silent");
  assert.equal(result.event.intent, "resource-load");
  assert.equal(result.decision.channel, "silent");
  assert.equal(calls.length, 0);
});

test("error runtime prefers policy presenter over app and module defaults", () => {
  const calls = [];
  const runtime = createErrorRuntime({
    presenters: [
      createPresenter("module.presenter", { calls }),
      createPresenter("app.presenter", { calls }),
      createPresenter("policy.presenter", { calls })
    ],
    moduleDefaultPresenterId: "module.presenter",
    logger: silentLogger
  });

  runtime.configure({
    defaultPresenterId: "app.presenter",
    policy: () => ({
      channel: "dialog",
      presenterId: "policy.presenter",
      message: "Policy override"
    })
  });

  const result = runtime.report({
    source: "test.runtime",
    message: "failure"
  });

  assert.equal(result.decision.presenterId, "policy.presenter");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].presenterId, "policy.presenter");
});

test("error runtime uses app default presenter when policy omits presenter", () => {
  const calls = [];
  const runtime = createErrorRuntime({
    presenters: [
      createPresenter("module.presenter", { calls }),
      createPresenter("app.presenter", { calls })
    ],
    moduleDefaultPresenterId: "module.presenter",
    logger: silentLogger
  });

  runtime.configure({
    defaultPresenterId: "app.presenter",
    policy: () => ({
      channel: "banner",
      message: "App default"
    })
  });

  const result = runtime.report({
    source: "test.runtime",
    message: "failure"
  });

  assert.equal(result.decision.presenterId, "app.presenter");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].presenterId, "app.presenter");
});

test("error runtime falls back to module default presenter", () => {
  const calls = [];
  const runtime = createErrorRuntime({
    presenters: [
      createPresenter("module.presenter", { calls })
    ],
    moduleDefaultPresenterId: "module.presenter",
    policy: () => ({
      channel: "snackbar",
      message: "Module default"
    }),
    logger: silentLogger
  });

  const result = runtime.report({
    source: "test.runtime",
    message: "failure"
  });

  assert.equal(result.decision.presenterId, "module.presenter");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].presenterId, "module.presenter");
});

test("error runtime fails fast when module default presenter is unresolved", () => {
  assert.throws(
    () =>
      createErrorRuntime({
        presenters: [createPresenter("registered.presenter")],
        moduleDefaultPresenterId: "missing.presenter",
        logger: silentLogger
      }),
    /Module default error presenter "missing.presenter" is not registered/,
  );
});

test("error runtime fails fast when app default presenter is unresolved", () => {
  const runtime = createErrorRuntime({
    presenters: [createPresenter("module.presenter")],
    moduleDefaultPresenterId: "module.presenter",
    logger: silentLogger
  });

  assert.throws(
    () => runtime.setAppDefaultPresenterId("missing.presenter"),
    /App default error presenter "missing.presenter" is not registered/,
  );
});

test("error runtime throws when policy presenter is unknown", () => {
  const runtime = createErrorRuntime({
    presenters: [createPresenter("module.presenter")],
    moduleDefaultPresenterId: "module.presenter",
    policy: () => ({
      channel: "dialog",
      presenterId: "missing.presenter",
      message: "failure"
    }),
    logger: silentLogger
  });

  assert.throws(
    () => runtime.report({ source: "test.runtime", message: "failure" }),
    /Policy-selected error presenter "missing.presenter" is not registered/,
  );
});

test("error runtime falls back to a channel-compatible presenter when default presenter does not support channel", () => {
  const runtime = createErrorRuntime({
    presenters: [
      createPresenter("module.presenter"),
      createPresenter("app.presenter", { channels: ["banner"] })
    ],
    moduleDefaultPresenterId: "module.presenter",
    logger: silentLogger
  });

  runtime.configure({
    defaultPresenterId: "app.presenter",
    policy: () => ({
      channel: "dialog",
      message: "unsupported channel"
    })
  });

  const result = runtime.report({ source: "test.runtime", message: "failure" });
  assert.equal(result.decision.presenterId, "module.presenter");
});

test("error runtime throws when no presenter supports channel", () => {
  const runtime = createErrorRuntime({
    presenters: [
      createPresenter("module.presenter", { channels: ["snackbar"] }),
      createPresenter("app.presenter", { channels: ["banner"] })
    ],
    moduleDefaultPresenterId: "module.presenter",
    logger: silentLogger
  });

  runtime.configure({
    defaultPresenterId: "app.presenter",
    policy: () => ({
      channel: "dialog",
      message: "unsupported channel"
    })
  });

  assert.throws(
    () => runtime.report({ source: "test.runtime", message: "failure" }),
    /No error presenter supports channel "dialog"/,
  );
});

test("error runtime honours an explicit persist on any channel and defaults by channel otherwise", () => {
  const store = createErrorPresentationStore({ now: () => 1000 });
  const runtime = createErrorRuntime({
    presenters: createDefaultMaterialErrorPresenters({ store }),
    moduleDefaultPresenterId: "material.snackbar",
    logger: silentLogger
  });

  const persistentSnackbar = runtime.report({ message: "Keep me", channel: "snackbar", persist: true });
  const transientSnackbar = runtime.report({ message: "Drop me", channel: "snackbar" });
  const defaultBanner = runtime.report({ message: "Offline", intent: "app-recoverable" });
  const transientDialog = runtime.report({ message: "Heads up", channel: "dialog", persist: false });

  assert.equal(persistentSnackbar.decision.persist, true);
  assert.equal(transientSnackbar.decision.persist, false);
  assert.equal(defaultBanner.decision.persist, true);
  assert.equal(transientDialog.decision.persist, false);
  const { channels } = store.getState();
  assert.deepEqual(channels.snackbar.map((entry) => [entry.message, entry.persist]), [["Keep me", true], ["Drop me", false]]);
  assert.deepEqual(channels.banner.map((entry) => [entry.message, entry.persist]), [["Offline", true]]);
  assert.deepEqual(channels.dialog.map((entry) => [entry.message, entry.persist]), [["Heads up", false]]);
});

test("default error policy decides only channel and severity", () => {
  const policy = createDefaultErrorPolicy({ defaultSeverity: "warning" });

  assert.deepEqual(policy({ message: "Saved?", action: { label: "Retry" } }), { channel: "snackbar", severity: "warning" });
});

test("error runtime forgets a dedupe key once its window has passed, so the keys it keeps follow the live errors", (t) => {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const calls = [];
  const runtime = createErrorRuntime({
    presenters: [createPresenter("module.presenter", { calls })],
    moduleDefaultPresenterId: "module.presenter",
    logger: silentLogger
  });

  for (let index = 0; index < 1000; index += 1) {
    runtime.report({ message: "Load failed", channel: "snackbar", dedupeKey: `query.${index}`, dedupeWindowMs: 2000 });
  }
  assert.equal(runtime.getSnapshot().dedupeKeyCount, 1000);
  assert.equal(
    runtime.report({ message: "Load failed", channel: "snackbar", dedupeKey: "query.7", dedupeWindowMs: 2000 }).reason,
    "dedupe",
    "within its window a key still dedupes"
  );

  now += 2000;
  runtime.report({ message: "Load failed", channel: "snackbar", dedupeKey: "query.next", dedupeWindowMs: 2000 });
  assert.equal(runtime.getSnapshot().dedupeKeyCount, 1);
  assert.equal(calls.length, 1001);
});

test("error runtime refuses a presenter it already has, one without an id, and a policy that is not a function", () => {
  const runtime = createErrorRuntime({
    presenters: [createPresenter("module.presenter")],
    moduleDefaultPresenterId: "module.presenter",
    logger: silentLogger
  });

  assert.throws(() => runtime.registerPresenter(createPresenter("module.presenter")), {
    message: 'Error presenter "module.presenter" is already registered.'
  });
  assert.throws(() => runtime.registerPresenter(createPresenter("  ")), { message: "Error presenter requires id." });
  assert.throws(() => runtime.setPolicy({ channel: "banner" }), {
    name: "TypeError",
    message: "Error policy must be a function."
  });
  assert.deepEqual(runtime.getSnapshot().presenterIds, ["module.presenter"]);
});

test("error runtime logs a policy that throws, then throws its error to the reporter", () => {
  const logged = [];
  const failure = new Error("policy broke");
  const runtime = createErrorRuntime({
    presenters: [createPresenter("module.presenter")],
    moduleDefaultPresenterId: "module.presenter",
    policy: () => {
      throw failure;
    },
    logger: { ...silentLogger, error: (fields, message) => logged.push({ fields, message }) }
  });

  assert.throws(() => runtime.report({ source: "test.runtime", message: "failure" }), (error) => error === failure);
  assert.deepEqual(logged, [{
    fields: { source: "test.runtime", error: "policy broke" },
    message: "Error policy threw while evaluating error event."
  }]);
});

test("error runtime dismisses through the named presenter only, or through every presenter without one", () => {
  const store = createErrorPresentationStore({ now: () => 1000 });
  const runtime = createErrorRuntime({
    presenters: createDefaultMaterialErrorPresenters({ store }),
    moduleDefaultPresenterId: "material.snackbar",
    logger: silentLogger
  });
  const first = runtime.report({ message: "One", channel: "snackbar" });
  runtime.report({ message: "Two", channel: "snackbar" });
  const banner = runtime.report({ message: "Offline", channel: "banner" });

  assert.equal(runtime.dismiss(banner.presentationId, { presenterId: "material.snackbar" }), 0);
  assert.equal(runtime.dismiss(first.presentationId, { presenterId: "material.unknown" }), 0);
  assert.equal(runtime.dismiss(first.presentationId, { presenterId: "material.snackbar" }), 1);
  assert.deepEqual(store.getState().channels.snackbar.map((entry) => entry.message), ["Two"]);

  assert.equal(runtime.dismiss(""), 2);
  const { channels } = store.getState();
  assert.deepEqual([channels.snackbar.length, channels.banner.length, channels.dialog.length], [0, 0, 0]);
});

// A form's field refusal shows beside its field; the snackbar does not say it again. The field errors come with the
// error the reporter passes as its cause (a server's details.fieldErrors, or a client check's fieldErrors).
test("error runtime keeps out of the snackbar a refusal whose every field error the screen shows on its field", () => {
  const calls = [];
  const runtime = createErrorRuntime({
    presenters: [createPresenter("module.presenter", { calls })],
    moduleDefaultPresenterId: "module.presenter",
    logger: silentLogger
  });
  const refusal = (fieldErrors) => Object.assign(new Error("Validation failed."), { status: 422, details: { fieldErrors } });

  const shown = runtime.report({
    source: "test.form",
    message: "Validation failed.",
    cause: refusal({ email: "Email is already taken." }),
    intent: "action-feedback",
    fieldsShown: ["email", "name"]
  });
  assert.equal(shown.skipped, true);
  assert.equal(shown.reason, "shown-on-fields");
  assert.deepEqual(shown.event.fieldErrors, { email: "Email is already taken." });
  assert.deepEqual(shown.event.fieldsShown, ["email", "name"]);
  assert.equal(calls.length, 0);

  // A client check's failure carries its field errors at its top.
  const checked = runtime.report({
    message: "Validation failed.",
    cause: { fieldErrors: { name: "Name is required." } },
    intent: "action-feedback",
    fieldsShown: ["name"]
  });
  assert.equal(checked.reason, "shown-on-fields");
  assert.equal(calls.length, 0);

  // A field error the screen does not show, a refusal reported without the fields shown, and one sent to a banner
  // on purpose all still show.
  for (const event of [
    { cause: refusal({ email: "Email is already taken.", plan: "Choose a plan." }), fieldsShown: ["email"] },
    { cause: refusal({ email: "Email is already taken." }) },
    { cause: refusal({ email: "Email is already taken." }), fieldsShown: ["email"], channel: "banner" }
  ]) {
    const result = runtime.report({ message: "Validation failed.", intent: "action-feedback", ...event });
    assert.equal(result.skipped, false, JSON.stringify(event));
  }
  assert.equal(calls.length, 3);
});
