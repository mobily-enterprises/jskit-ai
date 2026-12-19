<script setup>
import { useDefaults } from "vuetify";

// One section's row: Material 3's list item led by the section's icon, its title in body-large and its summary, the
// row's description, in body-medium; 56dp tall, 64dp with a summary. The open section's row carries the active
// indicator, a secondary-container pill behind its icon and bold label in on-secondary-container. A row that opens its
// section's page ends in a chevron. A named part: an app sets its look in its Vuetify defaults
// (`AccountSettingsListItem`): `radius` (the indicator's corners, a CSS length), `minHeight`, `density`, and `iconTile`
// to set the icon on a tonal tile (primary-container; filled primary on the open row, which stands out of the pill for
// any seed).
defineOptions({ name: "AccountSettingsListItem" });

const definedProps = defineProps({
  value: { type: String, required: true },
  title: { type: String, default: "" },
  summary: { type: String, default: "" },
  icon: { type: String, default: "" },
  to: { type: [String, Object], default: undefined },
  replace: { type: Boolean, default: false },
  active: { type: Boolean, default: false },
  chevron: { type: Boolean, default: false },
  radius: { type: [Number, String], default: "9999px" },
  minHeight: { type: [Number, String], default: undefined },
  density: { type: String, default: undefined },
  iconTile: { type: Boolean, default: false }
});
const props = useDefaults(definedProps);
</script>

<template>
  <v-list-item
    class="settings-section-list__item"
    :class="{ 'settings-section-list__item--two-line': props.summary }"
    :to="props.to"
    :replace="props.replace"
    :active="props.active"
    :style="{ '--settings-item-radius': typeof props.radius === 'number' ? `${props.radius}px` : props.radius }"
    :min-height="props.minHeight"
    :density="props.density"
    :aria-labelledby="`settings-section-${props.value}-title`"
    :aria-describedby="props.summary ? `settings-section-${props.value}-summary` : undefined"
  >
    <template #prepend>
      <v-avatar
        v-if="props.iconTile"
        :color="props.active ? 'primary' : 'primary-container'"
        rounded="lg"
        size="40"
      >
        <v-icon :icon="props.icon" :color="props.active ? 'on-primary' : 'on-primary-container'" size="24" />
      </v-avatar>
      <span v-else class="settings-section-list__icon">
        <v-icon :icon="props.icon" :color="props.active ? 'on-secondary-container' : 'on-surface-variant'" />
      </span>
    </template>
    <template #title>
      <span :id="`settings-section-${props.value}-title`">{{ props.title }}</span>
    </template>
    <template v-if="props.summary" #subtitle>
      <span :id="`settings-section-${props.value}-summary`">{{ props.summary }}</span>
    </template>
    <template v-if="props.chevron" #append>
      <v-icon icon="$chevronRight" color="on-surface-variant" />
    </template>
  </v-list-item>
</template>

<style scoped>
/* Alone, a row starts at the page's margin; beside the open section, its pill leaves room around the icon. */
.settings-section-list__item {
  --settings-item-inset: 0px;
  --v-activated-opacity: 0;
  padding-inline: var(--settings-item-inset);
  border-radius: var(--settings-item-radius);
  min-height: 56px;
  color: rgb(var(--v-theme-on-surface-variant));
}

/* An icon alone is centred in a slot the account's avatar wide, so each icon sits under the avatar's centre and each
   title starts where the account's name does. */
.settings-section-list__icon {
  display: inline-flex;
  justify-content: center;
  width: 40px;
}

.settings-section-list__item--two-line {
  min-height: 64px;
}

.settings-section-list__item.v-list-item--active {
  background: rgb(var(--v-theme-secondary-container));
  color: rgb(var(--v-theme-on-secondary-container));
}

/* The open section's label is bold as well as on its pill, so the pill's colour is not its only mark. */
.settings-section-list__item.v-list-item--active :deep(.v-list-item-title) {
  font-weight: 700;
}

/* Material 3's list item: its title in body-large and its summary in body-medium, not Vuetify's 13px nav list type. */
.settings-section-list__item :deep(.v-list-item-title) {
  font-size: 1rem;
  font-weight: 400;
  letter-spacing: 0.03125rem;
  line-height: 1.5rem;
}

.settings-section-list__item :deep(.v-list-item-subtitle) {
  font-size: 0.875rem;
  letter-spacing: 0.015625rem;
  line-height: 1.25rem;
}
</style>
