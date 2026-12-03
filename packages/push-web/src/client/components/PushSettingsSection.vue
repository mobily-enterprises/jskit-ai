<script setup>
import { onMounted } from "vue";
import { getHttpWebClient } from "@jskit-ai/http-web/client";
import ShellPageAction from "@jskit-ai/shell-web/client/components/ShellPageAction";
import ShellPageActions from "@jskit-ai/shell-web/client/components/ShellPageActions";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";
import { useShellWebErrorRuntime } from "@jskit-ai/shell-web/client/error";
import { usePushClient } from "../PushClientProvider.js";
import { usePushSettings } from "../composables/usePushSettings.js";
import { useJskitText } from "../i18n.js";

// The account settings' notifications on phones and browsers: this device on or off, the kinds a person wants, text
// shown or not, quiet hours, and the devices that get them. Place it at `account-settings:sections` as
// `push.web.settings.section`.
const push = usePushClient();
const { t, text } = useJskitText();
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const errorRuntime = useShellWebErrorRuntime();
// A command's failure goes to the shell's snackbar, which never pushes the form down.
const report = (message) => errorRuntime.report({
  source: "push-web.settings",
  message,
  intent: "action-feedback",
  severity: "error",
  channel: "snackbar",
  dedupeKey: `push-web.settings:${message}`,
  dedupeWindowMs: 3000
});
const {
  status, loadError, fieldErrors, saving, deviceBusy, deviceOn, devices, removing, deviceLabel, form, hasUnsavedEdits,
  load, toggleDevice, setKind, save, removeDevice
} = usePushSettings({ push, request: (path, options) => getHttpWebClient().request(path, options), timeZone, report });

onMounted(load);
</script>

<template>
  <div class="push-settings">
    <div v-if="status === 'loading'" aria-busy="true">
      <v-skeleton-loader type="list-item-two-line, list-item, list-item, list-item" />
    </div>
    <v-alert v-else-if="status === 'error'" type="error" variant="tonal">
      {{ loadError }}
      <template #append>
        <v-btn variant="text" @click="load">{{ t("jskit.push.settings.tryAgain") }}</v-btn>
      </template>
    </v-alert>
    <template v-else>
      <ShellPageActions>
        <ShellPageAction
          primary
          :label="saving ? t('jskit.push.settings.saving') : t('jskit.push.settings.save')"
          type="submit"
          form="push-settings-form"
          :pending="saving"
          :disabled="!hasUnsavedEdits"
        />
      </ShellPageActions>
      <v-switch
        v-if="push.available"
        v-pending="deviceBusy"
        :model-value="deviceOn"
        :label="t('jskit.push.settings.thisDevice')"
        :loading="deviceBusy"
        color="primary"
        hide-details
        @update:model-value="toggleDevice"
      />
      <p v-else class="text-body-medium text-on-surface-variant">{{ t("jskit.push.settings.thisDeviceUnavailable") }}</p>

      <v-form id="push-settings-form" novalidate @submit.prevent="save">
        <h2 v-if="push.kinds.length" class="text-title-medium mt-6 mb-2">{{ t("jskit.push.settings.kinds") }}</h2>
        <v-switch
          v-for="kind in push.kinds"
          :key="kind.id"
          :model-value="!form.kindsOff.includes(kind.id)"
          :label="text(kind.label)"
          color="primary"
          hide-details
          :disabled="saving"
          @update:model-value="(on) => setKind(kind.id, on)"
        />
        <v-switch v-model="form.showText" :label="t('jskit.push.settings.showText')" color="primary" hide-details :disabled="saving" />
        <h2 class="text-title-medium mt-6 mb-2">{{ t("jskit.push.settings.quietHours") }}</h2>
        <div class="push-settings__quiet">
          <v-text-field
            v-model="form.quietFrom"
            type="time"
            :label="t('jskit.push.settings.quietFrom')"
            :error-messages="fieldErrors.quietFrom"
            :disabled="saving"
          />
          <v-text-field
            v-model="form.quietTo"
            type="time"
            :label="t('jskit.push.settings.quietTo')"
            :error-messages="fieldErrors.quietTo"
            :disabled="saving"
          />
        </div>
        <p class="text-body-medium text-on-surface-variant">{{ t("jskit.push.settings.quietHint", { timeZone }) }}</p>
      </v-form>

      <h2 class="text-title-medium mt-6 mb-2">{{ t("jskit.push.settings.devices") }}</h2>
      <p v-if="!devices.length" class="push-settings__empty text-body-medium text-on-surface-variant">
        <v-icon icon="$notifications" color="on-surface-variant" />
        {{ t("jskit.push.settings.noDevices") }}
      </p>
      <v-list v-else lines="one">
        <v-list-item v-for="device in devices" :key="device.id" prepend-icon="$notifications" :title="deviceLabel(device)">
          <template #append>
            <v-btn
              v-pending="removing.has(device.id)"
              icon="$delete"
              variant="text"
              :aria-label="t('jskit.push.settings.remove', { label: deviceLabel(device) })"
              @click="removeDevice(device.id)"
            />
          </template>
        </v-list-item>
      </v-list>
    </template>
  </div>
</template>

<style scoped>
.push-settings {
  padding: 1rem 0;
}

.push-settings__empty {
  align-items: center;
  display: flex;
  gap: 0.75rem;
}

.push-settings__quiet {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 1rem;
}
</style>
