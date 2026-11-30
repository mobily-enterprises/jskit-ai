<script setup>
import ShellPageTitle from "@jskit-ai/shell-web/client/components/ShellPageTitle";

// An app's own title component, whose root is the shell's page title with a class of its own and a scoped rule for it,
// as public Vibe64's layout gave its title the bar's 16dp start inset.
</script>

<template>
  <ShellPageTitle class="fixture-styled-title" />
</template>

<style scoped>
.fixture-styled-title {
  padding-inline-start: 1rem;
}
</style>
