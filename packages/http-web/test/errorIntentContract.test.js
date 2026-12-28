import assert from "node:assert/strict";
import test from "node:test";
import { createApp, effectScope, ref } from "vue";
import { SHELL_WEB_ERROR_RUNTIME_KEY } from "@jskit-ai/shell-web/client/error";
import { setupOperationErrorReporting } from "../src/client/composables/runtime/operationUiHelpers.js";
import { useUiFeedback } from "../src/client/composables/runtime/useUiFeedback.js";

// What http-web reports to the shell, with no channel of its own: the shell's error policy picks where each shows.
function reportingToShell(t, setup) {
  const reports = [];
  const app = createApp({ render: () => null });
  app.provide(SHELL_WEB_ERROR_RUNTIME_KEY, {
    report(event) {
      reports.push(event);
      return { presentationId: `presentation-${reports.length}` };
    },
    dismiss() {}
  });
  const scope = effectScope();
  t.after(() => scope.stop());
  const result = app.runWithContext(() => scope.run(setup));
  return { reports, result };
}

test("http-web reports load errors as local resource-load intent by default", (t) => {
  const { reports } = reportingToShell(t, () => setupOperationErrorReporting({
    source: "crud.books.view",
    loadError: ref("Unable to load book."),
    notFoundError: ref("Record not found.")
  }));

  assert.deepEqual(reports.map(({ message, intent, channel, severity }) => ({ message, intent, channel, severity })), [
    { message: "Unable to load book.", intent: "resource-load", channel: "", severity: "error" },
    { message: "Record not found.", intent: "resource-load", channel: "", severity: "warning" }
  ]);
});

test("http-web action feedback lets shell policy choose snackbar presentation", (t) => {
  const { reports, result: feedback } = reportingToShell(t, () => useUiFeedback({ source: "crud.books.save" }));

  feedback.success("Saved.");
  feedback.error(new Error("Unable to save."));

  assert.deepEqual(reports.map(({ message, intent, channel, severity }) => ({ message, intent, channel, severity })), [
    { message: "Saved.", intent: "action-feedback", channel: "", severity: "success" },
    { message: "Unable to save.", intent: "action-feedback", channel: "", severity: "error" }
  ]);
});
