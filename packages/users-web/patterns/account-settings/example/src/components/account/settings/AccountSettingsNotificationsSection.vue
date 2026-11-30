<script setup>
import { computed } from "vue";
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

const notifications = props.runtime.notifications;

// An edit form, as the guide's forms are: the app bar's Up arrow is its close (X), Cancel, which leaves for the list;
// the settings ask first when the form has unsaved edits.
const navigation = useShellNavigation();
useShellPageClose({ label: "Cancel", close: () => navigation.finish() });

// The settings read again (another session saved them) keep what the person switched; the notice names each switch
// whose server value changed meanwhile.
const FIELD_LABELS = Object.freeze({ productUpdates: "Product updates", accountActivity: "Account activity alerts" });
const conflictItems = computed(() =>
  notifications.conflicts.value.map(({ key, value }) => ({ key, label: FIELD_LABELS[key] || key, value: value ? "On" : "Off" }))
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
          label="Save notifications"
          type="submit"
          form="account-settings-notifications-form"
          :loading="notifications.isSaving.value"
          :pending="notifications.isSaving.value || notifications.isRefreshing.value"
          :disabled="!notifications.hasUnsavedEdits.value"
        />
      </ShellPageActions>
      <v-form id="account-settings-notifications-form" @submit.prevent="notifications.submit" novalidate>
        <v-switch
          v-model="notifications.form.productUpdates"
          label="Product updates"
          color="primary"
          hide-details
          :disabled="notifications.isSaving.value"
          class="mb-2"
        />
        <v-switch
          v-model="notifications.form.accountActivity"
          label="Account activity alerts"
          color="primary"
          hide-details
          :disabled="notifications.isSaving.value"
          class="mb-2"
        />
        <v-switch
          v-model="notifications.form.securityAlerts"
          label="Security alerts (required)"
          color="primary"
          hide-details
          disabled
        />
        <EditConflictNotice
          :items="conflictItems"
          @accept="notifications.acceptServerValue"
          @keep="notifications.keepOwnValue"
        />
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
</style>
