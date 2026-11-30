<script setup>
import { ref } from "vue";
import { useShellWebErrorRuntime } from "@jskit-ai/shell-web/client/error";

// A side drawer laid out as an assistant's: Minimise and Close in its header at the top, its conversation, and its
// composer at the bottom, all in the drawer's own content. Decline, in the conversation, reports a message while the
// drawer stays open; Close counts each close, so a test sees every press arrive.
const errorRuntime = useShellWebErrorRuntime();
const drawer = ref(false);
const closes = ref(0);

function decline() {
  errorRuntime.report({
    source: "fixture.drawer-feedback.decline",
    message: "Declined.",
    intent: "action-feedback",
    severity: "info",
    channel: "snackbar"
  });
}

function close() {
  drawer.value = false;
  closes.value += 1;
}
</script>

<template>
  <section class="d-flex align-center ga-2 pa-4">
    <v-btn variant="text" data-testid="fixture-open-drawer" @click="drawer = true">Ask the assistant</v-btn>
    <output data-testid="fixture-drawer-closes">{{ closes }}</output>
    <v-navigation-drawer
      v-model="drawer"
      temporary
      location="end"
      :width="360"
      data-testid="fixture-side-drawer"
    >
      <div class="drawer-feedback-page__sheet">
        <div class="drawer-feedback-page__header" data-testid="fixture-drawer-header">
          <span class="text-title-medium">Assistant</span>
          <v-spacer />
          <v-btn icon="$minus" variant="text" aria-label="Minimise" @click="drawer = false" />
          <v-btn icon="$close" variant="text" aria-label="Close" @click="close" />
        </div>
        <div class="drawer-feedback-page__conversation">
          <p>Send the reminder to every member?</p>
          <v-btn variant="tonal" @click="decline">Decline</v-btn>
        </div>
        <div class="drawer-feedback-page__composer" data-testid="fixture-drawer-composer">
          <v-text-field label="Message" hide-details density="compact" />
          <v-btn variant="text">Send</v-btn>
        </div>
      </div>
    </v-navigation-drawer>
  </section>
</template>

<style scoped>
.drawer-feedback-page__sheet {
  display: flex;
  flex-direction: column;
  height: 100%;
}

.drawer-feedback-page__header,
.drawer-feedback-page__composer {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 8px 8px 8px 16px;
}

.drawer-feedback-page__conversation {
  flex: 1;
  padding: 16px;
}
</style>
