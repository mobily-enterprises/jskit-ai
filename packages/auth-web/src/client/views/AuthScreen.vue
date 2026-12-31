<script setup>
import { computed, useSlots } from "vue";
import { useDisplay } from "vuetify";

// The screen every auth view fills: the whole window below the surface's app bar and the shell's banners. On a phone
// (under 600px) the card is the screen; wider, it is a card on the surface, centred, its top fixed so nothing moves as
// a view changes its mode.
// The app's brand, when it gives one, is a pane beside the card on expanded windows (960px and wider), on
// surface-container so the screen's one focal point in colour stays its main action, and a compact row above it below
// that, lined up with the card; the slot gets { compact } to tell them apart. The page's one h1 is the card's.
const slots = useSlots();
const { width } = useDisplay();
const compact = computed(() => width.value < 960);
const fullBleed = computed(() => width.value < 600);
const hasBrand = computed(() => Boolean(slots.brand));
</script>

<template>
  <div
    class="auth-screen"
    :class="{ 'auth-screen--compact': compact, 'auth-screen--full-bleed': fullBleed, 'auth-screen--branded': hasBrand }"
    data-testid="auth-screen"
  >
    <aside v-if="hasBrand && !compact" class="auth-screen__brand-pane" data-testid="auth-brand-pane">
      <slot name="brand" :compact="false" />
    </aside>
    <div class="auth-screen__main">
      <div v-if="hasBrand && compact" class="auth-screen__brand-row" data-testid="auth-brand-row">
        <slot name="brand" :compact="true" />
      </div>
      <slot :compact="compact" />
    </div>
  </div>
</template>

<style scoped>
.auth-screen {
  /* Start below the surface's app bar, the layout's top Vuetify gives the v-main the screen is in (the bar's height and
     the shell's banners below it), and below shell banners shown on a surface without an app bar. */
  --auth-screen-start: calc(var(--v-layout-top, 0px) + var(--shell-error-banners-inline-height, 0px));
  --auth-screen-height: calc(100dvh - var(--auth-screen-start));
  --auth-screen-top-inset: env(safe-area-inset-top, 0px);
  /* The brand pane's padding, which the card's top lines up with beside it. */
  --auth-brand-pane-padding: 48px;
  position: fixed;
  inset: var(--auth-screen-start) 0 0;
  z-index: 1;
  display: flex;
  overflow-y: auto;
  /* The card is a container on the surface: darker than it in light, lighter in dark. */
  background-color: rgb(var(--v-theme-surface));
}

/* Medium windows: the brand row, then the card, in one column. */
.auth-screen--compact {
  flex-direction: column;
}

/* Phones: the card is the screen, on the card's own surface, with the brand row above it. */
.auth-screen--full-bleed {
  background-color: rgb(var(--v-theme-surface-container-low));
}

.auth-screen--full-bleed.auth-screen--branded {
  --auth-screen-top-inset: 0px;
}

.auth-screen__brand-pane {
  display: flex;
  flex: 0.85 1 0;
  flex-direction: column;
  justify-content: space-between;
  gap: 32px;
  min-width: 18rem;
  min-height: var(--auth-screen-height);
  padding: var(--auth-brand-pane-padding);
  background-color: rgb(var(--v-theme-surface-container));
  color: rgb(var(--v-theme-on-surface));
}

/* The card's top is fixed, not centred: a mode with fewer fields keeps it where it was. */
.auth-screen__main {
  display: flex;
  flex: 1.15 1 0;
  flex-direction: column;
  align-items: center;
  justify-content: flex-start;
  min-width: 0;
  min-height: var(--auth-screen-height);
  padding: max(32px, 12vh) 24px 32px;
}

/* The card and the brand row keep their content's height: the column is at least the window's height, so on a short
   window a card allowed to shrink was cut below its content (its overflow hidden) and the screen had nothing to scroll. */
.auth-screen__main > :slotted(*),
.auth-screen__brand-row {
  flex-shrink: 0;
}

/* Beside the brand pane, the card's top lines up with the app's identity at the pane's top. */
.auth-screen--branded:not(.auth-screen--compact) .auth-screen__main {
  padding-top: var(--auth-brand-pane-padding);
}

.auth-screen--compact .auth-screen__main {
  flex: 1 0 auto;
  padding: 24px 24px 32px;
}

.auth-screen--full-bleed .auth-screen__main {
  align-items: stretch;
  padding: 0;
}

/* Above the card, lined up with it: the card's width on a medium window, the screen's on a phone, where it keeps
   Material 3's compact window margin, 16px, as the card's text does. */
.auth-screen__brand-row {
  display: flex;
  align-items: center;
  gap: 12px;
  width: min(520px, 100%);
  min-width: 0;
  padding: 0 0 16px;
}

.auth-screen--full-bleed .auth-screen__brand-row {
  width: auto;
  padding: calc(16px + env(safe-area-inset-top, 0px)) 16px 0;
}

@media (min-width: 1280px) {
  .auth-screen {
    --auth-brand-pane-padding: 64px;
  }
}
</style>
