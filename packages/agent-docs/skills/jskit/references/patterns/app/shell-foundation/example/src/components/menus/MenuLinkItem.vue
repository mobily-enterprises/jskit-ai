<script setup>
import ShellMenuLinkItem from "@jskit-ai/shell-web/client/components/ShellMenuLinkItem";

const props = defineProps({
  // A message key, { key, fallback } or plain text, as the shell link takes.
  label: {
    type: [String, Object],
    default: ""
  },
  to: {
    type: String,
    default: ""
  },
  icon: {
    type: String,
    default: ""
  },
  disabled: {
    type: Boolean,
    default: false
  },
  exact: {
    type: Boolean,
    default: false
  }
});
</script>

<template>
  <ShellMenuLinkItem v-bind="props" />
</template>
