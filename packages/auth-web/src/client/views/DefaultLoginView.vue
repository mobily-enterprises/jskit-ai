<template>
  <AuthScreen class="login-screen" :class="{ 'login-screen--mobile': isMobileViewport }">
    <template v-if="$slots.brand" #brand="brand">
      <slot name="brand" v-bind="brand" />
    </template>
    <!-- A browser the shell found signed in is on its way to the page it asked for: it is shown no form. -->
    <v-card
      v-if="!redirectingSignedIn"
      class="auth-card"
      :class="{ 'auth-card--mobile': isMobileViewport }"
      variant="flat"
      :rounded="isMobileViewport ? false : undefined"
    >
      <v-card-text class="auth-content" :class="{ 'auth-content--mobile': isMobileViewport }">
        <!-- A hidden title is still the page's one h1, read by screen readers; the header keeps its space only for what
             shows. -->
        <div v-if="authTitle || authSubtitle" class="auth-header" :class="{ 'mb-5': !titleHidden || Boolean(authSubtitle) }">
          <div>
            <h1 v-if="authTitle" class="auth-title" :class="[text.title, { 'd-sr-only': titleHidden }]">{{ authTitle }}</h1>
            <p v-if="authSubtitle" class="on-surface-variant my-0" :class="text.body">{{ authSubtitle }}</p>
          </div>
        </div>

        <!-- Sign in and Register: a Material 3 segmented button, offered only when both are. -->
        <div
          v-if="showModeSwitch"
          class="mode-switch mb-5"
          role="radiogroup"
          :aria-label="t('jskit.auth.login.mode.label')"
          data-testid="auth-mode-switch"
        >
          <v-btn
            data-testid="auth-mode-sign-in"
            class="mode-switch__segment text-none"
            role="radio"
            :aria-checked="isLogin ? 'true' : 'false'"
            :active="isLogin"
            :prepend-icon="isLogin ? '$complete' : undefined"
            variant="text"
            rounded="0"
            @click="switchMode('login')"
          >
            {{ t("jskit.auth.login.mode.signIn") }}
          </v-btn>
          <v-btn
            data-testid="auth-mode-register"
            class="mode-switch__segment text-none"
            role="radio"
            :aria-checked="isRegister ? 'true' : 'false'"
            :active="isRegister"
            :prepend-icon="isRegister ? '$complete' : undefined"
            variant="text"
            rounded="0"
            @click="switchMode('register')"
          >
            {{ t("jskit.auth.login.mode.register") }}
          </v-btn>
        </div>

        <v-form @submit.prevent="submitAuth" novalidate>
          <!-- Confirm your email: the header's one sentence says what happened, and the step its one way on. -->
          <template v-if="isEmailConfirmationPending">
            <v-progress-linear
              v-if="confirmationStep === 'checking'"
              class="mb-5"
              indeterminate
              color="primary"
              data-testid="auth-confirmation-checking"
            />

            <!-- The code from the email: typed or pasted, its eighth character confirms. Letters and digits, so no numeric
                 keyboard; capitals, as the email shows it. -->
            <v-text-field
              v-if="confirmationStep === 'code'"
              v-model="confirmationCode"
              data-testid="auth-confirmation-code"
              :label="t('jskit.auth.login.field.confirmationCode')"
              variant="outlined"
              inputmode="text"
              autocapitalize="characters"
              autocomplete="one-time-code"
              spellcheck="false"
              :prepend-inner-icon="icons.confirmationCode || undefined"
              :error-messages="confirmationFieldError || undefined"
              :hint="confirmationDevCode ? t('jskit.auth.login.confirmEmail.devCode', { code: confirmationDevCode }) : undefined"
              :persistent-hint="Boolean(confirmationDevCode)"
              class="mb-2"
            />

            <v-text-field
              v-if="confirmationStep === 'password'"
              v-model="password"
              data-testid="auth-confirmation-password"
              :label="t('jskit.auth.login.field.password')"
              :type="showPassword ? 'text' : 'password'"
              variant="outlined"
              autocomplete="current-password"
              autofocus
              :prepend-inner-icon="icons.password || undefined"
              :error-messages="confirmationFieldError || undefined"
              :append-inner-icon="showPassword ? '$visibilityOff' : '$visibility'"
              @click:append-inner="togglePasswordVisibility"
              class="mb-2"
            />

            <UiButton
              v-if="confirmationStep === 'code' || confirmationStep === 'password'"
              data-testid="auth-confirmation-submit"
              block
              emphasis="high"
              type="submit"
              :pending="registrationConfirmPending"
            >
              {{ t("jskit.auth.login.confirmEmail.confirm") }}
            </UiButton>
            <UiButton
              v-else-if="confirmationStep === 'expired' || confirmationStep === 'link-expired'"
              data-testid="auth-confirmation-resend"
              block
              emphasis="high"
              :pending="registerConfirmationResendPending"
              @click="resendRegisterConfirmationEmail"
            >
              {{ t(confirmationStep === "expired" ? "jskit.auth.login.confirmEmail.resend" : "jskit.auth.login.confirmEmail.sendNewLink") }}
            </UiButton>
            <UiButton
              v-else-if="confirmationStep === 'confirmed' || confirmationStep === 'same-account' || confirmationStep === 'link-used'"
              data-testid="auth-confirmation-continue"
              block
              emphasis="high"
              @click="continueAfterConfirmation"
            >
              {{ t(confirmationStep === "link-used" ? "jskit.auth.login.backToSignIn" : "jskit.auth.login.confirmEmail.continue") }}
            </UiButton>
            <template v-else-if="confirmationStep === 'other-account'">
              <UiButton
                data-testid="auth-confirmation-other-account"
                block
                emphasis="high"
                class="text-none"
                :pending="registrationConfirmPending"
                @click="confirmOtherAccount"
              >
                {{ t("jskit.auth.login.confirmEmail.confirmAs", { email: pendingEmailConfirmationAddress }) }}
              </UiButton>
              <div class="switch-row mt-2 d-flex flex-wrap justify-center ga-3">
                <UiButton emphasis="low" class="text-none" data-testid="auth-confirmation-stay" @click="stayAsCurrentAccount">
                  {{ t("jskit.auth.login.confirmEmail.stayAs", { email: signedInEmail }) }}
                </UiButton>
              </div>
            </template>

            <!-- The quiet ways out of waiting: a new code, or another address. -->
            <div
              v-if="confirmationStep === 'code' || confirmationStep === 'inbox' || confirmationStep === 'expired'"
              class="switch-row mt-3 d-flex flex-wrap align-center justify-space-between ga-3"
            >
              <UiButton
                v-if="canResendEmailConfirmation && confirmationStep !== 'expired'"
                emphasis="low"
                data-testid="auth-confirmation-resend"
                :pending="registerConfirmationResendPending"
                @click="resendRegisterConfirmationEmail"
              >
                {{ t(confirmationStep === "code" ? "jskit.auth.login.confirmEmail.resend" : "jskit.auth.login.confirmEmail.resendEmail") }}
              </UiButton>
              <UiButton emphasis="low" data-testid="auth-confirmation-different-email" @click="startWithDifferentEmail">
                {{ t("jskit.auth.login.confirmEmail.differentEmail") }}
              </UiButton>
            </div>
          </template>

          <template v-else>
            <div
              v-if="showRememberedAccount"
              class="remembered-account d-flex align-center justify-space-between ga-3 mb-4"
            >
              <div class="remembered-copy flex-grow-1">
                <p class="remembered-title" :class="text.strong">
                  {{ t("jskit.auth.login.rememberedAccount.welcomeBack", { name: rememberedAccountDisplayName }) }}
                </p>
                <p class="remembered-email" :class="text.caption">{{ rememberedAccountMaskedEmail }}</p>
              </div>
              <div class="d-flex flex-wrap justify-end ga-1">
                <UiButton emphasis="low" class="text-none" @click="switchAccount">
                  {{ rememberedAccountSwitchLabel }}
                </UiButton>
                <UiButton emphasis="low" class="text-none" data-testid="auth-remembered-forget" @click="forgetRememberedAccount">
                  {{ t("jskit.auth.login.rememberedAccount.forget") }}
                </UiButton>
              </div>
            </div>

            <div
              v-if="isRegister && needsFirstAccountSetupCode"
              class="first-account-setup mb-4"
              data-testid="auth-first-account-setup"
            >
              <p class="mb-3" :class="text.body">{{ t("jskit.auth.login.firstAccount.explain") }}</p>
              <v-text-field
                v-model="setupCode"
                :label="t('jskit.auth.login.field.setupCode')"
                variant="outlined"
                autocomplete="off"
                :prepend-inner-icon="icons.setupCode || undefined"
                spellcheck="false"
                hide-details="auto"
              />
            </div>

            <v-text-field
              v-if="!isLogin || canUsePasswordLogin"
              v-model="email"
              :label="t('jskit.auth.login.field.email')"
              variant="outlined"
              type="email"
              autocomplete="email"
              :prepend-inner-icon="icons.email || undefined"
              :error-messages="emailErrorMessages"
              @blur="emailTouched = true"
            />

            <v-text-field
              v-if="(isLogin && canUsePasswordLogin) || isRegister"
              v-model="password"
              :label="t('jskit.auth.login.field.password')"
              :type="showPassword ? 'text' : 'password'"
              variant="outlined"
              :autocomplete="isRegister ? 'new-password' : 'current-password'"
              :prepend-inner-icon="icons.password || undefined"
              :hint="isRegister ? passwordRule : undefined"
              :persistent-hint="isRegister"
              :class="{ 'auth-field--rule': isRegister }"
              :error-messages="passwordErrorMessages"
              :append-inner-icon="showPassword ? '$visibilityOff' : '$visibility'"
              @click:append-inner="togglePasswordVisibility"
              @blur="passwordTouched = true"
            />

            <v-text-field
              v-if="isRegister"
              v-model="confirmPassword"
              :label="t('jskit.auth.login.field.confirmPassword')"
              :type="showConfirmPassword ? 'text' : 'password'"
              variant="outlined"
              autocomplete="new-password"
              :prepend-inner-icon="icons.confirmPassword || undefined"
              :error-messages="confirmPasswordErrorMessages"
              :append-inner-icon="showConfirmPassword ? '$visibilityOff' : '$visibility'"
              @click:append-inner="toggleConfirmPasswordVisibility"
              @blur="confirmPasswordTouched = true"
            />

            <!-- Where the reset email goes when not to the address entered: only the server log, or the staging test inbox.
                 It stays after sending. -->
            <p v-if="isForgot && emailDeliveryNotice" class="email-delivery-notice mb-5" :class="text.body" role="status" data-testid="auth-email-delivery-notice">
              {{ emailDeliveryNotice }}
            </p>

            <v-text-field
              v-if="isOtp"
              v-model="otpCode"
              :label="t('jskit.auth.login.field.otpCode')"
              variant="outlined"
              autocomplete="one-time-code"
              :prepend-inner-icon="icons.otpCode || undefined"
              :error-messages="otpCodeErrorMessages"
              @blur="otpCodeTouched = true"
            />

            <div v-if="isLogin && canRequestPasswordRecovery" class="aux-links d-flex flex-wrap justify-end mb-4">
              <UiButton emphasis="low" @click="switchMode('forgot')">
                {{ t("jskit.auth.login.forgotPassword") }}
              </UiButton>
            </div>

            <v-checkbox
              v-if="isLogin || isOtp || isRegister"
              v-model="rememberAccountOnDevice"
              :label="t('jskit.auth.login.rememberedAccount.rememberDevice')"
              :hint="t('jskit.auth.login.rememberedAccount.rememberDeviceHint')"
              persistent-hint
              class="remember-device mb-6"
            />

            <div v-if="isOtp" class="aux-links d-flex justify-end mb-4">
              <UiButton
                type="button"
                emphasis="medium"
                tone="neutral"
                :pending="otpRequestPending"
                @click="requestOtpCode"
              >
                {{ t("jskit.auth.login.sendOtp") }}
              </UiButton>
            </div>

            <!-- Password sign-in paused for this address: the ways forward this app offers besides waiting. -->
            <div
              v-if="isLogin && signInPausedMinutes > 0"
              class="sign-in-paused mb-4"
              role="status"
              data-testid="auth-sign-in-paused"
            >
              <p class="mb-2">{{ t("jskit.auth.login.signInPaused.wait", { count: signInPausedMinutes }) }}</p>
              <template v-if="canRequestPasswordRecovery || canRegister || canUseOAuth">
                <p class="mb-2">{{ t("jskit.auth.login.signInPaused.instead") }}</p>
                <div class="d-flex flex-wrap ga-2">
                  <UiButton v-if="canRequestPasswordRecovery" emphasis="medium" tone="neutral" @click="switchMode('forgot')">
                    {{ t("jskit.auth.login.signInPaused.resetPassword") }}
                  </UiButton>
                  <UiButton v-if="canRegister" emphasis="medium" tone="neutral" @click="switchMode('register')">
                    {{ t("jskit.auth.login.signInPaused.register") }}
                  </UiButton>
                </div>
                <p v-if="canUseOAuth" class="mt-2 mb-0">{{ t("jskit.auth.login.signInPaused.providers") }}</p>
              </template>
            </div>

            <UiButton
              v-if="!isLogin || canUsePasswordLogin"
              data-testid="auth-submit"
              block
              emphasis="high"
              :pending="loading"
              :disabled="!canSubmit"
              type="submit"
            >
              {{ submitLabel }}
            </UiButton>

            <!-- The other ways in come after the form's own submit, set apart by an "or": the providers, and on sign in the
                 code by email. -->
            <template v-if="((isLogin || isRegister) && (canUseOAuth || oauthRetryProvider)) || (isLogin && canUseOtp)">
              <div v-if="!isLogin || canUsePasswordLogin" class="oauth-divider my-4" data-testid="auth-oauth-divider" :class="text.caption">
                <span>{{ t("jskit.auth.login.oauth.divider") }}</span>
              </div>

              <!-- A provider sign-in that took too long: start it again, to the same page. -->
              <UiButton
                v-if="oauthRetryProvider"
                block
                emphasis="medium"
                class="text-none mb-2"
                data-testid="auth-oauth-retry"
                :disabled="loading"
                @click="startOAuthSignIn(oauthRetryProvider)"
              >
                {{ t("jskit.auth.login.oauth.tryAgain", { provider: oauthProviderName(oauthRetryProvider) }) }}
              </UiButton>

              <div v-if="canUseOAuth" class="oauth-actions d-flex flex-column ga-2">
                <UiButton
                  v-for="provider in oauthProviders"
                  :key="provider.id"
                  block
                  emphasis="subtle"
                  tone="neutral"
                  :disabled="loading"
                  class="text-none oauth-provider-button"
                  @click="startOAuthSignIn(provider.id)"
                >
                  <!-- Google's "G" in its four colours, as Google's sign-in branding publishes it: a brand's mark is its own
                       artwork, not an icon in the label's colour. -->
                  <svg
                    v-if="isGoogle(provider)"
                    class="oauth-provider-mark"
                    viewBox="0 0 48 48"
                    aria-hidden="true"
                    focusable="false"
                  >
                    <path v-for="part in GOOGLE_MARK" :key="part.fill" :fill="part.fill" :d="part.d" />
                  </svg>
                  {{ oauthProviderButtonLabel(provider) }}
                </UiButton>
              </div>

              <UiButton
                v-if="isLogin && canUseOtp"
                block
                emphasis="subtle"
                tone="neutral"
                icon="$mail"
                class="text-none mt-2"
                @click="switchMode('otp')"
              >
                {{ t("jskit.auth.login.useOtp") }}
              </UiButton>
            </template>

            <div v-if="isForgot" class="switch-row mt-4 d-flex flex-wrap align-center ga-3">
              <span class="on-surface-variant">{{ t("jskit.auth.login.rememberedPassword") }}</span>
              <UiButton emphasis="low" icon="$login" @click="switchMode('login')">
                {{ t("jskit.auth.login.backToSignIn") }}
              </UiButton>
            </div>

            <div v-else-if="isOtp" class="switch-row mt-4 d-flex flex-wrap align-center ga-3">
              <span class="on-surface-variant">{{ t("jskit.auth.login.otherMethod") }}</span>
              <UiButton emphasis="low" icon="$login" @click="switchMode('login')">
                {{ t("jskit.auth.login.backToSignIn") }}
              </UiButton>
            </div>
          </template>
        </v-form>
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
import { useLoginView } from "../composables/useLoginView.js";
import { namesAuthFields, resolveAuthFieldIcons } from "../lib/authFieldIcons.js";
import { useJskitText } from "../i18n.js";

