<template>
  <section :class="rootClasses" :data-testid="uiTestIds.root">
    <v-sheet
      class="profile-client-panel"
      :class="uiClasses.card"
      :rounded="resolvedVariant.surface === 'plain' ? '0' : 'lg'"
      :elevation="0"
      :border="resolvedVariant.surface !== 'plain'"
      :data-testid="uiTestIds.card"
    >
      <div v-if="resolvedFeatures.header" class="profile-client-panel__header">
        <h2 class="text-title-medium mb-0">{{ copyText.title }}</h2>
      </div>
      <v-divider v-if="resolvedFeatures.header" />
      <div class="profile-client-panel__body">
        <slot name="form-before" :state="state" :actions="actions" />

        <v-form @submit.prevent="onSubmitProfile" novalidate>
          <!-- The avatar with its actions beside it, on one line, the fields under them. -->
          <div class="profile-client-avatar mb-4">
            <v-avatar :size="state.preferencesForm.avatarSize" color="surface-variant" rounded="circle">
              <v-img v-if="shownAvatarUrl" alt="" :src="shownAvatarUrl" cover @error="onAvatarError" />
              <span v-else class="text-title-large">{{ state.profileInitials }}</span>
            </v-avatar>
            <div v-if="uploadsAvatar" class="profile-client-avatar__actions">
              <div class="d-flex flex-wrap align-center ga-2">
                <v-btn variant="tonal" color="secondary" :data-testid="uiTestIds.avatarReplaceButton" @click="onAvatarReplace">
                  {{ copyText.replaceAvatar }}
                </v-btn>
                <v-btn
                  v-if="resolvedFeatures.removeAvatar && state.profileAvatar.hasUploadedAvatar"
                  variant="text"
                  color="error"
                  :data-testid="uiTestIds.avatarRemoveButton"
                  :loading="state.avatarDeleteMutation.isPending.value"
                  @click="onAvatarRemove"
                >
                  {{ copyText.removeAvatar }}
                </v-btn>
                <slot name="avatar-actions-extra" :state="state" :actions="actions" />
              </div>
              <div v-if="state.selectedAvatarFileName" class="text-body-small on-surface-variant mt-2">
                {{ copyText.selectedFilePrefix }} {{ state.selectedAvatarFileName }}
              </div>
            </div>
          </div>

          <v-row>
            <v-col cols="12">
              <v-text-field
                v-model="state.profileForm.displayName"
                :label="copyText.displayName"
                variant="outlined"
                :density="resolvedVariant.density"
                autocomplete="nickname"
                :error-messages="state.profileFieldErrors.displayName"
              />
            </v-col>
            <v-col cols="12">
              <v-text-field
                v-model="state.profileForm.email"
                :label="copyText.email"
                variant="outlined"
                :density="resolvedVariant.density"
                readonly
                :hint="copyText.emailHint"
                persistent-hint
              />
            </v-col>
          </v-row>
          <v-btn
            type="submit"
            color="primary"
            class="mt-4"
            :loading="state.profileMutation.isPending.value"
            :data-testid="uiTestIds.submitButton"
          >
            {{ copyText.saveProfile }}
          </v-btn>

          <slot name="form-after" :state="state" :actions="actions" />
        </v-form>

        <slot name="footer-extra" :state="state" :actions="actions" />
      </div>
    </v-sheet>
  </section>
</template>

<script setup>
import { useDefaults } from "vuetify";
import { computed, ref } from "vue";
import { createComponentInteractionEmitter } from "@jskit-ai/kernel/client";
import {
  resolveProfileCopy,
  resolveProfileFeatures,
  resolveProfileRootClasses,
  resolveProfileUiClasses,
  resolveProfileUiTestIds,
  resolveProfileVariant
} from "../lib/profileElementPresentation.js";
import { useJskitText } from "../i18n.js";

const { t } = useJskitText();

