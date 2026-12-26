<script setup>
import { computed, ref } from "vue";
import ShellOutlet from "@jskit-ai/shell-web/client/components/ShellOutlet";
import { useShellTopRightLabels } from "@jskit-ai/shell-web/client/composables/useShellTopRightLabels";
import { useWebPlacementContext } from "@jskit-ai/shell-web/client/placement";
import { personInitials } from "../lib/personInitials.js";
import { useAuthStore } from "../stores/useAuthStore.js";
import { useJskitText } from "../i18n.js";

const auth = useAuthStore();
const { t } = useJskitText();
const { context: shellPlacementContext } = useWebPlacementContext();
// Where the top app bar shows its items' labels (useShellTopRightLabels), the activator is a pill with the name beside
// the avatar, the name ending in an ellipsis past 12rem; elsewhere it is a round icon button around the avatar, named
// by its aria-label. A control's name holds the text it shows (WCAG 2.5.3 Label in
// Name), the words a person using speech input says to press it, and every word drawn on the screen counts, hidden
// from assistive technology or not; so without a picture that name begins with the initials the avatar shows,
// "AN ana.ferreira". The avatar itself stays hidden from assistive technology: the name says whose account it is.
const { showsLabels: showsName } = useShellTopRightLabels();

const shellUser = computed(() => {
  const user = shellPlacementContext.value?.user;
  if (!user || typeof user !== "object") {
    return {};
  }
  return user;
});

const displayName = computed(() => {
  const fromContext = String(shellUser.value.displayName || shellUser.value.name || "").trim();
  if (fromContext) {
    return fromContext;
  }

  const username = String(auth.username || "").trim();
  if (username) {
    return username;
  }

  return t("jskit.auth.profile.guest");
});

const avatarUrl = computed(() => {
  const value = String(shellUser.value.avatarUrl || shellUser.value.avatar || "").trim();
  return value;
});

// A picture that fails to load (a Gravatar address answers 404 for an address without one) leaves the initials in
// its place; another address tries again.
const failedAvatarUrl = ref("");
const shownAvatarUrl = computed(() => (avatarUrl.value === failedAvatarUrl.value ? "" : avatarUrl.value));

function onAvatarError() {
  failedAvatarUrl.value = avatarUrl.value;
}

// "G" (a guest) for no name.
const initials = computed(() => personInitials(displayName.value) || "G");

const compactName = computed(() => (shownAvatarUrl.value ? displayName.value : `${initials.value} ${displayName.value}`));

const placementContext = computed(() => {
  return {
    auth: auth.authState,
    user: shellUser.value
  };
});
</script>

<template>
  <v-menu location="bottom end" offset="10">
    <template #activator="{ props }">
      <v-btn
        v-if="showsName"
        v-bind="props"
        variant="text"
        class="auth-profile-widget__activator text-none pl-1 pr-2"
      >
        <v-avatar size="32" color="primary" variant="tonal">
          <v-img v-if="shownAvatarUrl" alt="" :src="shownAvatarUrl" cover @error="onAvatarError" />
          <span v-else class="text-body-small font-weight-medium">{{ initials }}</span>
        </v-avatar>
        <span class="auth-profile-widget__name ml-2 text-body-medium">{{ displayName }}</span>
      </v-btn>
      <v-btn v-else v-bind="props" icon variant="text" class="auth-profile-widget__activator" :aria-label="compactName">
        <v-avatar size="32" color="primary" variant="tonal" aria-hidden="true">
          <v-img v-if="shownAvatarUrl" alt="" :src="shownAvatarUrl" cover @error="onAvatarError" />
          <span v-else class="text-body-small font-weight-medium">{{ initials }}</span>
        </v-avatar>
      </v-btn>
    </template>

    <v-list min-width="220" density="comfortable" class="py-1">
      <ShellOutlet
        target="auth-profile-menu:primary-menu"
        :context="placementContext"
      />
    </v-list>
  </v-menu>
</template>

<style scoped>
.auth-profile-widget__name {
  max-width: 12rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