const props = defineProps({
  // Where a sign-in lands when the address names no returnTo, or one refused as foreign or as a sign-in loop; by
  // default the root of the app's default surface (config.surfaceDefaultId), not a website at "/".
  fallbackReturnTo: { type: String, default: "" },
  // Each field's leading icon, by field (email, password, confirmPassword, otpCode, confirmationCode, setupCode), as an
  // icon alias: a field left out keeps JSKIT's, and "" draws none.
  fieldIcons: {
    type: /** @type {import("vue").PropType<import("../types.js").AuthFieldIcons>} */ (Object),
    default: () => ({}),
    validator: namesAuthFields
  },
  // "hidden" draws the card's title visually hidden in every mode, and "hidden-with-switch" only while the Sign in and
  // Create account switch shows, whose selected segment names the mode; it stays the page's h1.
  titleVisibility: {
    type: String,
    default: "visible",
    validator: (value) => ["visible", "hidden", "hidden-with-switch"].includes(value)
  }
});
const icons = computed(() => resolveAuthFieldIcons(props.fieldIcons));

// Under 600px (a phone) the card is the screen; wider, it is a card on the surface.
const { mobile: isMobileViewport } = useDisplay({ mobileBreakpoint: 600 });
const { t } = useJskitText();
// The application's button and type classes, or Material 3's (shell-web's UI kit).
const { Button: UiButton, text } = useShellUi();

