<script setup>
import { computed, ref } from "vue";
import EditConflictNotice from "@jskit-ai/http-web/client/components/EditConflictNotice";
import ShellPageAction from "@jskit-ai/shell-web/client/components/ShellPageAction";
import ShellPageActions from "@jskit-ai/shell-web/client/components/ShellPageActions";
import { useShellPageClose } from "@jskit-ai/shell-web/client/composables/useShellPageClose";
import { useShellNavigation } from "@jskit-ai/shell-web/client/navigation/useShellNavigation";

const props = defineProps({
  runtime: {
    type: Object,
    required: true
  }
});

const profile = props.runtime.profile;

// The app's users.avatars lets people upload a picture in "upload" and "upload-only" modes.
const uploadsAvatar = computed(() => ["upload", "upload-only"].includes(profile.avatar.mode));
// A picture that fails to load (a Gravatar address answers 404 for an address without one) leaves the initials in
// its place; another address tries again.
const failedAvatarUrl = ref("");
const shownAvatarUrl = computed(() => (profile.avatar.effectiveUrl === failedAvatarUrl.value ? "" : profile.avatar.effectiveUrl));

function onAvatarError() {
  failedAvatarUrl.value = profile.avatar.effectiveUrl;
}

// An edit form, as the guide's forms are: the app bar's Up arrow is its close (X), Cancel, which leaves for the list;
// the settings ask first when the form has unsaved edits.
const navigation = useShellNavigation();
useShellPageClose({ label: "Cancel", close: () => navigation.finish() });

// The settings read again (another session saved them) keep what the person typed; the notice names each field whose
// server value changed meanwhile.
const FIELD_LABELS = Object.freeze({ displayName: "Display name", email: "Email" });
const conflictItems = computed(() =>
  profile.conflicts.value.map(({ key, value }) => ({ key, label: FIELD_LABELS[key] || key, value: String(value ?? "") }))
);
</script>

<template>
  <div class="account-settings-section">
    <div class="account-settings-section__body">
      <!-- Save is the app bar's primary action, as Material 3 puts a form's Save; it submits this form by its id. It says
           what it saves, and stays off until a field changes. -->
      <ShellPageActions>
        <ShellPageAction
          primary
          label="Save profile"
          type="submit"
          form="account-settings-profile-form"
          :loading="profile.isSaving.value"
          :pending="profile.isSaving.value || profile.isRefreshing.value"
          :disabled="!profile.hasUnsavedEdits.value || profile.isDeletingAvatar.value"
        />
      </ShellPageActions>
      <v-form id="account-settings-profile-form" @submit.prevent="profile.submit" novalidate>
        <!-- The avatar in a container colour, at the size the person chose, with its actions beside it when the app's
             users.avatars lets people upload a picture; without a picture or Gravatar, or when the picture fails to
             load, it shows the initials. -->
        <div class="d-flex flex-wrap align-center ga-4 mb-6">
          <v-avatar :size="profile.avatar.size" color="primary-container" rounded="circle">
            <v-img v-if="shownAvatarUrl" alt="" :src="shownAvatarUrl" cover @error="onAvatarError" />
            <span v-else class="text-title-large">{{ profile.initials.value }}</span>
          </v-avatar>

          <div v-if="uploadsAvatar">
            <div class="d-flex flex-wrap ga-2">
              <v-btn
                variant="flat"
                color="secondary-container"
                :disabled="profile.isSaving.value || profile.isDeletingAvatar.value || profile.isRefreshing.value"
                @click="profile.openAvatarEditor"
              >
                {{ profile.avatar.hasUploadedAvatar ? "Change avatar" : "Add avatar" }}
              </v-btn>
              <v-btn
                v-if="profile.avatar.hasUploadedAvatar"
                variant="text"
                color="error"
                :loading="profile.isDeletingAvatar.value"
                :disabled="profile.isSaving.value || profile.isRefreshing.value"
                @click="profile.removeAvatar"
              >
                Remove avatar
              </v-btn>
            </div>

            <div v-if="profile.selectedAvatarFileName.value" class="text-body-small on-surface-variant mt-2">
              Selected file: {{ profile.selectedAvatarFileName.value }}
            </div>
          </div>
        </div>

        <v-text-field
          v-model="profile.form.displayName"
          label="Display name"
          variant="outlined"
          autocomplete="nickname"
          prepend-inner-icon="$person"
          :readonly="profile.isSaving.value"
          :error-messages="profile.fieldErrors.displayName"
        />

        <!-- The sign-in account manages the email: a detail row to read, not a field to type in. The address is its
             title, what it is and who manages it the lines under it, on the field's icon and text keylines above. -->
        <div class="account-email" data-testid="account-email">
          <v-icon icon="$mail" color="on-surface-variant" />
          <div class="account-email__text">
            <div class="account-email__value text-body-large">{{ profile.form.email }}</div>
            <div class="text-body-medium on-surface-variant">Email</div>
            <div class="text-body-medium on-surface-variant">Managed by your sign-in account</div>
          </div>
        </div>
        <EditConflictNotice :items="conflictItems" @accept="profile.acceptServerValue" @keep="profile.keepOwnValue" />
      </v-form>
    </div>
  </div>
</template>

<style scoped>
.account-settings-section {
  overflow: hidden;
}

/* The section starts at the page's margin, under the bar's Up arrow: no side padding of its own. */
.account-settings-section__body {
  padding: 1rem 0;
}

.account-email {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding-inline: 12px;
}

.account-email__text {
  min-width: 0;
}

/* A long address wraps rather than hiding its end. */
.account-email__value {
  overflow-wrap: anywhere;
}
</style>
