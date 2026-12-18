<script setup>
import {
  shellNavigationLinkProps,
  useShellNavigationLink
} from "../composables/useShellNavigationLink.js";
import ShellNavigationItem from "./ShellNavigationItem.vue";

const props = defineProps(shellNavigationLinkProps);
const { resolvedBadge, resolvedLabel, resolvedShortLabel, resolvedTarget, resolvedIcon } = useShellNavigationLink(props);
</script>

<template>
  <ShellNavigationItem
    v-if="resolvedTarget.href"
    :label="resolvedLabel"
    :short-label="resolvedShortLabel"
    :href="resolvedTarget.href"
    :same-origin="resolvedTarget.sameOrigin"
    :icon="resolvedIcon"
    :badge="resolvedBadge"
    :disabled="props.disabled"
    :exact="props.exact"
  />
</template>