const {
  authTitle,
  authSubtitle,
  isForgot,
  isOtp,
  isLogin,
  isRegister,
  isEmailConfirmationPending,
  redirectingSignedIn,
  canUsePasswordLogin,
  canRegister,
  canRequestPasswordRecovery,
  canUseOtp,
  canUseOAuth,
  canResendEmailConfirmation,
  needsFirstAccountSetupCode,
  emailDeliveryNotice,
  setupCode,
  confirmationStep,
  pendingEmailConfirmationAddress,
  signedInEmail,
  confirmationCode,
  confirmationFieldError,
  confirmationDevCode,
  registrationConfirmPending,
  startWithDifferentEmail,
  continueAfterConfirmation,
  confirmOtherAccount,
  stayAsCurrentAccount,
  showRememberedAccount,
  switchMode,
  rememberedAccountDisplayName,
  rememberedAccountMaskedEmail,
  rememberedAccountSwitchLabel,
  switchAccount,
  forgetRememberedAccount,
  email,
  emailTouched,
  password,
  showPassword,
  passwordTouched,
  confirmPassword,
  showConfirmPassword,
  confirmPasswordTouched,
  otpCode,
  otpCodeTouched,
  rememberAccountOnDevice,
  otpRequestPending,
  registerConfirmationResendPending,
  oauthProviders,
  loading,
  submitLabel,
  emailErrorMessages,
  passwordErrorMessages,
  confirmPasswordErrorMessages,
  otpCodeErrorMessages,
  canSubmit,
  submitAuth,
  requestOtpCode,
  resendRegisterConfirmationEmail,
  startOAuthSignIn,
  oauthProviderButtonLabel,
  signInPausedMinutes,
  oauthRetryProvider
} = useLoginView({ fallbackReturnTo: props.fallbackReturnTo });

