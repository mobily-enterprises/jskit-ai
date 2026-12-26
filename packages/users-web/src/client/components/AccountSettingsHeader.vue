<script setup>
import { computed, ref } from "vue";
import { useDefaults } from "vuetify";

// Whose account the settings are: the avatar in a container colour, the name and the email, lined up with the list's
// rows under it. A named part: an app sets its look in its Vuetify defaults (`AccountSettingsHeader`), as it does
// Vuetify's own components; without any, Material 3's.
defineOptions({ name: "AccountSettingsHeader" });

const definedProps = defineProps({
  name: { type: String, default: "" },
  email: { type: String, default: "" },
  avatarUrl: { type: String, default: "" },
  initials: { type: String, default: "" },
  avatarSize: { type: [Number, String], default: 40 },
  nameClass: { type: String, default: "text-title-medium" },
  emailClass: { type: String, default: "text-body-medium" }
});
const props = useDefaults(definedProps);
// A picture that fails to load (a Gravatar address answers 404 for an address without one) leaves the initials in
// its place; another address tries again.
const failedAvatarUrl = ref("");
const shownAvatarUrl = computed(() => (props.avatarUrl === failedAvatarUrl.value ? "" : props.avatarUrl));

function onAvatarError() {
  failedAvatarUrl.value = props.avatarUrl;
}
</script>

<template>
  <div class="settings-account" data-testid="account-settings-account">
    <v-avatar color="primary-container" :size="props.avatarSize">
      <v-img v-if="shownAvatarUrl" alt="" :src="shownAvatarUrl" cover @error="onAvatarError" />
      <span v-else class="text-title-medium">{{ props.initials }}</span>
    </v-avatar>
    <div class="settings-account__names">
      <p class="settings-account__name" :class="props.nameClass">{{ props.name }}</p>
      <p class="settings-account__email" :class="[props.emailClass, 'on-surface-variant']">{{ props.email }}</p>
    </div>
  </div>
</template>

<style scoped>
/* Its avatar lined up with the rows' icons and its name with their titles; beside the open section, its heading
   matches this row. */
.settings-account {
  --settings-item-inset: 0px;
  display: flex;
  align-items: center;
  gap: 16px;
  box-sizing: content-box;
  min-height: 56px;
  padding: 8px var(--settings-item-inset) 16px;
}

.settings-account__names {
  min-width: 0;
}

.settings-account__name,
.settings-account__email {
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
