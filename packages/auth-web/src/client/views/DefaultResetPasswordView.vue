<template>
  <AuthScreen class="reset-screen" :class="{ 'reset-screen--mobile': isMobileViewport }">
    <template v-if="$slots.brand" #brand="brand">
      <slot name="brand" v-bind="brand" />
    </template>
    <v-card
      class="reset-card"
      :class="{ 'reset-card--mobile': isMobileViewport }"
      variant="flat"
      :rounded="isMobileViewport ? false : undefined"
    >
      <v-card-text class="reset-content" :class="{ 'reset-content--mobile': isMobileViewport }">
        <!-- A hidden title is still the page's one h1, read by screen readers; the header keeps its space only for what
             shows. -->
        <div class="reset-header" :class="{ 'mb-5': !titleHidden || status === 'ready' }">
          <h1 class="reset-title" :class="[text.title, { 'd-sr-only': titleHidden }]">{{ t("jskit.auth.resetPassword.title") }}</h1>
          <p v-if="status === 'ready'" class="on-surface-variant mb-0" :class="[{ 'mt-2': !titleHidden }, text.body]">
            {{ t("jskit.auth.resetPassword.subtitle") }}
          </p>
        </div>

        <v-alert v-if="errorMessage" type="error" variant="tonal" class="mb-4">
          {{ errorMessage }}
        </v-alert>

        <v-alert v-if="status === 'done'" type="success" variant="tonal" class="mb-4">
          {{ t("jskit.auth.resetPassword.done") }}
        </v-alert>

        <v-progress-linear v-if="status === 'checking'" indeterminate color="primary" class="mb-4" />

        <v-form v-if="status === 'ready'" @submit.prevent="submitReset" novalidate>
          <v-text-field
            v-model="password"
            :label="t('jskit.auth.resetPassword.newPassword')"
            :type="showPassword ? 'text' : 'password'"
            variant="outlined"
            autocomplete="new-password"
            :prepend-inner-icon="icons.password || undefined"
            :append-inner-icon="showPassword ? '$visibilityOff' : '$visibility'"
            :hint="passwordRule"
            persistent-hint
            class="reset-field--rule"
            :error-messages="passwordError"
            @click:append-inner="showPassword = !showPassword"
          />
          <v-text-field
            v-model="confirmPassword"
            :label="t('jskit.auth.resetPassword.confirmPassword')"
            :type="showConfirmPassword ? 'text' : 'password'"
            variant="outlined"
            autocomplete="new-password"
            :prepend-inner-icon="icons.confirmPassword || undefined"
            :append-inner-icon="showConfirmPassword ? '$visibilityOff' : '$visibility'"
            :error-messages="confirmPasswordError"
            @click:append-inner="showConfirmPassword = !showConfirmPassword"
          />
          <!-- Always offered: pressed too early, it says why beside each field and sends nothing. -->
          <UiButton block emphasis="high" type="submit" :pending="loading">
            {{ t("jskit.auth.resetPassword.submit") }}
          </UiButton>
          <div class="switch-row mt-4 d-flex flex-wrap align-center ga-3">
            <span class="on-surface-variant">{{ t("jskit.auth.login.rememberedPassword") }}</span>
            <UiButton emphasis="low" icon="$login" href="/auth/login">
              {{ t("jskit.auth.resetPassword.backToSignIn") }}
            </UiButton>
          </div>
        </v-form>

        <!-- Updated: signing in is the next step. -->
        <UiButton v-if="status === 'done'" block emphasis="high" icon="$login" href="/auth/login">
          {{ t("jskit.auth.resetPassword.backToSignIn") }}
        </UiButton>

        <!-- A link that no longer works: a new one, or signing in. -->
        <div v-if="status === 'error'" class="d-flex flex-wrap ga-2">
          <UiButton emphasis="high" href="/auth/login?mode=forgot">
            {{ t("jskit.auth.resetPassword.requestNewLink") }}
          </UiButton>
          <UiButton emphasis="low" icon="$login" href="/auth/login">
            {{ t("jskit.auth.resetPassword.backToSignIn") }}
          </UiButton>
        </div>
      </v-card-text>
    </v-card>
  </AuthScreen>
</template>

<script setup>
import { computed } from "vue";
import { useDisplay } from "vuetify";
import { AUTH_PASSWORD_MIN_LENGTH } from "@jskit-ai/auth-core/shared/authConstraints";
import { useShellUi } from "@jskit-ai/shell-web/client/ui";
import AuthScreen from "./AuthScreen.vue";
import { useResetPasswordView } from "../composables/useResetPasswordView.js";
import { namesAuthFields, resolveAuthFieldIcons } from "../lib/authFieldIcons.js";
import { useJskitText } from "../i18n.js";

const props = defineProps({
  // Each field's leading icon, by field (password, confirmPassword), as an icon alias: a field left out keeps JSKIT's,
  // and "" draws none.
  fieldIcons: {
    type: /** @type {import("vue").PropType<import("../types.js").AuthFieldIcons>} */ (Object),
    default: () => ({}),
    validator: namesAuthFields
  },
  // "hidden" draws the card's title visually hidden, for an app whose screen already says what it is for; it stays the
  // page's h1.
  titleVisibility: { type: String, default: "visible", validator: (value) => ["visible", "hidden"].includes(value) }
});
const icons = computed(() => resolveAuthFieldIcons(props.fieldIcons));
const titleHidden = computed(() => props.titleVisibility === "hidden");

// Under 600px (a phone) the card is the screen; wider, it is a card on the surface.
const { mobile: isMobileViewport } = useDisplay({ mobileBreakpoint: 600 });
const { t } = useJskitText();
// The application's button and type classes, or Material 3's (shell-web's UI kit).
const { Button: UiButton, text } = useShellUi();
const {
  status,
  loading,
  errorMessage,
  password,
  confirmPassword,
  showPassword,
  showConfirmPassword,
  passwordError,
  confirmPasswordError,
  submitReset
} = useResetPasswordView();
// The new password's rule, shown under the field before anything is typed.
const passwordRule = computed(() => t("jskit.auth.password.minLengthHint", { min: AUTH_PASSWORD_MIN_LENGTH }));
</script>

<style scoped>
.reset-card {
  width: min(520px, 100%);
}

/* A field that states a rule under it keeps that rule apart from the next field. */
.reset-field--rule :deep(.v-input__details) {
  padding-bottom: 8px;
}

/* On a phone the card is the screen below the brand row, if any. */
.reset-card--mobile {
  flex: 1 0 auto;
  width: 100%;
}

.reset-content {
  padding: 28px;
}

.reset-content--mobile {
  padding: calc(24px + var(--auth-screen-top-inset, 0px)) 16px calc(32px + env(safe-area-inset-bottom, 0px));
}

.reset-title {
  margin: 0;
  color: rgb(var(--v-theme-on-surface));
}
</style>
