<script setup>
import { ref } from "vue";
import AssistantQuestionInputs from "../../src/client/conversation/AssistantQuestionInputs.vue";
// An assistant's two questions: one with possible answers (a select), one answered in free text.
const questions = [
  { name: "q1", number: 1, label: "Which density?", choices: [{ value: "Compact", selectLabel: "Compact" }, { value: "Comfortable", selectLabel: "Comfortable" }] },
  { name: "q2", number: 2, label: "What should the page be called?", choices: [] }
];
const answers = ref({});
</script>
<template>
  <v-app>
    <v-main>
      <AssistantQuestionInputs v-model:answers="answers" :questions="questions" />
    </v-main>
  </v-app>
</template>
