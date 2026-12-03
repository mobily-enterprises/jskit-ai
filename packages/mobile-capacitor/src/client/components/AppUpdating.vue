<script setup>
import { VDialog, VProgressLinear } from "vuetify/components";
import { useJskitText } from "../i18n.js";

// The "Updating…" screen: full screen and persistent while the app replaces screens the server refused as too old
// (426 naming its bundle), until the current bundle starts.
const props = defineProps({
  mobile: { type: /** @type {import("vue").PropType<import("../types.js").MobileCapability>} */ (Object), required: true }
});
const { t } = useJskitText();
</script>

<template>
  <VDialog :model-value="props.mobile.liveUpdates.updating.value" fullscreen persistent :scrim="false">
    <div class="app-updating bg-surface d-flex flex-column align-center justify-center text-center pa-6" role="status" aria-live="polite">
      <h1 class="text-headline-small mb-3">{{ t("jskit.mobile.updating.title") }}</h1>
      <p class="text-body-large text-on-surface-variant mb-8">{{ t("jskit.mobile.updating.body") }}</p>
      <VProgressLinear indeterminate color="primary" rounded class="app-updating__progress" />
    </div>
  </VDialog>
</template>

<style scoped>
.app-updating {
  min-height: 100%;
}

.app-updating__progress {
  max-width: 240px;
}
</style>
