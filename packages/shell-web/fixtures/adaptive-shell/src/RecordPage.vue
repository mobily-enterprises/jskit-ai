<script setup>
import { computed } from "vue";
import { RouterLink, useRoute, useRouter } from "vue-router";
import { useShellPageTitle } from "../../../src/client/composables/useShellPageTitle.js";
import { usePaths } from "../../../src/client/navigation/usePaths.js";
import { records } from "./records.js";

const route = useRoute();
const router = useRouter();
const paths = usePaths();
const kind = computed(() => String(route.meta.kind));
const record = computed(() => (records[kind.value] || []).find((item) => item.id === route.params.id) || null);
const related = computed(() => {
  if (!record.value) {
    return null;
  }
  return kind.value === "contacts"
    ? { label: "Supplier", to: paths.page(`/suppliers/${record.value.supplier}`) }
    : { label: "Contact", to: paths.page(`/contacts/${record.value.contact}`) };
});

useShellPageTitle(() => record.value?.name || "Not found");

// Another view of the same record: a link in the content opens it with a new history entry (push), as a checklist item
// sending the person to the tab that holds its field does; a filter changes the view in place (replace).
const view = computed(() => String(route.query.view || "details"));
function filterYear() {
  void router.replace({ query: { ...route.query, year: "2026" } });
}
</script>

<template>
  <section>
    <p v-if="related">
      <RouterLink :to="related.to">{{ related.label }}</RouterLink>
    </p>
    <!-- Only when the test asks for them (?views=1), so the record page every other check measures stays as it was. -->
    <template v-if="kind === 'contacts' && route.query.views">
      <p data-testid="fixture-record-view">{{ view }}</p>
      <RouterLink v-if="view === 'details'" :to="{ query: { ...route.query, view: 'history' } }">Open history</RouterLink>
      <button v-else type="button" @click="filterYear">Only 2026</button>
    </template>
  </section>
</template>
