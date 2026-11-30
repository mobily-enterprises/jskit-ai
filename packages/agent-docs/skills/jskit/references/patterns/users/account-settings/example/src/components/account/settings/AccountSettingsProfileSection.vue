<script setup>
import { computed } from "vue";
import EditConflictNotice from "@jskit-ai/http-web/client/components/EditConflictNotice";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";

const props = defineProps({
  runtime: {
    type: Object,
    required: true
  }
});

const profile = props.runtime.profile;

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
      <v-form @submit.prevent="profile.submit" novalidate>
        <!-- The avatar in a container colour, at the size the person chose, with its actions beside it. -->
        <div class="d-flex flex-wrap align-center ga-4 mb-6">
          <v-avatar :size="profile.avatar.size" color="primary-container" rounded="circle">
            <v-img v-if="profile.avatar.effectiveUrl" :src="profile.avatar.effectiveUrl" cover />
            <span v-else class="text-title-large">{{ profile.initials.value }}</span>
          </v-avatar>

          <div>
            <div class="d-flex flex-wrap ga-2">
              <v-btn
                variant="tonal"
                color="secondary"
                :disabled="profile.isSaving.value || profile.isDeletingAvatar.value || profile.isRefreshing.value"
                @click="profile.openAvatarEditor"
              >
                Replace avatar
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

        <v-row>
          <v-col cols="12">
            <v-text-field
              v-model="profile.form.displayName"
              label="Display name"
              variant="outlined"
              density="comfortable"
              autocomplete="nickname"
              prepend-inner-icon="$person"
              :readonly="profile.isSaving.value"
              :error-messages="profile.fieldErrors.displayName"
            />
          </v-col>

          <v-col cols="12">
            <v-text-field
              v-model="profile.form.email"
              label="Email"
              variant="outlined"
              density="comfortable"
              prepend-inner-icon="$mail"
              append-inner-icon="$lock"
              readonly
              hint="Managed by your sign-in account"
              persistent-hint
            />
          </v-col>
        </v-row>

        <v-btn
          type="submit"
          color="primary"
          class="mt-4"
          :loading="profile.isSaving.value"
          v-pending="profile.isSaving.value || profile.isRefreshing.value"
          :disabled="profile.isDeletingAvatar.value"
        >
          Save profile
        </v-btn>
        <EditConflictNotice :items="conflictItems" @accept="profile.acceptServerValue" @keep="profile.keepOwnValue" />
      </v-form>
    </div>
  </div>
</template>

<style scoped>
.account-settings-section {
  overflow: hidden;
}

.account-settings-section__body {
  padding: 1rem;
}
</style>
