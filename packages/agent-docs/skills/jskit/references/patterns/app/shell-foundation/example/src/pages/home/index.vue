<script setup>
import { usePaths } from "@jskit-ai/shell-web/client/navigation/usePaths";

const paths = usePaths();
</script>

<template>
  <section class="d-flex flex-column align-center ga-4 py-16 text-center on-surface-variant">
    <v-icon icon="$inbox" size="48" />
    <p class="text-body-large mb-0">
      Recent work, saved records, and next actions will appear here once this app has data.
    </p>
    <v-btn color="secondary-container" prepend-icon="$settings" :to="paths.page('/settings')">Settings</v-btn>
  </section>
</template>
