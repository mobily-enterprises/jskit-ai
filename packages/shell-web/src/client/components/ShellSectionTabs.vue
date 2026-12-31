<script setup>
import { onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { watchSectionTabRowOverflow } from "../support/sectionTabRow.js";

// A page's row of section tabs (page.section-nav, drawn by ShellSectionTabLinkItem): a labelled navigation over the
// 1dp outline-variant divider, its tabs in one row that scrolls sideways when they don't fit. Each side with tabs past
// it fades, so the row shows that it scrolls on a phone, whose scrollbar hides; the selected tab scrolls itself clear
// of the fades. Its default slot is the page's ShellOutlet of section tabs.
defineProps({
  // The navigation's accessible name, such as "Report sections".
  label: {
    type: String,
    default: ""
  }
});

const row = shallowRef(null);
const overflow = ref({ left: false, right: false });
let stop = () => {};
onMounted(() => {
  stop = watchSectionTabRowOverflow(row.value, (next) => {
    overflow.value = next;
  });
});
onBeforeUnmount(() => stop());
</script>

<template>
  <nav class="shell-section-tabs" :aria-label="label || undefined">
    <div
      ref="row"
      class="shell-section-tabs__row"
      :class="{
        'shell-section-tabs__row--fade-left': overflow.left,
        'shell-section-tabs__row--fade-right': overflow.right
      }"
    >
      <slot />
    </div>
  </nav>
</template>

<style scoped>
.shell-section-tabs {
  border-bottom: 1px solid rgb(var(--v-theme-outline-variant));
  min-width: 0;
}

/* The fades are 24px, SECTION_TAB_ROW_INSET in sectionTabRow.js, where a tab scrolled into view stops. */
.shell-section-tabs__row {
  --shell-section-tabs-fade-left: 0px;
  --shell-section-tabs-fade-right: 0px;
  display: flex;
  mask-image: linear-gradient(
    to right,
    transparent 0,
    #000 var(--shell-section-tabs-fade-left),
    #000 calc(100% - var(--shell-section-tabs-fade-right)),
    transparent 100%
  );
  overflow-x: auto;
}

.shell-section-tabs__row--fade-left {
  --shell-section-tabs-fade-left: 24px;
}

.shell-section-tabs__row--fade-right {
  --shell-section-tabs-fade-right: 24px;
}
</style>
