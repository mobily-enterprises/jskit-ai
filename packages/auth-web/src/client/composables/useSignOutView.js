import { computed, onMounted, ref } from "vue";
import {
  useWebPlacementContext,
  resolveAllowedOriginsFromPlacementContext,
  resolveSurfaceNavigationTargetFromPlacementContext
} from "@jskit-ai/shell-web/client/placement";
import { performSignOutRequest } from "../runtime/useSignOut.js";
import { useRequiredAuthGuardRuntime } from "../runtime/inject.js";
import { normalizeAuthReturnToPath } from "../lib/returnToPath.js";
import { useJskitText } from "../i18n.js";

function readReturnToPathFromLocation({ allowedOrigins = [] } = {}) {
  const params = new URLSearchParams(window.location.search || "");
  return normalizeAuthReturnToPath(params.get("returnTo"), "", {
    allowedOrigins
  });
}

function navigateToPath(path, { replace = true } = {}) {
  if (replace) {
    window.location.replace(path);
    return;
  }
  window.location.assign(path);
}

/**
 * The sign-out page without its look: it signs out on mount (`status` "pending", then "success", which opens sign-in
 * with the page's returnTo, or "error" with `errorMessage`), and offers `retrySignOut` and `goToLogin`. A failure is the
 * page's own state, shown beside its Retry: the shell's error runtime is not told, so no banner repeats it.
 * `DefaultSignOutView` renders it in Material 3; an app with its own design system renders it in its own
 * (`@jskit-ai/auth-web/client/composables/useSignOutView`).
 */
export function useSignOutView() {
  const { serverMessage, t } = useJskitText();
  const authGuardRuntime = useRequiredAuthGuardRuntime();
  const { context: placementContext } = useWebPlacementContext();
  const status = ref("pending");
  const errorMessage = ref("");
  // "" sends the browser to sign-in without a returnTo, where the sign-in's own landing applies.
  const returnToPath = ref("");
  const allowedReturnToOrigins = computed(() =>
    resolveAllowedOriginsFromPlacementContext(placementContext.value)
  );

  const loginRoute = computed(() => {
    const loginTarget = resolveSurfaceNavigationTargetFromPlacementContext(placementContext.value, {
      path: "/auth/login",
      surfaceId: "auth"
    });
    if (!returnToPath.value) {
      return loginTarget.href;
    }
    const params = new URLSearchParams({
      returnTo: returnToPath.value
    });
    return `${loginTarget.href}?${params.toString()}`;
  });

  function goToLogin() {
    navigateToPath(loginRoute.value, { replace: false });
  }

  async function executeSignOut() {
    status.value = "pending";
    errorMessage.value = "";

    try {
      await performSignOutRequest({
        authGuardRuntime
      });
      status.value = "success";
      navigateToPath(loginRoute.value, { replace: true });
    } catch (error) {
      status.value = "error";
      errorMessage.value = serverMessage(error, t("jskit.auth.signOut.failed")).trim();
    }
  }

  function retrySignOut() {
    void executeSignOut();
  }

  onMounted(() => {
    returnToPath.value = readReturnToPathFromLocation({
      allowedOrigins: allowedReturnToOrigins.value
    });
    void executeSignOut();
  });

  return {
    status,
    errorMessage,
    retrySignOut,
    goToLogin
  };
}
