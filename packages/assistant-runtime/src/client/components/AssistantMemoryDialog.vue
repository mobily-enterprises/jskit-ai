<script setup>
import { computed, watch } from "vue";
import { useAssistantMemory } from "../composables/useAssistantMemory.js";
import { useJskitText } from "../i18n.js";

const props = defineProps({
  surfaceId: { type: String, required: true }
});
const open = defineModel({ type: Boolean, default: false });
const { t, formatDateTime } = useJskitText();
const memory = useAssistantMemory({ surfaceId: () => props.surfaceId, open });

// Each opening reads the note as it is now.
watch(open, value => {
  if (value) memory.load();
});

function changedLine(entry) {
  if (!entry.revision) return t("jskit.assistant.runtime.memory.neverChanged");
  return t("jskit.assistant.runtime.memory.lastChanged", {
    name: entry.updatedByName || t("jskit.assistant.runtime.memory.someone"),
    time: entry.updatedAt ? formatDateTime(entry.updatedAt) : ""
  });
}

const lastChanged = computed(() => changedLine(memory.memory.value));
const conflictLine = computed(() => memory.conflict.value ? changedLine(memory.conflict.value) : "");

async function save() {
  if (await memory.save()) open.value = false;
}
</script>

<template>
  <v-dialog v-model="open" max-width="640" scrollable :aria-label="t('jskit.assistant.runtime.memory.title')">
    <v-card class="assistant-memory">
      <v-card-title>{{ t("jskit.assistant.runtime.memory.title") }}</v-card-title>
      <v-card-subtitle class="assistant-memory__subtitle">{{ t("jskit.assistant.runtime.memory.subtitle") }}</v-card-subtitle>
      <v-card-text>
        <v-skeleton-loader v-if="memory.loading.value" type="paragraph" :aria-label="t('jskit.assistant.runtime.memory.loading')" />
        <template v-else>
          <v-textarea
            v-model="memory.draft.value"
            :label="t('jskit.assistant.runtime.memory.label')"
            variant="outlined"
            rows="8"
            auto-grow
            :counter="memory.maxCharacters"
            :readonly="memory.saving.value"
            :error-messages="memory.tooLong.value ? [t('jskit.assistant.runtime.memory.tooLong', { max: memory.maxCharacters })] : []"
          />
          <p class="assistant-memory__changed">{{ lastChanged }}</p>
          <v-alert v-if="memory.conflict.value" type="warning" variant="tonal" density="compact" role="status">
            {{ t("jskit.assistant.runtime.memory.conflict", { changed: conflictLine }) }}
          </v-alert>
          <p v-if="memory.error.value" class="assistant-memory__error" role="alert">{{ memory.error.value }}</p>
        </template>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn v-if="memory.conflict.value" variant="text" :disabled="memory.saving.value" @click="memory.discard">
          {{ t("jskit.assistant.runtime.memory.discard") }}
        </v-btn>
        <v-btn variant="text" @click="open = false">{{ t("jskit.assistant.runtime.surface.close") }}</v-btn>
        <v-btn
          color="primary"
          :disabled="!memory.available.value || memory.loading.value || memory.saving.value || memory.tooLong.value || (!memory.changed.value && !memory.conflict.value)"
          @click="save"
        >
          {{ t(memory.saving.value ? "jskit.assistant.runtime.memory.saving" : "jskit.assistant.runtime.memory.save") }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<style scoped>
.assistant-memory__subtitle { white-space: normal; }
.assistant-memory__changed { font-size: .85rem; margin: 0 0 .5rem; color: rgba(var(--v-theme-on-surface), .75); }
.assistant-memory__error { color: rgb(var(--v-theme-error)); font-size: .85rem; margin: .25rem 0; overflow-wrap: anywhere; }
</style>
