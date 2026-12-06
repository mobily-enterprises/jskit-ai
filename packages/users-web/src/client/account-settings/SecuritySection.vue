<script setup>
import { computed } from "vue";
import { getHttpWebClient } from "@jskit-ai/http-web/client";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";
import { useShellWebErrorRuntime } from "@jskit-ai/shell-web/client/error";
import { useShellUi } from "@jskit-ai/shell-web/client/ui";
import { useChangePassword } from "../composables/useChangePassword.js";
import { useConfirmEmailAddress } from "../composables/useConfirmEmailAddress.js";
import { useJskitText } from "../i18n.js";

// Changing the signed-in person's password, from the account settings; its steps are useChangePassword's. Place it at
// `account-settings:sections` as `users.web.account.security`, with value "security" and `usesSharedRuntime: true`, so
// it reads the account's security status from the settings (`runtime.security.status`) and shows, instead of the
// form, why an account without a password, or with password sign-in turned off, has none to change here. Where the
// status says the account's email address isn't confirmed (`emailConfirmed: false`), it offers a link that confirms
// it, through useConfirmEmailAddress.
const props = defineProps({
  runtime: { type: Object, default: null }
});
const { t } = useJskitText();
// The app's kit's button, as DeleteAccountSection's. It keeps v-pending, not the kit's pending: while the password
// changes it stays focusable and reads "Changing password…".
const { Button: UiButton } = useShellUi();
const errorRuntime = useShellWebErrorRuntime();
// The settings answer with a JSON:API meta document to a `user-password-changes` resource.
const PASSWORD_CHANGE_TRANSPORT = Object.freeze({
  kind: "jsonapi-resource",
  requestType: "user-password-changes",
  responseKind: "meta"
});
// And with a JSON:API meta document to a `user-email-confirmations` resource.
const EMAIL_CONFIRMATION_TRANSPORT = Object.freeze({
  kind: "jsonapi-resource",
  requestType: "user-email-confirmations",
  responseKind: "meta"
});

function notify(message, severity) {
  errorRuntime.report({
    source: "users-web.security",
    message,
    intent: "action-feedback",
    severity,
    channel: "snackbar",
    dedupeKey: `users-web.security:${severity}:${message}`,
    dedupeWindowMs: 3000
  });
}

const securityStatus = computed(() => props.runtime?.security?.status?.value ?? null);

const { mode, currentPassword, newPassword, confirmPassword, errors, saving, changePassword } = useChangePassword({
  request: (body) => getHttpWebClient().request("/api/settings/security/change-password", {
    method: "POST",
    body,
    transport: PASSWORD_CHANGE_TRANSPORT
  }),
  securityStatus,
  // A refusal and the success go to the shell's snackbar, which never pushes the form's actions down.
  report: (message) => notify(message, "error"),
  announce: (message) => notify(message, "success")
});

const { needed: confirmationNeeded, sending, confirmationUrl, sendLink } = useConfirmEmailAddress({
  request: () => getHttpWebClient().request("/api/settings/security/email/confirm", {
    method: "POST",
    body: {},
    transport: EMAIL_CONFIRMATION_TRANSPORT
  }),
  securityStatus,
  report: (message) => notify(message, "error"),
  announce: (message) => notify(message, "success")
});
</script>

<template>
  <div class="security-section">
    <div v-if="confirmationNeeded" class="mb-6">
      <p class="text-body-medium mb-2">{{ t("jskit.users.security.emailUnconfirmed") }}</p>
      <UiButton v-pending="sending" type="button" @click="sendLink">
        {{ t("jskit.users.security.sendConfirmation") }}
      </UiButton>
      <p v-if="confirmationUrl" class="text-body-medium mt-2 mb-0">
        {{ t("jskit.users.security.confirmationDevelopment") }}
        <a :href="confirmationUrl" class="security-section__link">{{ confirmationUrl }}</a>
      </p>
    </div>
    <p v-if="mode === 'notSet'" class="text-body-medium mb-0">{{ t("jskit.users.security.notSet") }}</p>
    <p v-else-if="mode === 'disabled'" class="text-body-medium mb-0">{{ t("jskit.users.security.disabled") }}</p>
    <p v-else-if="mode === 'unavailable'" class="text-body-medium mb-0">{{ t("jskit.users.security.unavailable") }}</p>
    <v-form v-else novalidate @submit.prevent="changePassword">
      <p class="text-body-medium mb-4">{{ t("jskit.users.security.explain") }}</p>
      <v-text-field
        v-model="currentPassword"
        :error-messages="errors.currentPassword"
        :readonly="saving"
        autocomplete="current-password"
        :label="t('jskit.users.security.currentPassword')"
        type="password"
      />
      <v-text-field
        v-model="newPassword"
        :error-messages="errors.newPassword"
        :readonly="saving"
        autocomplete="new-password"
        :label="t('jskit.users.security.newPassword')"
        type="password"
      />
      <v-text-field
        v-model="confirmPassword"
        :error-messages="errors.confirmPassword"
        :readonly="saving"
        autocomplete="new-password"
        :label="t('jskit.users.security.confirmPassword')"
        type="password"
      />
      <div class="d-flex mt-4">
        <UiButton v-pending="saving" emphasis="high" type="submit">
          {{ saving ? t("jskit.users.security.changing") : t("jskit.users.security.change") }}
        </UiButton>
      </div>
    </v-form>
  </div>
</template>

<style scoped>
.security-section {
  padding: 1rem 0;
  max-width: 600px;
}

.security-section__link {
  overflow-wrap: anywhere;
}
</style>