// Sign in and Register as a segmented button, offered only when both are.
const showModeSwitch = computed(
  () => !isForgot.value && !isOtp.value && !isEmailConfirmationPending.value && !showRememberedAccount.value && canRegister.value
);
const titleHidden = computed(
  () => props.titleVisibility === "hidden" || (props.titleVisibility === "hidden-with-switch" && showModeSwitch.value)
);

// Google's "G", its four parts in Google's colours (viewBox 0 0 48 48).
const GOOGLE_MARK = Object.freeze([
  {
    fill: "#EA4335",
    d: "M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19" +
      "C12.43 13.72 17.74 9.5 24 9.5z"
  },
  {
    fill: "#4285F4",
    d: "M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6" +
      "c4.51-4.18 7.09-10.36 7.09-17.65z"
  },
  {
    fill: "#FBBC05",
    d: "M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24" +
      "c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
  },
  {
    fill: "#34A853",
    d: "M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91" +
      "l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
  }
]);

// A new password's rule, shown under the field before anything is typed.
const passwordRule = computed(() => t("jskit.auth.password.minLengthHint", { min: AUTH_PASSWORD_MIN_LENGTH }));

function isGoogle(provider) {
  return String(provider?.id || "").toLowerCase() === "google";
}

function oauthProviderName(providerId) {
  return oauthProviders.value.find((provider) => provider.id === providerId)?.label || providerId;
}

