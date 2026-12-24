<script setup>
// The app's identity on its own sign-in screens, in its own design: the mark and the app's name as index.html's
// <title> spells it, and on wide screens one line about the app. It replaces auth-surface's AppBrand.vue, which is
// drawn with Vuetify's theme, and reads only the design tokens of src/theme/. Replace the mark's initial with the
// app's logo when it has one. It holds no heading: each screen's h1 is its own.
defineProps({
  compact: {
    type: Boolean,
    default: false
  }
});

const APP_NAME = "Reading Room";
// One line about the app, shown when the brand is not compact.
const APP_TAGLINE = "Every book you are reading, and every note you took, in one place.";
</script>

<template>
  <div class="app-brand" :class="{ 'app-brand--compact': compact }">
    <div class="app-brand__identity">
      <span class="app-brand__mark" aria-hidden="true" data-testid="app-brand-mark">{{ APP_NAME.charAt(0) }}</span>
      <span class="app-brand__name" data-testid="app-brand">{{ APP_NAME }}</span>
    </div>
    <p v-if="!compact" class="app-brand__tagline">{{ APP_TAGLINE }}</p>
  </div>
</template>

<style scoped>
/* Every colour, radius and font is one of the app's design tokens (src/theme/tokens.css). */
.app-brand {
  display: grid;
  gap: 8px;
  font-family: var(--ds-font);
}

.app-brand__identity {
  display: flex;
  align-items: center;
  gap: 12px;
}

/* The mark: the app's initial on an accent tile, until the app has a logo. */
.app-brand__mark {
  display: inline-grid;
  flex: none;
  place-items: center;
  width: 40px;
  height: 40px;
  border-radius: var(--ds-radius);
  background: var(--ds-accent);
  color: var(--ds-on-accent);
  font-size: 1.25rem;
  font-weight: 700;
  line-height: 1;
}

.app-brand--compact .app-brand__mark {
  width: 32px;
  height: 32px;
  font-size: 1rem;
}

.app-brand__name {
  font-size: 1.25rem;
  font-weight: 600;
}

.app-brand--compact .app-brand__name {
  font-size: 1rem;
}

.app-brand__tagline {
  margin: 0;
  color: var(--ds-text-muted);
}
</style>
