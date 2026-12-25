<script setup>
import ShellTabLinkItem from "@jskit-ai/shell-web/client/components/ShellTabLinkItem";

const props = defineProps({
  // A message key, { key, fallback } or plain text, as the shell link takes.
  label: {
    type: [String, Object],
    default: ""
  },
  // The navigation bar's label when `label` is wider than a phone's slot.
  shortLabel: {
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
  surface: {
    type: String,
    default: ""
  },
  scopedSuffix: {
    type: String,
    default: "/"
  },
  unscopedSuffix: {
    type: String,
    default: "/"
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
  <ShellTabLinkItem v-bind="props" />
</template>
