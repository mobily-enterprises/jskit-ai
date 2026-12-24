<template>
  <AuthScreen class="email-change-screen">
    <template v-if="$slots.brand" #brand="brand">
      <slot name="brand" v-bind="brand" />
    </template>
    <v-card
      class="email-change-card"
      :class="{ 'email-change-card--mobile': isMobileViewport }"
      variant="flat"
      :rounded="isMobileViewport ? false : undefined"
    >
      <v-card-text class="email-change-content" :class="{ 'email-change-content--mobile': isMobileViewport }">
        <h1 class="email-change-title mb-5" :class="text.title">{{ t("jskit.auth.emailChange.title") }}</h1>
        <v-progress-linear v-if="status === 'checking'" indeterminate color="primary" />
        <v-alert v-else :type="status === 'done' ? 'success' : 'error'" variant="tonal">
          {{ message }}
        </v-alert>
        <div v-if="status !== 'checking'" class="mt-4 d-flex justify-end">
          <UiButton emphasis="low" :href="continueTo">
            {{ t("jskit.auth.emailChange.continue") }}
          </UiButton>
        </div>
      </v-card-text>
    </v-card>
  </AuthScreen>
</template>

<script setup>
import { useDisplay } from "vuetify";
import { useShellUi } from "@jskit-ai/shell-web/client/ui";
import AuthScreen from "./AuthScreen.vue";
import { useEmailChangeView } from "../composables/useEmailChangeView.js";
import { useJskitText } from "../i18n.js";

const props = defineProps({
  // Where Continue goes; by default the root of the app's default surface, as for a sign-in without a returnTo.
  fallbackReturnTo: { type: String, default: "" }
});

// Under 600px (a phone) the card is the screen; wider, it is a card on the surface.
const { mobile: isMobileViewport } = useDisplay({ mobileBreakpoint: 600 });
const { t } = useJskitText();
// The application's button and type classes, or Material 3's (shell-web's UI kit).
const { Button: UiButton, text } = useShellUi();
const { status, message, continueTo } = useEmailChangeView({ fallbackReturnTo: props.fallbackReturnTo });
</script>

<style scoped>
.email-change-card {
  width: min(520px, 100%);
}

/* On a phone the card is the screen below the brand row, if any. */
.email-change-card--mobile {
  flex: 1 0 auto;
  width: 100%;
}

.email-change-content {
  padding: 28px;
}

.email-change-content--mobile {
  padding: calc(24px + var(--auth-screen-top-inset, 0px)) 16px calc(32px + env(safe-area-inset-bottom, 0px));
}

/* The title starts where every auth screen's does: no browser margin above it. */
.email-change-title {
  margin-top: 0;
}
</style>
