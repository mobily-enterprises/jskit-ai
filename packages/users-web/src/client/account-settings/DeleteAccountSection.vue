<script setup>
import { useAuthOAuthLaunchClient } from "@jskit-ai/auth-web/client";
import SecondFactorDialog from "@jskit-ai/auth-web/client/views/SecondFactorDialog";
import { signOutAppCredentials } from "@jskit-ai/http-runtime/client";
import { getHttpWebClient } from "@jskit-ai/http-web/client";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";
import { useShellWebErrorRuntime } from "@jskit-ai/shell-web/client/error";
import { useShellUi } from "@jskit-ai/shell-web/client/ui";
import { useDeleteAccount } from "../composables/useDeleteAccount.js";
import { useJskitText } from "../i18n.js";

// Deleting the signed-in person's own account, from the account settings (App Store guideline 5.1.1(v)); its steps are
// useDeleteAccount's. A store subscription is the store's to cancel, which a notice says with links to each store's
// subscriptions, unless the placement's props say the app sells none (`storeSubscriptions: false`). Place it at
// `account-settings:sections` as `users.web.account.delete`, with value "delete-account". Each refusal is emitted as
// `refused` ({ status, code, message, field, error }), which the placement's props reach as `onRefused`.
const props = defineProps({
  storeSubscriptions: { type: Boolean, default: true }
});
const emit = defineEmits(["refused"]);
const { t } = useJskitText();
// The app's kit's buttons, as JSKIT's sign-in screens draw theirs. Confirm keeps v-pending, not the kit's pending:
// while the account is deleted it stays focusable and reads "Deleting your account…".
const { Button: UiButton } = useShellUi();
const launch = useAuthOAuthLaunchClient();
const errorRuntime = useShellWebErrorRuntime();
const { confirming, password, deleting, passwordError, secondFactor, start, cancel, deleteAccount } = useDeleteAccount({
  request: (body) => getHttpWebClient().request("/api/account", { method: "DELETE", body }),
  reauthorizeNatively: (provider) => launch.reauthorizeNatively(provider),
  forgetAppCredentials: signOutAppCredentials,
  leave: () => globalThis.location?.assign("/"),
  // A refusal goes to the shell's snackbar, which never pushes the form's actions down.
  report: (message) => errorRuntime.report({
    source: "users-web.delete-account",
    message,
    intent: "action-feedback",
    severity: "error",
    channel: "snackbar",
    dedupeKey: `users-web.delete-account:${message}`,
    dedupeWindowMs: 3000
  }),
  refused: (refusal) => emit("refused", refusal)
});

const STORE_SUBSCRIPTIONS = Object.freeze({
  apple: "https://apps.apple.com/account/subscriptions",
  google: "https://play.google.com/store/account/subscriptions"
});
</script>

<template>
  <div class="delete-account-section">
    <p class="text-body-medium mb-4">{{ t("jskit.users.deleteAccount.explain") }}</p>
    <v-alert v-if="props.storeSubscriptions" type="info" variant="tonal" class="mb-4">
      {{ t("jskit.users.deleteAccount.subscriptions") }}
      <div class="mt-2">
        <a :href="STORE_SUBSCRIPTIONS.apple" target="_blank" rel="noopener" class="mr-4">{{ t("jskit.users.deleteAccount.appleSubscriptions") }}</a>
        <a :href="STORE_SUBSCRIPTIONS.google" target="_blank" rel="noopener">{{ t("jskit.users.deleteAccount.googleSubscriptions") }}</a>
      </div>
    </v-alert>
    <UiButton v-if="!confirming" tone="danger" icon="$delete" @click="start">{{ t("jskit.users.deleteAccount.start") }}</UiButton>
    <v-form v-else novalidate @submit.prevent="deleteAccount">
      <v-text-field
        v-model="password"
        type="password"
        autocomplete="current-password"
        :label="t('jskit.users.deleteAccount.password')"
        :hint="t('jskit.users.deleteAccount.passwordHint')"
        :error-messages="passwordError"
        persistent-hint
        autofocus
        :readonly="deleting"
      />
      <div class="d-flex ga-2 mt-4">
        <UiButton v-pending="deleting" emphasis="high" tone="danger" type="submit">
          {{ deleting ? t("jskit.users.deleteAccount.deleting") : t("jskit.users.deleteAccount.confirm") }}
        </UiButton>
        <UiButton emphasis="low" :disabled="deleting" @click="cancel">{{ t("jskit.users.deleteAccount.cancel") }}</UiButton>
      </div>
    </v-form>
    <SecondFactorDialog :open="secondFactor.open.value" @verified="secondFactor.verified" @cancel="secondFactor.cancel" />
  </div>
</template>

<style scoped>
.delete-account-section {
  padding: 1rem 0;
}
</style>
