import DefaultLoginView from "./views/DefaultLoginView.vue";
import DefaultSignOutView from "./views/DefaultSignOutView.vue";
import DefaultResetPasswordView from "./views/DefaultResetPasswordView.vue";
import DefaultEmailChangeView from "./views/DefaultEmailChangeView.vue";

export { AuthWebClientProvider } from "./providers/AuthWebClientProvider.js";
export { default as DefaultLoginView } from "./views/DefaultLoginView.vue";
export { default as DefaultSignOutView } from "./views/DefaultSignOutView.vue";
export { default as DefaultResetPasswordView } from "./views/DefaultResetPasswordView.vue";
export { default as DefaultEmailChangeView } from "./views/DefaultEmailChangeView.vue";
export { default as AuthProfileWidget } from "./views/AuthProfileWidget.vue";
export { default as AuthProfileMenuLinkItem } from "./views/AuthProfileMenuLinkItem.vue";
export { useSecondFactorStepUp } from "./composables/useSecondFactorStepUp.js";
export { useAuthStore } from "./stores/useAuthStore.js";
export { useAuthGuardRuntime, useAuthOAuthLaunchClient } from "./runtime/inject.js";
export {
  completeOAuthPopupSignIn,
  createPopupOAuthLaunchClient
} from "./runtime/popupOAuthLaunchClient.js";
export {
  completeOAuthCallbackFromCurrentLocation,
  completeOAuthCallbackFromUrl,
  readOAuthCallbackParamsFromUrl
} from "./runtime/oauthCallbackRuntime.js";

const routeComponents = Object.freeze({
  "auth-login": DefaultLoginView,
  "auth-signout": DefaultSignOutView,
  "auth-default-login": DefaultLoginView,
  "auth-reset-password": DefaultResetPasswordView,
  "auth-email-change": DefaultEmailChangeView
});

export { routeComponents };