function togglePasswordVisibility() {
  showPassword.value = !showPassword.value;
}

function toggleConfirmPasswordVisibility() {
  showConfirmPassword.value = !showConfirmPassword.value;
}
</script>

<style scoped>
.auth-card {
  width: min(520px, 100%);
}

/* On a phone the card is the screen below the brand row, if any. */
.auth-card--mobile {
  flex: 1 0 auto;
  width: 100%;
}

.auth-content {
  padding: 28px;
}

/* The remember checkbox's row is Material 3's 48dp target, and its hint is its supporting text: under the label's
   text, past the 40dp control, and drawn up into the row's foot so it sits with the label, not with Sign in below. */
.remember-device :deep(.v-selection-control) {
  min-height: 48px;
}

.remember-device :deep(.v-input__details) {
  min-height: 0;
  margin-top: -8px;
  padding: 0 0 0 40px;
}

.auth-content--mobile {
  padding: calc(24px + var(--auth-screen-top-inset, 0px)) 16px calc(32px + env(safe-area-inset-bottom, 0px));
}

.auth-title {
  margin: 0 0 8px;
  color: rgb(var(--v-theme-on-surface));
}

/* Material 3's segmented button: one outline, equal segments, the selected one in secondary-container with a check. */
/* Two equal grid columns: the divider sits inside the second segment, so it can't make the segments differ. */
.mode-switch {
  display: grid;
  grid-template-columns: 1fr 1fr;
  height: 40px;
  overflow: hidden;
  border: 1px solid rgb(var(--v-theme-outline));
  border-radius: 9999px;
}

