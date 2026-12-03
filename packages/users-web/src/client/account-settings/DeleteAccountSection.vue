<script setup>
import { ref } from "vue";
import { useAuthOAuthLaunchClient } from "@jskit-ai/auth-web/client";
import { signOutAppCredentials } from "@jskit-ai/http-runtime/client";
import { getHttpWebClient } from "@jskit-ai/http-web/client";
import { useJskitText } from "../i18n.js";

// Deleting the signed-in person's own account, from the account settings (App Store guideline 5.1.1(v)): the password
// (empty for an account that signs in with Google or Apple, which needs a recent sign-in instead), then
// DELETE /api/account. An account linked to Apple asks the phone's Apple sheet for a fresh code, which revokes it at
// Apple. A store subscription is the store's to cancel. Place it at `account-settings:sections` as
// `users.web.account.delete`, with value "delete-account".
const { t, serverMessage } = useJskitText();
const launch = useAuthOAuthLaunchClient();

const confirming = ref(false);
const password = ref("");
const deleting = ref(false);
const error = ref("");

const STORE_SUBSCRIPTIONS = Object.freeze({
  apple: "https://apps.apple.com/account/subscriptions",
  google: "https://play.google.com/store/account/subscriptions"
});

function request(body) {
  return getHttpWebClient().request("/api/account", { method: "DELETE", body });
}

async function deleteAccount() {
  deleting.value = true;
  error.value = "";
  const body = password.value ? { password: password.value } : {};
  try {
    try {
      await request(body);
    } catch (refusal) {
      if (refusal?.code !== "auth.local.account.appleReauthRequired") throw refusal;
      const appleAuthorizationCode = await launch.reauthorizeNatively("apple");
      if (!appleAuthorizationCode) throw refusal;
      await request({ ...body, appleAuthorizationCode });
    }
    // Inside an app its tokens are forgotten; on the web this does nothing.
    await signOutAppCredentials().catch(() => {});
    globalThis.location?.assign("/");
  } catch (refusal) {
    error.value = serverMessage(refusal, t("jskit.users.deleteAccount.failed"));
  } finally {
    deleting.value = false;
  }
}
</script>

<template>
  <div class="delete-account-section">
    <p class="text-body-1 mb-4">{{ t("jskit.users.deleteAccount.explain") }}</p>
    <v-alert type="info" variant="tonal" class="mb-4">
      {{ t("jskit.users.deleteAccount.subscriptions") }}
      <div class="mt-2">
        <a :href="STORE_SUBSCRIPTIONS.apple" target="_blank" rel="noopener" class="mr-4">{{ t("jskit.users.deleteAccount.appleSubscriptions") }}</a>
        <a :href="STORE_SUBSCRIPTIONS.google" target="_blank" rel="noopener">{{ t("jskit.users.deleteAccount.googleSubscriptions") }}</a>
      </div>
    </v-alert>
    <v-btn v-if="!confirming" color="error" variant="tonal" @click="confirming = true">{{ t("jskit.users.deleteAccount.start") }}</v-btn>
    <v-form v-else novalidate @submit.prevent="deleteAccount">
      <v-text-field
        v-model="password"
        type="password"
        autocomplete="current-password"
        :label="t('jskit.users.deleteAccount.password')"
        :hint="t('jskit.users.deleteAccount.passwordHint')"
        persistent-hint
        :disabled="deleting"
      />
      <v-alert v-if="error" type="error" variant="tonal" class="my-4" role="alert">{{ error }}</v-alert>
      <div class="d-flex ga-2 mt-4">
        <v-btn type="submit" color="error" :loading="deleting">{{ t("jskit.users.deleteAccount.confirm") }}</v-btn>
        <v-btn variant="text" :disabled="deleting" @click="confirming = false">{{ t("jskit.users.deleteAccount.cancel") }}</v-btn>
      </div>
    </v-form>
  </div>
</template>

<style scoped>
.delete-account-section {
  padding: 1rem 0;
}
</style>
