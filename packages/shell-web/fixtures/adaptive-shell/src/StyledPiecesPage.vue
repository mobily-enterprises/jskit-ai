<script setup>
import ShellMenuLinkItem from "@jskit-ai/shell-web/client/components/ShellMenuLinkItem";
import StyledTitle from "./StyledTitle.vue";

// A page with its own top app bar and a list, which gives shell pieces classes of its own and styles them in its own
// scoped styles, as an app does: the page title, through the app's title component, and a menu link in its list.
</script>

<template>
  <v-app-bar color="surface" flat :height="64" data-testid="fixture-styled-bar">
    <StyledTitle class="fixture-styled-pieces__title" />
  </v-app-bar>
  <v-main>
    <v-list nav aria-label="Styled sections">
      <ShellMenuLinkItem class="fixture-styled-pieces__link" label="General" to="/home/settings/general" />
    </v-list>
  </v-main>
</template>

<style scoped>
.fixture-styled-pieces__title,
.fixture-styled-pieces__link {
  font-style: italic;
}
</style>