.mode-switch__segment.v-btn {
  min-width: 0;
  height: 100%;
  color: rgb(var(--v-theme-on-surface));
}

.mode-switch__segment + .mode-switch__segment {
  border-inline-start: 1px solid rgb(var(--v-theme-outline));
}

.mode-switch__segment.v-btn--active {
  background-color: rgb(var(--v-theme-secondary-container));
  color: rgb(var(--v-theme-on-secondary-container));
}

/* The fill marks the selection; the state layer stays for hover, focus and press. */
.mode-switch__segment.v-btn--active > .v-btn__overlay {
  opacity: 0;
}

.remembered-account {
  border-radius: 12px;
  background: rgb(var(--v-theme-secondary-container));
  color: rgb(var(--v-theme-on-secondary-container));
}

.first-account-setup {
  border-radius: 12px;
  background: rgb(var(--v-theme-warning-container));
  color: rgb(var(--v-theme-on-warning-container));
  padding: 16px;
}

.remembered-account {
  padding: 12px 16px;
}

.remembered-copy {
  min-width: 0;
}

.remembered-title {
  margin: 0;
}

.remembered-email {
  margin: 2px 0 0;
}

.oauth-provider-button {
  justify-content: center;
}

.oauth-provider-mark {
  flex: none;
  width: 18px;
  height: 18px;
  margin-inline-end: 8px;
}

/* A field that states a rule under it keeps that rule apart from the next field. */
.auth-field--rule :deep(.v-input__details) {
  padding-bottom: 8px;
}

/* "or" between two rules in outline-variant. */
.oauth-divider {
  display: flex;
  align-items: center;
  gap: 16px;
  color: rgb(var(--v-theme-on-surface-variant));
}

.oauth-divider::before,
.oauth-divider::after {
  flex: 1;
  border-top: 1px solid rgb(var(--v-theme-outline-variant));
  content: "";
}

.email-delivery-notice,
.sign-in-paused {
  border-radius: 12px;
  background: rgb(var(--v-theme-surface-container-high));
  color: rgb(var(--v-theme-on-surface));
  padding: 16px;
}
</style>
