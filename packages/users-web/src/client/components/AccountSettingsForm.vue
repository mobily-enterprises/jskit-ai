<script setup>
import { useDefaults } from "vuetify";

// The open section. Beside the list it is headed by its icon and its title (an h2; the app bar's title is the page's
// h1), the account row's height at its top so the two panes line up, and its form keeps a readable width; alone, the
// app bar's title names it. Its form is drawn flat on the surface, as the guide's forms are: inside it,
// ProfileClientElement defaults to its plain surface. A named part: an app sets its look in its Vuetify defaults
// (`AccountSettingsForm`): `headingClass`, `iconTile` to set the icon on a tonal tile, and `flat` false to leave
// ProfileClientElement's own card.
defineOptions({ name: "AccountSettingsForm" });

const definedProps = defineProps({
  title: { type: String, default: "" },
  icon: { type: String, default: "" },
  heading: { type: Boolean, default: false },
  headingClass: { type: String, default: "text-title-medium" },
  iconTile: { type: Boolean, default: false },
  flat: { type: Boolean, default: true }
});
const props = useDefaults(definedProps);
const FLAT = Object.freeze({ ProfileClientElement: { variant: { surface: "plain" } } });
</script>

<template>
  <div class="settings-section-detail">
    <div v-if="props.heading" class="settings-section-heading" data-testid="account-settings-section-heading">
      <v-avatar v-if="props.iconTile" color="primary-container" rounded="lg" size="40">
        <v-icon :icon="props.icon" color="on-primary-container" size="24" />
      </v-avatar>
      <v-icon v-else :icon="props.icon" color="on-surface-variant" />
      <h2 class="settings-section-heading__title" :class="props.headingClass">{{ props.title }}</h2>
    </div>
    <div class="settings-section-detail__body">
      <v-defaults-provider :defaults="props.flat ? FLAT : undefined">
        <slot />
      </v-defaults-provider>
    </div>
  </div>
</template>

<style scoped>
.settings-section-heading {
  display: flex;
  align-items: center;
  gap: 16px;
  box-sizing: content-box;
  min-height: 56px;
  padding: 8px 0 0;
}

.settings-section-heading__title {
  margin: 0;
}
</style>
