<script setup>
import { computed, onMounted, reactive, ref } from "vue";
import { getHttpWebClient } from "@jskit-ai/http-web/client";
import ShellPageAction from "@jskit-ai/shell-web/client/components/ShellPageAction";
import ShellPageActions from "@jskit-ai/shell-web/client/components/ShellPageActions";
import { usePushClient } from "../PushClientProvider.js";
import { useJskitText } from "../i18n.js";

// The account settings' notifications on phones and browsers: this device on or off, the kinds a person wants, text
// shown or not, quiet hours, and the devices that get them. Place it at `account-settings:sections` as
// `push.web.settings.section`.
const push = usePushClient();
const { t, text, serverMessage } = useJskitText();
const request = (path, options) => getHttpWebClient().request(path, options);

const status = ref("loading");
const loadError = ref("");
const actionError = ref("");
const saving = ref(false);
const deviceBusy = ref(false);
const deviceOn = ref(false);
const devices = ref([]);
const saved = ref(null);
const form = reactive({ kindsOff: [], showText: true, quietFrom: "", quietTo: "" });
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const KIND_LABELS = Object.freeze({
  webpush: "jskit.push.settings.kind.webpush",
  apns: "jskit.push.settings.kind.apns",
  fcm: "jskit.push.settings.kind.fcm"
});
const deviceLabel = (device) => device.label || t(KIND_LABELS[device.kind] || KIND_LABELS.webpush);

const hasUnsavedEdits = computed(() => saved.value !== null && JSON.stringify(formBody()) !== JSON.stringify(saved.value));

function formBody() {
  return {
    kindsOff: [...form.kindsOff].sort(),
    showText: form.showText,
    quietFrom: form.quietFrom || null,
    quietTo: form.quietTo || null,
    timeZone: form.quietFrom || form.quietTo ? timeZone : null
  };
}

function showSettings(settings) {
  form.kindsOff = [...settings.kindsOff];
  form.showText = settings.showText;
  form.quietFrom = settings.quietFrom || "";
  form.quietTo = settings.quietTo || "";
  saved.value = formBody();
}

async function load() {
  status.value = "loading";
  try {
    const overview = await request("/api/push", { method: "GET" });
    const current = await push.current();
    devices.value = overview.devices;
    deviceOn.value = Boolean(current) && (await push.permission()) === "granted";
    showSettings(overview.settings);
    status.value = "ready";
  } catch (error) {
    loadError.value = serverMessage(error, t("jskit.push.settings.loadFailed"));
    status.value = "error";
  }
}

async function toggleDevice(on) {
  deviceBusy.value = true;
  actionError.value = "";
  try {
    if (on) await push.enable();
    else await push.disable();
    await load();
  } catch (error) {
    actionError.value = serverMessage(error, t("jskit.push.device.registrationFailed"));
  } finally {
    deviceBusy.value = false;
  }
}

function setKind(id, on) {
  form.kindsOff = on ? form.kindsOff.filter((kind) => kind !== id) : [...new Set([...form.kindsOff, id])];
}

async function save() {
  saving.value = true;
  actionError.value = "";
  try {
    showSettings(await request("/api/push/settings", { method: "PUT", body: formBody() }));
  } catch (error) {
    actionError.value = serverMessage(error, t("jskit.push.settings.loadFailed"));
  } finally {
    saving.value = false;
  }
}

async function removeDevice(id) {
  actionError.value = "";
  try {
    await request(`/api/push/devices/${encodeURIComponent(id)}`, { method: "DELETE" });
    await load();
  } catch (error) {
    actionError.value = serverMessage(error, t("jskit.push.settings.loadFailed"));
  }
}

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
          :label="t('jskit.push.settings.save')"
          type="submit"
          form="push-settings-form"
          :loading="saving"
          :pending="saving"
          :disabled="!hasUnsavedEdits"
        />
      </ShellPageActions>
      <v-alert v-if="actionError" type="error" variant="tonal" class="mb-4" role="alert">{{ actionError }}</v-alert>
      <v-switch
        v-if="push.available"
        :model-value="deviceOn"
        :label="t('jskit.push.settings.thisDevice')"
        :loading="deviceBusy"
        :disabled="deviceBusy"
        color="primary"
        hide-details
        @update:model-value="toggleDevice"
      />
      <p v-else class="text-body-2 text-medium-emphasis">{{ t("jskit.push.settings.thisDeviceUnavailable") }}</p>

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
          <v-text-field v-model="form.quietFrom" type="time" :label="t('jskit.push.settings.quietFrom')" :disabled="saving" />
          <v-text-field v-model="form.quietTo" type="time" :label="t('jskit.push.settings.quietTo')" :disabled="saving" />
        </div>
        <p class="text-body-2 text-medium-emphasis">{{ t("jskit.push.settings.quietHint", { timeZone }) }}</p>
      </v-form>

      <h2 class="text-title-medium mt-6 mb-2">{{ t("jskit.push.settings.devices") }}</h2>
      <p v-if="!devices.length" class="text-body-2 text-medium-emphasis">{{ t("jskit.push.settings.noDevices") }}</p>
      <v-list v-else lines="one">
        <v-list-item v-for="device in devices" :key="device.id" :title="deviceLabel(device)">
          <template #append>
            <v-btn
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

.push-settings__quiet {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 1rem;
}
</style>
