<script setup>
import { ref } from "vue";
import { VAlert, VBtn, VDialog, VIcon, VProgressLinear } from "vuetify/components";
import { vPending } from "@jskit-ai/shell-web/client/directives/vPending";
import { useJskitText } from "../i18n.js";

// The "Updating…" screen: full screen and persistent while the app replaces screens the server refused as too old
// (426 naming its bundle), until the current bundle starts. When the phone can't fetch it, the screen says so and
// offers Try again in place of the progress bar.
const props = defineProps({
  mobile: { type: /** @type {import("vue").PropType<import("../types.js").MobileCapability>} */ (Object), required: true }
});
const { t } = useJskitText();
const retrying = ref(false);

async function tryAgain() {
  retrying.value = true;
  try {
    await props.mobile.liveUpdates.forceUpdate();
  } finally {
    retrying.value = false;
  }
}
</script>

<template>
  <VDialog :model-value="props.mobile.liveUpdates.updating.value" fullscreen persistent :scrim="false">
    <div class="app-updating bg-surface d-flex flex-column align-center justify-center text-center pa-6" role="status" aria-live="polite">
      <div class="app-updating__tile bg-primary-container rounded-xl d-flex align-center justify-center mb-6">
        <VIcon icon="$download" size="40" color="on-primary-container" />
      </div>
      <h1 class="text-headline-small mb-3">{{ t("jskit.mobile.updating.title") }}</h1>
      <p class="text-body-large text-on-surface-variant mb-8">{{ t("jskit.mobile.updating.body") }}</p>
      <template v-if="props.mobile.liveUpdates.updateFailed.value || retrying">
        <VAlert v-if="!retrying" type="error" variant="tonal" class="app-updating__alert mb-6" role="alert" :text="t('jskit.mobile.updating.failed')" />
        <VBtn v-pending="retrying" color="primary" variant="flat" @click="tryAgain">
          {{ retrying ? t("jskit.mobile.updating.trying") : t("jskit.mobile.updating.tryAgain") }}
        </VBtn>
      </template>
      <VProgressLinear v-else indeterminate color="primary" rounded class="app-updating__progress" />
    </div>
  </VDialog>
</template>

<style scoped>
.app-updating {
  min-height: 100%;
}

.app-updating__tile {
  height: 80px;
  width: 80px;
}

.app-updating__alert {
  max-width: 360px;
}

.app-updating__progress {
  max-width: 240px;
}
</style>
