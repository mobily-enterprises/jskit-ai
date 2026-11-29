<script setup>
import { RouterView } from "vue-router";
// The application-shell pattern's own layout wrapper, mounted as an app's surface page mounts it (its pages/home.vue).
import ShellLayout from "../../../patterns/application-shell/example/src/components/ShellLayout.vue";
</script>

<template>
  <ShellLayout>
    <RouterView />
  </ShellLayout>
</template>
