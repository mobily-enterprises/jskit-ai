<template>
  <main class="workspace-invite-landing">
    <v-container class="workspace-invite-landing__container">
      <v-card class="workspace-invite-landing__panel">
        <div v-if="isLoading" class="workspace-invite-landing__state">
          <v-progress-circular color="primary" indeterminate />
        </div>

        <div v-else-if="loadError" class="workspace-invite-landing__state">
          <h1 class="workspace-invite-landing__title text-headline-small">{{ t("jskit.workspaces.inviteLanding.unavailableTitle") }}</h1>
          <p class="text-body-medium on-surface-variant mb-5">{{ loadError }}</p>
          <v-btn color="primary" variant="tonal" :loading="isRefreshing" @click="refreshInvite">{{ t("jskit.workspaces.common.retry") }}</v-btn>
        </div>

        <div v-else-if="isTerminal" class="workspace-invite-landing__state">
          <h1 class="workspace-invite-landing__title text-headline-small">{{ terminalTitle }}</h1>
          <p class="text-body-medium on-surface-variant mb-0">{{ terminalMessage }}</p>
        </div>

        <div v-else class="workspace-invite-landing__content">
          <div class="workspace-invite-landing__header">
            <v-avatar v-if="workspaceAvatarUrl" size="48" :image="workspaceAvatarUrl" />
            <v-avatar v-else size="48" color="primary" variant="tonal">
              {{ workspaceInitial }}
            </v-avatar>
            <div>
              <h1 class="workspace-invite-landing__title text-headline-small">{{ workspaceName }}</h1>
              <p class="text-body-medium on-surface-variant mb-0">
                {{ t("jskit.workspaces.inviteLanding.invitationFor", { email: inviteEmailLabel }) }}
              </p>
            </div>
          </div>

          <!-- Signed in with another address: this workspace may let that account join, once it says so, or not. -->
          <v-alert
            v-if="choice === 'joinAs'"
            type="info"
            variant="tonal"
            class="mb-5"
            data-testid="invite-landing-other-account"
          >
            {{ t("jskit.workspaces.inviteLanding.sentToOther", { invited: inviteEmailLabel, email: authEmail }) }}
          </v-alert>
          <v-alert
            v-else-if="choice === 'invitedAddressOnly'"
            type="warning"
            variant="tonal"
            class="mb-5"
            data-testid="invite-landing-other-account"
          >
            {{ t("jskit.workspaces.inviteLanding.invitedAddressOnly", { invited: inviteEmailLabel, email: authEmail }) }}
          </v-alert>

          <div v-if="choice === 'signIn'" class="workspace-invite-landing__actions">
            <v-btn color="primary" :href="registerUrl">{{ t("jskit.workspaces.inviteLanding.createAccount") }}</v-btn>
            <v-btn variant="outlined" color="secondary" :href="loginUrl">{{ t("jskit.workspaces.inviteLanding.signIn") }}</v-btn>
          </div>

          <div v-else class="workspace-invite-landing__actions">
            <v-btn
              v-if="choice !== 'invitedAddressOnly'"
              color="primary"
              :disabled="isRedeeming"
              :loading="isRedeeming"
              @click="acceptInvite"
            >
              {{ choice === "joinAs" ? t("jskit.workspaces.inviteLanding.joinAs", { email: authEmail }) : t("jskit.workspaces.inviteLanding.accept") }}
            </v-btn>
            <v-btn
              v-if="choice !== 'accept'"
              :variant="choice === 'invitedAddressOnly' ? 'flat' : 'outlined'"
              :color="choice === 'invitedAddressOnly' ? 'primary' : 'secondary'"
              :href="switchAccountUrl"
            >
              {{ t("jskit.workspaces.inviteLanding.useDifferentAccount") }}
            </v-btn>
          </div>

          <p v-if="redeemError" class="text-body-medium text-error mb-0">{{ redeemError }}</p>
        </div>
      </v-card>
    </v-container>
  </main>
</template>