// Its props take the app's Vuetify defaults (`ProfileClientElement`), as Vuetify's own components do: an app that draws
// its forms flat sets `variant: { surface: "plain" }` there.
defineOptions({ name: "ProfileClientElement" });

const definedProps = defineProps({
  state: {
    type: /** @type {import("vue").PropType<import("../types.js").ProfileElementState>} */ (Object),
    required: true
  },
  actions: {
    type: /** @type {import("vue").PropType<import("../types.js").ProfileElementActions>} */ (Object),
    required: true
  },
  copy: {
    type: Object,
    default: () => ({})
  },
  variant: {
    type: Object,
    default: () => ({})
  },
  features: {
    type: Object,
    default: () => ({})
  },
  ui: {
    type: Object,
    default: () => ({})
  }
});

const props = useDefaults(definedProps);

const emit = defineEmits(["action:started", "action:succeeded", "action:failed", "interaction", "profile:submit", "avatar:replace", "avatar:remove"]);

const state = definedProps.state;
const actions = definedProps.actions;
const {
  emitInteraction,
  invokeAction
} = createComponentInteractionEmitter(emit);

const copyText = computed(() => resolveProfileCopy(props.copy, t));
const resolvedVariant = computed(() => resolveProfileVariant(props.variant));
const resolvedFeatures = computed(() => resolveProfileFeatures(props.features));
const uiClasses = computed(() => resolveProfileUiClasses(props.ui));
const uiTestIds = computed(() => resolveProfileUiTestIds(props.ui));
const rootClasses = computed(() => resolveProfileRootClasses(resolvedVariant.value, uiClasses.value));
// The app's users.avatars lets people upload a picture only in "upload" mode, which an absent mode means, and in
// "upload-only".
const uploadsAvatar = computed(() => ["upload", "upload-only"].includes(state.profileAvatar.mode ?? "upload"));
// A picture that fails to load (a Gravatar address answers 404 for an address without one) leaves the initials in
// its place; another address tries again.
const failedAvatarUrl = ref("");
const shownAvatarUrl = computed(() => (state.profileAvatar.effectiveUrl === failedAvatarUrl.value ? "" : state.profileAvatar.effectiveUrl));

function onAvatarError() {
  failedAvatarUrl.value = state.profileAvatar.effectiveUrl;
}

async function onSubmitProfile() {
  const payload = {
    displayName: String(state.profileForm.displayName || "").trim()
  };
  emit("profile:submit", payload);
  emitInteraction("profile:submit", payload);
  await invokeAction("submitProfile", payload, actions.submitProfile);
}

async function onAvatarReplace() {
  emit("avatar:replace", {});
  emitInteraction("avatar:replace");
  await invokeAction("openAvatarEditor", {}, actions.openAvatarEditor);
}

async function onAvatarRemove() {
  emit("avatar:remove", {});
  emitInteraction("avatar:remove");
  await invokeAction("submitAvatarDelete", {}, actions.submitAvatarDelete);
}
</script>

<style scoped>
.profile-client-panel__header {
  padding: 1rem 1rem 0.75rem;
}

.profile-client-panel__body {
  padding: 1rem;
}

.profile-client-element--layout-compact .profile-client-panel__header,
.profile-client-element--layout-compact .profile-client-panel__body {
  padding-block: 0.72rem;
}

.profile-client-element--surface-plain .profile-client-panel {
  box-shadow: none;
  border-width: 0;
}

/* Flat on the surface, the form starts at its container's edge, as the guide's forms do. */
.profile-client-element--surface-plain .profile-client-panel__header,
.profile-client-element--surface-plain .profile-client-panel__body {
  padding-inline: 0;
}

.profile-client-avatar {
  display: flex;
  align-items: center;
  gap: 16px;
}

.profile-client-avatar__actions {
  min-width: 0;
}

.profile-client-element--density-compact :deep(.v-field__input) {
  min-height: 34px;
}

.profile-client-element--tone-emphasized :deep(.v-avatar) {
  box-shadow: 0 0 0 2px rgba(var(--v-theme-primary), 0.18);
}
</style>
