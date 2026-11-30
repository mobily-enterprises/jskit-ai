<script setup>
import { computed, getCurrentInstance, useAttrs } from "vue";
import { useRoute } from "vue-router";
import { useJskitText } from "../i18n.js";
import { PAGE_TITLE_ID, resolvePageTitle } from "../navigation/shellNavigationRuntime.js";
import { useShellNavigationRuntime } from "../navigation/useShellNavigation.js";
import { SHELL_PAGE_TITLE_TRAILING_ID } from "../support/navigationPresentation.js";
import { rootScopeAttributes } from "../support/rootScope.js";

// The page's one h1, in the top app bar: the title the page sets (useShellPageTitle), else its route's
// meta.jskit.title, else `title`. The shell moves focus here after navigation. ShellLayout's bar shows it; a layout
// that draws its own top app bar renders it once in that bar. Its default slot, given `{ title }`, replaces the text
// inside the h1, such as a menu activator for a title that is also a switcher; the h1, its id and its focus stay.
// Right after the h1, outside it, is the place a page's ShellPageTitleTrailing shows in, on the title's line. The
// component's attributes go to the h1, with the scope Vue gives its root (the row), so the scoped rules of the
// template that gives it a class reach the h1, as they did when the h1 was its root.
defineOptions({ inheritAttrs: false });

const props = defineProps({
  // The title of pages that declare none and set none. A message key or plain text.
  title: {
    type: String,
    default: ""
  }
});

const attrs = useAttrs();
const scope = rootScopeAttributes(getCurrentInstance());
const { text } = useJskitText();
const route = useRoute();
const navigationRuntime = useShellNavigationRuntime();
const pageTitle = computed(() => {
  const source = navigationRuntime.pageTitleSource.value;
  const runtimeTitle = typeof source === "function" ? source() : "";
  return text(runtimeTitle) || text(resolvePageTitle(route.matched)) || text(props.title);
});
</script>

<template>
  <div class="shell-page-title-row">
    <h1 v-bind="{ ...scope, ...attrs }" :id="PAGE_TITLE_ID" class="shell-page-title" tabindex="-1" data-testid="jskit-shell-page-title">
      <slot :title="pageTitle">{{ pageTitle }}</slot>
    </h1>
    <div :id="SHELL_PAGE_TITLE_TRAILING_ID" class="shell-page-title-row__trailing" />
  </div>
</template>

<style scoped>
/* The title, then what the page shows after it, centred on one line. The title gives up its width first; what follows
   it keeps its own and is clipped at the row's end only once the title has none left. */
.shell-page-title-row {
  align-items: center;
  display: flex;
  min-width: 0;
}

/* Material 3 small top app bar headline: title-large. */
.shell-page-title {
  color: rgb(var(--v-theme-on-surface));
  flex: 0 1 auto;
  font-size: 1.375rem;
  font-weight: 400;
  letter-spacing: 0;
  line-height: 1.75rem;
  margin: 0;
  min-width: 0;
  outline: none;
  /* Clipped sideways only, so a menu activator in the slot keeps its 48dp touch target above and below. */
  overflow-x: clip;
  overflow-y: visible;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 8dp after the title, inside the place, so the place never runs past the row's end. */
.shell-page-title-row__trailing {
  align-items: center;
  box-sizing: border-box;
  display: flex;
  flex: 0 0 auto;
  max-inline-size: 100%;
  overflow-x: clip;
  overflow-y: visible;
  padding-inline-start: 8px;
}

.shell-page-title-row__trailing:empty {
  display: none;
}
</style>
