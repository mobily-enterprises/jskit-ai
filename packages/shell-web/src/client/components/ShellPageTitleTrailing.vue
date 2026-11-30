<script setup>
import { inject } from "vue";
import {
  NO_SHELL_PAGE_TITLE_TRAILING_TARGET,
  SHELL_PAGE_TITLE_TRAILING_TARGET_KEY
} from "../support/navigationPresentation.js";

/**
 * The app bar's place right after the page title. What the page puts inside, such as a record's status chips, shows on
 * the title's line in the shell's top app bar, vertically centred, outside the title's h1: it is not part of the
 * heading that names the page and takes focus after navigation. The title gives up its width first and ends in an
 * ellipsis, and the bar folds page actions and moves its own items into More actions to keep this whole; only when
 * even an empty title leaves it too little room is it clipped at the bar's end, so it never overflows the bar. The page
 * decides when it shows, such as only on large windows (useShellWindowSizeClass().isLarge), keeping a row of its own on
 * smaller ones. Outside a layout that owns the top app bar (ShellLayout, or one that calls useShellAppBar()) it
 * renders where it is written.
 * @type {string}
 */
const target = inject(SHELL_PAGE_TITLE_TRAILING_TARGET_KEY, NO_SHELL_PAGE_TITLE_TRAILING_TARGET);
</script>

<template>
  <Teleport defer :to="target || 'body'" :disabled="!target">
    <div class="shell-page-title-trailing" data-testid="jskit-shell-page-title-trailing">
      <slot />
    </div>
  </Teleport>
</template>

<style scoped>
/* Material 3 sets chips 8dp apart. In the bar this keeps its whole width, on one line; in place it wraps. */
.shell-page-title-trailing {
  align-items: center;
  display: flex;
  flex: 0 0 auto;
  flex-wrap: wrap;
  gap: 8px;
}
</style>
