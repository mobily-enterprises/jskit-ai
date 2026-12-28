import assert from "node:assert/strict";
import test from "node:test";
import { effectScope, nextTick, reactive, ref } from "vue";
import { useViewCore } from "../src/client/composables/runtime/useViewCore.js";

test("useViewCore prefers resource isInitialLoading/isFetching signals when provided", () => {
  const resource = {
    data: ref({ id: 42 }),
    isInitialLoading: ref(false),
    isFetching: ref(true),
    query: {
      isPending: ref(true),
      isFetching: ref(true),
      error: ref(null)
    },
    loadError: ref("")
  };

  const view = useViewCore({
    resource
  });

  assert.equal(view.isLoading.value, false);
  assert.equal(view.isFetching.value, true);
});

test("a view with a model fills it from each loaded record, and puts its first values back while a new record loads", async (t) => {
  const resource = {
    data: ref(null),
    isInitialLoading: ref(true),
    isFetching: ref(true),
    query: { isPending: ref(true), isFetching: ref(true), error: ref(null) },
    loadError: ref("")
  };
  const model = reactive({ title: "", tags: [] });
  const mapped = [];
  const scope = effectScope();
  t.after(() => scope.stop());
  const view = scope.run(() => useViewCore({
    resource,
    model,
    mapLoadedToModel(target, payload, context) {
      mapped.push(context.resource === resource);
      target.title = payload.title;
      target.tags = payload.tags;
      target.loadedAt = payload.loadedAt;
    }
  }));
  assert.equal(view.record.value, model);

  resource.data.value = { title: "Kindred", tags: ["classic"], loadedAt: "09:00" };
  resource.query.isPending.value = false;
  await nextTick();
  assert.deepEqual({ ...model }, { title: "Kindred", tags: ["classic"], loadedAt: "09:00" });
  assert.deepEqual(mapped, [true]);

  // Another record's read starts: the model shows its first values, not the last record's, and loses the keys it gained.
  resource.data.value = null;
  resource.query.isPending.value = true;
  await nextTick();
  assert.deepEqual({ ...model }, { title: "", tags: [] });

  resource.data.value = { title: "Dune", tags: [], loadedAt: "09:05" };
  resource.query.isPending.value = false;
  await nextTick();
  assert.deepEqual({ ...model }, { title: "Dune", tags: [], loadedAt: "09:05" });
  assert.deepEqual(mapped, [true, true]);
});
