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

        <!-- A sign-out that failed is this page's own state, above its Retry, in one tonal error banner with its icon:
             what it means for this device is its title, then the reason and what to do. -->
        <v-alert
          v-if="status === 'error'"
          type="error"
          variant="tonal"
          class="mb-4"
          data-testid="auth-signout-error"
          :title="t('jskit.auth.signOut.stillSignedIn')"
          :text="`${errorMessage || t('jskit.auth.signOut.failed')} ${t('jskit.auth.signOut.tryAgainBeforeLeaving')}`"
        />

        <!-- Retry is the page's main action, as wide as the card like every auth screen's. The way on is the app, named
             with its home icon: a device still signed in reaches it, and one signed out meets sign-in on the way. -->
        <template v-if="status === 'error'">
          <UiButton block emphasis="high" class="text-none" @click="retrySignOut">
            {{ t("jskit.auth.signOut.retry") }}
          </UiButton>
          <div class="mt-4 d-flex justify-center">
            <UiButton emphasis="low" icon="$home" class="text-none" @click="goToLogin">
              {{ t("jskit.auth.signOut.goToApp") }}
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

/* The banner's title is title-medium: a line under the page's headline, not a second headline. */
.signout-content :deep(.v-alert-title) {
  font-size: 1rem;
  font-weight: 500;
  letter-spacing: 0.009375rem;
  line-height: 1.5rem;
}

/* The title starts where every auth screen's does: no browser margin above it. */
.signout-title {
  margin-top: 0;
}

/* Material 3's compact window margin, 16px on each side. */
.signout-content--mobile {
  padding: calc(24px + var(--auth-screen-top-inset, 0px)) 16px calc(32px + env(safe-area-inset-bottom, 0px));
}
</style>
