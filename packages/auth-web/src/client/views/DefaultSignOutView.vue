<template>
  <AuthScreen class="signout-screen" :class="{ 'signout-screen--mobile': isMobileViewport }">
    <template v-if="$slots.brand" #brand="brand">
      <slot name="brand" v-bind="brand" />
    </template>
    <v-card
      class="signout-card"
      :class="{ 'signout-card--mobile': isMobileViewport }"
      variant="flat"
      :rounded="isMobileViewport ? false : undefined"
    >
      <v-card-text class="signout-content" :class="{ 'signout-content--mobile': isMobileViewport }">
        <!-- The title is the page's state: signing out, or a sign-out that did not finish. -->
        <h1 class="signout-title mb-3" :class="text.title">
          {{ status === "error" ? t("jskit.auth.signOut.failedTitle") : t("jskit.auth.signOut.title") }}
        </h1>

        <template v-if="status === 'pending'">
          <p class="on-surface-variant mb-4">{{ t("jskit.auth.signOut.pending") }}</p>
          <v-progress-linear indeterminate color="primary" :aria-label="t('jskit.auth.signOut.pending')" />
        </template>

        <!-- A sign-out that failed is this page's own state, beside its Retry: what it means for this device, and the
             reason as a tonal error banner with its icon. -->
        <p v-if="status === 'error'" class="on-surface-variant mb-4" :class="text.body">{{ t("jskit.auth.signOut.failedExplain") }}</p>
        <v-alert
          v-if="status === 'error'"
          type="error"
          variant="tonal"
          class="mb-4"
          data-testid="auth-signout-error"
          :text="errorMessage || t('jskit.auth.signOut.failedTryAgain')"
        />

        <!-- Retry is the page's main action, as wide as the card like every auth screen's. The way on is the app: a
             device still signed in reaches it, and one signed out meets sign-in on the way. -->
        <template v-if="status === 'error'">
          <UiButton block emphasis="high" size="large" class="text-none" @click="retrySignOut">
            {{ t("jskit.auth.signOut.retry") }}
          </UiButton>
          <div class="mt-4 d-flex justify-center">
            <UiButton emphasis="low" class="text-none" @click="goToLogin">
              {{ t("jskit.auth.signOut.backToApp") }}
            </UiButton>
          </div>
        </template>
      </v-card-text>
    </v-card>
  </AuthScreen>
</template>

<script setup>
import { useDisplay } from "vuetify";
import { useShellUi } from "@jskit-ai/shell-web/client/ui";
import AuthScreen from "./AuthScreen.vue";
import { useSignOutView } from "../composables/useSignOutView.js";
import { useJskitText } from "../i18n.js";

// Under 600px (a phone) the card is the screen; wider, it is a card on the surface.
const { mobile: isMobileViewport } = useDisplay({ mobileBreakpoint: 600 });
const { t } = useJskitText();
// The application's button and type classes, or Material 3's (shell-web's UI kit).
const { Button: UiButton, text } = useShellUi();
const { status, errorMessage, retrySignOut, goToLogin } = useSignOutView();
</script>

<style scoped>
.signout-card {
  width: min(520px, 100%);
}

/* On a phone the card is the screen below the brand row, if any. */
.signout-card--mobile {
  flex: 1 0 auto;
  width: 100%;
}

.signout-content {
  padding: 28px;
}

/* The title starts where every auth screen's does: no browser margin above it. */
.signout-title {
  margin-top: 0;
}

.signout-content--mobile {
  padding: calc(24px + var(--auth-screen-top-inset, 0px)) 20px calc(32px + env(safe-area-inset-bottom, 0px));
}
</style>