<script setup>
import { computed, onMounted } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useAuthStore } from "@jskit-ai/auth-web/client";
import { useEndpointResource } from "@jskit-ai/http-web/client/composables/useEndpointResource";
import {
  WORKSPACE_INVITATION_RESOLVE_TRANSPORT,
  WORKSPACE_INVITE_REDEEM_TRANSPORT
} from "@jskit-ai/workspaces-core/shared/jsonApiTransports";
import { httpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { inviteLandingChoice, inviteRedeemPayload } from "../lib/inviteLandingChoice.js";
import { useJskitText } from "../i18n.js";

const { t } = useJskitText();

const route = useRoute();
const router = useRouter();
const authStore = useAuthStore();

const token = computed(() => {
  const value = route.params?.token || route.query?.token || "";
  return String(Array.isArray(value) ? value[0] : value).trim();
});
// Signing in comes back to this page as the application routes it (its own invitePath, or the token in the query).
const invitePath = computed(() => route.fullPath);
const inviteQuery = computed(() => ({ token: token.value }));

const inviteResource = useEndpointResource({
  queryKey: computed(() => ["workspaces-web", "invite-landing", token.value]),
  path: "/api/workspace/invitations/resolve",
  enabled: computed(() => Boolean(token.value)),
  client: httpWebClient,
  readQuery: inviteQuery,
  transport: WORKSPACE_INVITATION_RESOLVE_TRANSPORT,
  fallbackLoadError: t("jskit.workspaces.inviteLanding.loadFailed")
});

const redeemResource = useEndpointResource({
  queryKey: computed(() => ["workspaces-web", "invite-landing", "redeem", token.value]),
  path: "/api/workspace/invitations/redeem",
  enabled: false,
  client: httpWebClient,
  writeMethod: "POST",
  transport: WORKSPACE_INVITE_REDEEM_TRANSPORT,
  fallbackSaveError: t("jskit.workspaces.common.acceptInvitationFailed")
});

const invite = computed(() => inviteResource.data.value || {});
const workspace = computed(() => invite.value.workspace || {});
const status = computed(() => String(invite.value.status || "").trim().toLowerCase());
const isAuthenticated = computed(() => authStore.authenticated === true);
const authEmail = computed(() => String(authStore.authState?.email || "").trim().toLowerCase());
const inviteEmail = computed(() => String(invite.value.email || "").trim().toLowerCase());
const inviteEmailLabel = computed(() => invite.value.maskedEmail || inviteEmail.value || t("jskit.workspaces.inviteLanding.invitedEmailFallback"));
const workspaceName = computed(() => String(workspace.value.name || t("jskit.workspaces.inviteLanding.workspaceFallback")).trim());
const workspaceAvatarUrl = computed(() => String(workspace.value.avatarUrl || "").trim());
const workspaceInitial = computed(() => workspaceName.value.slice(0, 1).toUpperCase() || "W");
const isLoading = computed(() => Boolean(inviteResource.isLoading.value));
const isRefreshing = computed(() => Boolean(inviteResource.isFetching.value));
const loadError = computed(() => inviteResource.loadError.value);
const isRedeeming = computed(() => Boolean(redeemResource.isSaving.value));
const redeemError = computed(() => redeemResource.saveError.value);
const isTerminal = computed(() => ["expired", "accepted", "revoked", "not_found"].includes(status.value));
const choice = computed(() => inviteLandingChoice({
  authenticated: isAuthenticated.value,
  authEmail: authEmail.value,
  inviteEmail: inviteEmail.value,
  requiresSameEmail: invite.value.requiresSameEmail
}));
const terminalTitle = computed(() => {
  if (status.value === "expired") {
    return t("jskit.workspaces.inviteLanding.expiredTitle");
  }
  if (status.value === "accepted") {
    return t("jskit.workspaces.inviteLanding.acceptedTitle");
  }
  if (status.value === "revoked") {
    return t("jskit.workspaces.inviteLanding.revokedTitle");
  }
  return t("jskit.workspaces.inviteLanding.unavailableTitle");
});
const terminalMessage = computed(() => {
  if (status.value === "expired") {
    return t("jskit.workspaces.inviteLanding.expiredMessage");
  }
  if (status.value === "accepted") {
    return t("jskit.workspaces.inviteLanding.acceptedMessage");
  }
  if (status.value === "revoked") {
    return t("jskit.workspaces.inviteLanding.revokedMessage");
  }
  return t("jskit.workspaces.inviteLanding.unavailableMessage");
});
const loginUrl = computed(() => buildAuthUrl("login"));
const registerUrl = computed(() => buildAuthUrl("register"));
// Signing out comes back to sign-in, then here.
const switchAccountUrl = computed(() => `/auth/signout?${new URLSearchParams({ returnTo: invitePath.value }).toString()}`);

function buildAuthUrl(mode) {
  const params = new URLSearchParams({
    mode,
    returnTo: invitePath.value,
    invitationToken: token.value
  });
  if (inviteEmail.value) {
    params.set("email", inviteEmail.value);
  }
  return `/auth/login?${params.toString()}`;
}

async function refreshInvite() {
  await inviteResource.reload();
}

async function acceptInvite() {
  if (!token.value || isRedeeming.value || !["accept", "joinAs"].includes(choice.value)) {
    return;
  }

  await redeemResource.save(inviteRedeemPayload({ choice: choice.value, token: token.value, authEmail: authEmail.value }));
  await authStore.refresh();
  const workspaceSlug = String(workspace.value.slug || "").trim();
  if (workspaceSlug) {
    await router.replace(`/w/${encodeURIComponent(workspaceSlug)}`);
    return;
  }
  await refreshInvite();
}

onMounted(() => {
  void authStore.refresh();
});
</script>

<style scoped>
.workspace-invite-landing {
  min-height: 100vh;
  display: flex;
  align-items: center;
  background: rgb(var(--v-theme-surface));
}

.workspace-invite-landing__container {
  max-width: 560px;
}

.workspace-invite-landing__panel {
  padding: 24px;
}

.workspace-invite-landing__state {
  min-height: 180px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: flex-start;
}

.workspace-invite-landing__content {
  display: grid;
  gap: 20px;
}

.workspace-invite-landing__header {
  display: flex;
  align-items: center;
  gap: 16px;
}

.workspace-invite-landing__title {
  margin: 0 0 4px;
}

.workspace-invite-landing__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
}

@media (max-width: 600px) {
  .workspace-invite-landing {
    align-items: stretch;
  }

  .workspace-invite-landing__container {
    padding: 0;
  }

  .workspace-invite-landing__panel {
    border-radius: 0;
    box-shadow: none;
    min-height: 100vh;
  }

  .workspace-invite-landing__actions > * {
    flex: 1 1 100%;
  }
}
</style>
