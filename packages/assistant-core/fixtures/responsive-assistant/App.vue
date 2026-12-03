<script setup>
import { computed, ref } from "vue";
import AssistantConversationElement from "../../src/client/conversation/AssistantConversationElement.vue";
import { conversationTurnsFromMessages } from "../../src/shared/conversation/turns.js";
import { mergeConversationStream } from "../../src/shared/conversation/streaming.js";
const draft = ref("");
const error = ref("");
const reloads = ref(0);
const query = new URLSearchParams(location.search);
const visible = ref(!query.has("initial-hidden"));
const retainWhenHidden = query.has("retain-hidden");
const mounted = ref(true);
const controls = query.has("controls");
const deferredHistory = query.has("history");
const pagedHistory = query.has("paged-history");
const streaming = query.has("streaming");
const liveText = ref("");
const liveMessage = computed(() => ({ messageId: "stream-answer", role: "assistant", text: liveText.value, status: "inProgress" }));
const scope = ref("one");
const loadingMore = ref(false);
const loadMoreError = ref("");
const historyRequests = ref(0);
const hasMoreBefore = ref(controls);
let completeHistory = null;
function historyPage(first) {
  return Array.from({ length: 20 }, (_, index) => ["user", "assistant"].map(role => ({
    id: `${role}-${first + index}`, role, status: "completed",
    text: `${role} message ${first + index}. A deliberately detailed update keeps the conversation tall enough to exercise the real overflow container.`
  }))).flat();
}
const messages = ref(Array.from({ length: 70 }, (_, index) => ({
  id: `message-${index}`, role: index % 2 ? "assistant" : "user", status: "completed",
  text: `Conversation line ${index + 1}: responsive scroll containment keeps the composer visible.\n\nMore text with **formatting**, a [link](https://example.com), and a_long_word_that_must_wrap_in_narrow_panes_without_overflow.`
})));
if (controls) messages.value[0].text = messages.value[0].text.repeat(4);
if (pagedHistory) messages.value = historyPage(21);
if (streaming) messages.value.push({ id: "stream-question", role: "user", text: "Show the answer as it arrives." });
if (query.has("withdrawn")) {
  messages.value.push({ id: "withdrawn-question", role: "user", text: "Book Friday at ten." },
    { id: "withdrawn-answer", role: "assistant", status: "completed", text: "Friday at ten is booked: the booking system confirmed it.",
      withdrawn: { text: "I've booked Friday at ten, and a_long_unbroken_booking_reference_that_must_wrap_inside_a_phone_width_pane is yours.", check: "unsupported" } });
}
function finishStream() {
  messages.value.push({ ...liveMessage.value, status: "completed" });
  liveText.value = "";
}
function finishHistory(error = "") {
  loadMoreError.value = error;
  if (!error) {
    if (pagedHistory) {
      messages.value.unshift(...historyPage(1));
      hasMoreBefore.value = false;
    } else {
      messages.value.unshift({ id: `older-${historyRequests.value}`, role: "assistant", text: "Older conversation paragraph. ".repeat(40), status: "completed" });
    }
  }
  loadingMore.value = false;
  completeHistory({ changed: !error });
  completeHistory = null;
}
const adapter = computed(() => ({
  conversation: {
    visible: visible.value,
    retainWhenHidden,
    error: error.value,
    errorReloadable: true,
    turns: mergeConversationStream(conversationTurnsFromMessages(messages.value), { messages: [liveMessage.value] }), scrollKey: scope.value,
    hasMoreBefore: hasMoreBefore.value, loadingMore: loadingMore.value, loadMoreError: loadMoreError.value
  },
  composer: { draft: draft.value, canSend: Boolean(draft.value.trim()), rows: 2 },
  actions: {
    setDraft(value) { draft.value = value; },
    reload() { reloads.value += 1; error.value = ""; },
    submit() { draft.value = ""; },
    loadMore({ complete }) {
      historyRequests.value += 1;
      loadingMore.value = true;
      loadMoreError.value = "";
      completeHistory = complete;
      if (!deferredHistory) finishHistory();
    }
  }
}));
</script>
<template>
  <v-app>
    <v-main>
      <main class="assistant-responsive-fixture" :class="{ 'assistant-responsive-fixture--paged': pagedHistory }">
        <nav v-if="streaming">
          <button @click="liveText += 'Growing answer. '">Receive text</button>
          <button @click="finishStream">Finish answer</button>
        </nav>
        <nav v-if="controls">
          <button @click="visible = !visible">Toggle visibility</button>
          <button @click="scope = scope === 'one' ? 'two' : 'one'">Change conversation</button>
          <button @click="messages.push({ id: `added-${messages.length}`, role: 'assistant', text: 'New reply. '.repeat(30), status: 'completed' })">Append reply</button>
          <button v-if="query.has('update-errors')" @click="error = 'Conversation updates are temporarily unavailable. Reload to reconnect; the assistant may still be working.'">Show update error</button>
          <button v-if="retainWhenHidden" @click="mounted = !mounted">Toggle mount</button>
        </nav>
        <nav v-if="deferredHistory">
          <button :disabled="!loadingMore" @click="finishHistory()">Complete history load</button>
          <button :disabled="!loadingMore" @click="finishHistory('History unavailable')">Fail history load</button>
          <button @click="hasMoreBefore = false">Exhaust history</button>
          <output>History requests: {{ historyRequests }}</output>
        </nav>
        <AssistantConversationElement v-if="mounted" v-show="visible" :adapter="adapter" :data-error-reloads="reloads" class="assistant-responsive-fixture__conversation" />
      </main>
    </v-main>
  </v-app>
</template>
<style>
html, body, #app { height: 100%; margin: 0; min-height: 0; }
.assistant-responsive-fixture { display: flex; flex-direction: column; height: 100dvh; min-height: 0; padding: .5rem; }
.assistant-responsive-fixture--paged { width: min(420px, 100%); margin: auto; }
.assistant-responsive-fixture nav { display: flex; flex: 0 0 auto; flex-wrap: wrap; gap: 1rem; }
.assistant-responsive-fixture__conversation { flex: 1 1 auto; }
</style>
