<script setup>
import { computed } from "vue";
import { useRoute } from "vue-router";
import ShellPageAction from "../../../src/client/components/ShellPageAction.vue";
import ShellPageActions from "../../../src/client/components/ShellPageActions.vue";
import ShellPageTitleTrailing from "../../../src/client/components/ShellPageTitleTrailing.vue";
import { useShellPageTitle } from "../../../src/client/composables/useShellPageTitle.js";
import { useShellWindowSizeClass } from "../../../src/client/composables/useShellWindowSizeClass.js";

// CompAS Next's job page: the ship's name is the title, and the job's status chips sit right after it in the top app
// bar on large windows, or in a row of their own above the content on smaller ones. `?title=` sets the title,
// `?trailing=always` shows the chips after the title at every width, and `?actions=2` adds two labelled actions.
const STATUSES = Object.freeze(["Enroute", "Prefunding not received", "Archived", "3 notes to review"]);

const route = useRoute();
const { isLarge } = useShellWindowSizeClass();
const afterTitle = computed(() => route.query.trailing === "always" || isLarge.value);
const withActions = computed(() => route.query.actions === "2");

useShellPageTitle(() => String(route.query.title || "MINERAL HELLAS"));
</script>

<template>
  <section class="pa-4" data-testid="fixture-job">
    <ShellPageTitleTrailing v-if="afterTitle">
      <v-chip v-for="status in STATUSES" :key="status" data-testid="fixture-job-status">{{ status }}</v-chip>
    </ShellPageTitleTrailing>
    <div v-else class="d-flex flex-wrap ga-2 mb-4" data-testid="fixture-job-status-row">
      <v-chip v-for="status in STATUSES" :key="status" data-testid="fixture-job-status">{{ status }}</v-chip>
    </div>
    <ShellPageActions v-if="withActions">
      <ShellPageAction icon="$edit" label="Edit job" data-testid="fixture-job-edit" />
      <ShellPageAction icon="$contentCopy" label="Duplicate job" data-testid="fixture-job-duplicate" />
    </ShellPageActions>
    <p>A job between two ports.</p>
  </section>
</template>
