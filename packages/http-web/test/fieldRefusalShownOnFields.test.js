import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { createSSRApp, h, reactive } from "vue";
import { renderToString } from "vue/server-renderer";
import { createMemoryHistory, createRouter } from "vue-router";
import { SHELL_WEB_ERROR_RUNTIME_KEY } from "@jskit-ai/shell-web/client/error";
import { silentLogger } from "@jskit-ai/kernel/shared/support/silentLogger";
import { createErrorRuntime } from "../../shell-web/src/client/error/runtime.js";
import { useAddEdit } from "../src/client/composables/records/useAddEdit.js";
import { useCrudAddEdit } from "../src/client/composables/records/useCrudAddEdit.js";
import { useCommand } from "../src/client/composables/useCommand.js";

// A server that refuses every write with a 422 carrying `fieldErrors`, as a refusal's details.
function refusingClient(fieldErrors) {
  return {
    async request() {
      throw Object.assign(new Error("Validation failed."), { status: 422, details: { fieldErrors } });
    }
  };
}

// Mounts one form runtime on `path`, under shell-web's real error runtime, and answers it with what the runtime was
// asked to report (each report's event and whether the shell skipped it) and what the snackbar presented. A refusal
// reports as `action-feedback`; a page with no placement context also reports its permissions as a silent load notice.
async function mountUnderShell(path, useRuntime) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/contacts/:contactId/notes/new", component: { render: () => h("div") } },
      { path: "/contacts/:recordId/edit", component: { render: () => h("div") } },
      { path: "/contacts/new", component: { render: () => h("div") } }
    ]
  });
  await router.push(path);
  await router.isReady();

  const presented = [];
  const errorRuntime = createErrorRuntime({
    presenters: [{
      id: "test.snackbar",
      supports: () => true,
      present(payload) {
        presented.push(payload);
        return `test.snackbar-${presented.length}`;
      },
      dismiss: () => 0
    }],
    moduleDefaultPresenterId: "test.snackbar",
    logger: silentLogger
  });
  const results = [];
  let runtime = null;
  const app = createSSRApp({
    setup() {
      runtime = useRuntime();
      return () => h("div");
    }
  });
  app.use(router);
  app.use(VueQueryPlugin, { queryClient: new QueryClient() });
  app.provide(SHELL_WEB_ERROR_RUNTIME_KEY, {
    report(event) {
      const result = errorRuntime.report(event);
      results.push(result);
      return result;
    },
    dismiss: errorRuntime.dismiss
  });
  await renderToString(app);
  return { runtime, results, presented };
}

// Before, useCrudAddEdit counted every form field as shown, also one filled from the route (`routeParamKey`) that the
// screen's #fields slot does not draw, so the shell kept a refusal of that field out of the snackbar and the person saw
// it nowhere.
test("useCrudAddEdit: a refusal of a field filled from the route is not claimed as shown, so the snackbar shows it", async () => {
  const { runtime, results, presented } = await mountUnderShell("/contacts/12/notes/new", () => useCrudAddEdit({
    resource: { apiAccess: "public" },
    formFields: [{ key: "contactId", routeParamKey: "contactId" }, { key: "name" }],
    addEditOptions: {
      apiSuffix: "/contacts/12/notes",
      ownershipFilter: "public",
      queryKeyFactory: () => ["notes", "new"],
      readEnabled: false,
      writeMethod: "POST",
      client: refusingClient({ contactId: "Contact not found." })
    }
  }));
  assert.equal(runtime.form.contactId, "12");

  await runtime.addEdit.submit();

  const refusals = results.filter((result) => result.event.intent === "action-feedback");
  assert.equal(refusals.length, 1);
  assert.deepEqual(refusals[0].event.fieldErrors, { contactId: "Contact not found." });
  assert.ok(!refusals[0].event.fieldsShown.includes("contactId"), "The route-bound field is not claimed as shown.");
  assert.equal(refusals[0].skipped, false, "The shell reports the refusal.");
  assert.equal(presented.length, 1);
  assert.equal(runtime.addEdit.fieldErrors.contactId, "Contact not found.", "The form still holds the field's error.");
});

// The shell keeps a refusal out of the snackbar only when the form's feedback names the fields that show it: these fail
// if useAddEdit or useCommand stop passing their field bag to useUiFeedback, which then names none.
test("useAddEdit and useCommand report the fields that show a refusal, so the snackbar does not repeat it", async () => {
  const fieldErrors = { name: "Name is required." };

  const form = await mountUnderShell("/contacts/new", () => useAddEdit({
    apiSuffix: "/contacts",
    ownershipFilter: "public",
    queryKeyFactory: () => ["contacts", "new"],
    readEnabled: false,
    writeMethod: "POST",
    client: refusingClient(fieldErrors),
    fieldErrorKeys: ["name", "email"],
    model: reactive({ name: "", email: "" }),
    buildRawPayload: (model) => ({ ...model })
  }));
  await form.runtime.submit();

  const command = await mountUnderShell("/contacts/new", () => useCommand({
    access: "always",
    apiSuffix: "/contacts/invite",
    ownershipFilter: "public",
    client: refusingClient(fieldErrors),
    fieldErrorKeys: ["name", "email"],
    model: reactive({ name: "", email: "" }),
    buildRawPayload: (model) => ({ ...model })
  }));
  await assert.rejects(command.runtime.run(), (error) => error.status === 422);

  for (const [name, mounted] of Object.entries({ useAddEdit: form, useCommand: command })) {
    const refusals = mounted.results.filter((result) => result.event.intent === "action-feedback");
    assert.equal(refusals.length, 1, name);
    assert.deepEqual(refusals[0].event.fieldsShown, ["name"], `${name} names the field that shows the refusal.`);
    assert.equal(refusals[0].reason, "shown-on-fields", name);
    assert.deepEqual(mounted.presented, [], `${name}: the snackbar does not repeat it.`);
  }
});
