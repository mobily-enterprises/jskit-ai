import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { computed, createSSRApp, effectScope, h, reactive, ref } from "vue";
import { useAddEditCore } from "../src/client/composables/runtime/useAddEditCore.js";
import { useFieldErrorBag } from "../src/client/composables/runtime/useFieldErrorBag.js";

// A product form whose save answers `saved`, keyed by its status; `options` add to or replace what useAddEditCore is
// given. Answers the runtime, its model, its query client and what its feedback reported.
function productForm(t, { saved = { id: 42, status: "published" }, ...options } = {}) {
  const queryClient = new QueryClient();
  const model = reactive({ status: "draft" });
  const reports = [];
  const app = createSSRApp({ render: () => h("div") });
  app.use(VueQueryPlugin, { queryClient });
  const scope = effectScope();
  t.after(() => {
    scope.stop();
    queryClient.clear();
  });
  const runtime = app.runWithContext(() => scope.run(() => useAddEditCore({
    model,
    resource: {
      isSaving: ref(false),
      query: { isPending: ref(false) },
      data: ref(null),
      async save() {
        return saved;
      }
    },
    queryKey: computed(() => ["products", model.status]),
    canSave: ref(true),
    fieldBag: useFieldErrorBag(["status"]),
    feedback: {
      clear() {},
      success(message) {
        reports.push({ type: "success", message });
      },
      warning(message) {
        reports.push({ type: "warning", message });
      },
      error(_error, message) {
        reports.push({ type: "error", message });
      }
    },
    mapLoadedToModel(target = {}, loaded = {}) {
      target.status = loaded.status;
    },
    ...options
  })));
  return { runtime, model, queryClient, reports };
}

test("useAddEditCore writes saved payloads to the submit-time query key", async (t) => {
  const { runtime, model, queryClient } = productForm(t);

  await runtime.submit();

  assert.equal(model.status, "published");
  assert.deepEqual(queryClient.getQueryData(["products", "draft"]), { id: 42, status: "published" });
  assert.equal(queryClient.getQueryData(["products", "published"]), undefined);
});

test("useAddEditCore snapshots the cache key after payload normalization", async (t) => {
  const { runtime, model, queryClient } = productForm(t, {
    buildRawPayload() {
      model.status = "normalized";
      return {};
    }
  });

  await runtime.submit();

  assert.equal(runtime.validationAttempted.value, true);
  assert.deepEqual(runtime.validationErrors.value, {});
  assert.equal(model.status, "published");
  assert.equal(queryClient.getQueryData(["products", "draft"]), undefined);
  assert.deepEqual(queryClient.getQueryData(["products", "normalized"]), { id: 42, status: "published" });
  assert.equal(queryClient.getQueryData(["products", "published"]), undefined);
});

test("useAddEditCore does not report a written record as a failed save when onSaveSuccess rejects", async (t) => {
  const { runtime, reports } = productForm(t, {
    queryKey: computed(() => ["products", 42]),
    mapLoadedToModel: undefined,
    async onSaveSuccess() {
      throw new Error("navigation failed");
    }
  });

  await runtime.submit();

  assert.deepEqual(reports, [
    { type: "warning", message: "Saved, but what follows the save did not finish. Reload to see the latest." }
  ]);
});
