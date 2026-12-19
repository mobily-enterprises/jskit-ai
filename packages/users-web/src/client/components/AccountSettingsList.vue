<script setup>
import { useDefaults } from "vuetify";

// The settings' section list. A named part: an app sets its look in its Vuetify defaults (`AccountSettingsList`), as it
// does Vuetify's own components, and its sub-defaults (such as `VListItem`) reach the rows.
defineOptions({ name: "AccountSettingsList" });

const definedProps = defineProps({
  density: { type: String, default: "default" }
});
const props = useDefaults(definedProps);
</script>

<template>
  <v-list nav class="settings-section-list" :density="props.density">
    <slot />
  </v-list>
</template>

<style scoped>
.settings-section-list.v-list {
  padding-inline: 0;
}
</style>
