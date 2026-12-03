<script setup>
import { ref } from "vue";
import { VAlert, VBtn, VDialog, VIcon } from "vuetify/components";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";
import { useJskitText } from "../i18n.js";

// The "please update" screen: full screen and persistent once the server refused this app version (426), with one
// action that takes the person to the update.
const props = defineProps({
  mobile: { type: /** @type {import("vue").PropType<import("../types.js").MobileCapability>} */ (Object), required: true }
});
const { t } = useJskitText();
const opening = ref(false);
const failed = ref(false);

async function openStore() {
  opening.value = true;
  failed.value = false;
  try {
    await props.mobile.appShell.openStore({
      appStoreId: props.mobile.config.ios.appStoreId,
      packageName: props.mobile.config.android.packageName
    });
  } catch {
    failed.value = true;
  } finally {
    opening.value = false;
  }
}
</script>

<template>
  <VDialog :model-value="props.mobile.updateRequired.value" fullscreen persistent :scrim="false">
    <div class="app-update-required bg-surface d-flex flex-column align-center justify-center text-center pa-6">
      <div class="app-update-required__tile bg-primary-container rounded-xl d-flex align-center justify-center mb-6">
        <VIcon icon="$refresh" size="40" color="on-primary-container" />
      </div>
      <h1 class="text-headline-small mb-3">{{ t("jskit.mobile.update.title") }}</h1>
      <p class="text-body-large text-on-surface-variant mb-8">{{ t("jskit.mobile.update.body") }}</p>
      <VBtn color="primary" variant="flat" v-pending="opening" @click="openStore">
        {{ opening ? t("jskit.mobile.update.opening") : t("jskit.mobile.update.action") }}
      </VBtn>
      <VAlert v-if="failed" type="error" variant="tonal" class="app-update-required__alert mt-6" role="alert" :text="t('jskit.mobile.update.failed')" />
    </div>
  </VDialog>
</template>

<style scoped>
.app-update-required {
  min-height: 100%;
}

.app-update-required__alert {
  max-width: 360px;
}

.app-update-required__tile {
  height: 80px;
  width: 80px;
}
</style>
