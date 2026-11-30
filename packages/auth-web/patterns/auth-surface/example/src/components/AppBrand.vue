<script setup>
// The app's identity on its sign-in, reset and sign-out screens. The auth views place it in their brand slot: a pane
// beside the card on wide windows, and a row above the card on phones and tablets (`compact`). It is the app's mark
// and its name as index.html's <title> spells it, so renaming the app renames both, and on the pane one line about the
// app. Replace the mark's initial with the app's logo when it has one. It holds no heading: each screen's h1 is its own.
defineProps({
  compact: {
    type: Boolean,
    default: false
  }
});

const APP_NAME = "Reading Room";
// One line about the app, shown on the pane of wide windows.
const APP_TAGLINE = "Every book you are reading, and every note you took, in one place.";
</script>

<template>
  <div class="app-brand" :class="{ 'app-brand--compact': compact }">
    <div class="app-brand__identity">
      <span class="app-brand__mark" aria-hidden="true">{{ APP_NAME.charAt(0) }}</span>
      <span :class="compact ? 'text-title-medium' : 'text-title-large'" data-testid="app-brand">{{ APP_NAME }}</span>
    </div>
    <p v-if="!compact" class="app-brand__tagline text-body-large">{{ APP_TAGLINE }}</p>
  </div>
</template>

<style scoped>
/* On the pane, the identity at its top and the line about the app at its foot. */
.app-brand {
  display: flex;
  flex: 1;
  flex-direction: column;
  justify-content: space-between;
  gap: 32px;
}

.app-brand__identity {
  display: flex;
  align-items: center;
  gap: 12px;
}

/* The mark: the app's initial on a primary tile, until the app has a logo. */
.app-brand__mark {
  display: inline-grid;
  flex: none;
  place-items: center;
  width: 48px;
  height: 48px;
  border-radius: 12px;
  background-color: rgb(var(--v-theme-primary));
  color: rgb(var(--v-theme-on-primary));
  font-size: 1.5rem;
  font-weight: 500;
  line-height: 1;
}

.app-brand--compact .app-brand__mark {
  width: 32px;
  height: 32px;
  border-radius: 8px;
  font-size: 1rem;
}

/* A quiet line about the app, under the screen's own title, so the card's message keeps the eye. */
.app-brand__tagline {
  max-width: 24em;
  margin: 0;
  color: rgb(var(--v-theme-on-surface-variant));
}
</style>
