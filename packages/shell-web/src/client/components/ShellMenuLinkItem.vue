<script setup>
import { computed } from "vue";
import { useWebPlacementContext } from "../placement/index.js";
import { resolveMenuLinkIcon } from "../lib/menuIcons.js";
import { resolveMenuLinkHref } from "../support/menuLinkTarget.js";
import { resolveNavigationBadge } from "../support/navigationBadge.js";
import ShellNavigationItem from "./ShellNavigationItem.vue";
import { useJskitText } from "../i18n.js";

// The label may be a message key, { key, fallback } or plain text.
const props = defineProps({
  label: {
    type: [String, Object],
    default: ""
  },
  // The navigation bar's shorter label for the same destination: a menu shows the whole label.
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
  // A count on the destination, Material 3's badge: { contextKey, label?, color? }. The placement context holds the
  // count under contextKey and the app keeps it up to date; label words it for assistive technology ("12 urgent"), as
  // `label` does; color is a theme colour role, error by default. Nothing shows at 0 or while the count is unknown.
  badge: {
    type: Object,
    default: null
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

const { context: placementContext } = useWebPlacementContext();
const { t, text } = useJskitText();
const resolvedLabel = computed(() => text(props.label));
const resolvedShortLabel = computed(() => text(props.shortLabel) || resolvedLabel.value);
const resolvedBadge = computed(() =>
  resolveNavigationBadge({ badge: props.badge, context: placementContext.value, label: resolvedLabel.value, t, text })
);

const resolvedTarget = computed(() => resolveMenuLinkHref(placementContext.value, props.to));

const resolvedIcon = computed(() =>
  resolveMenuLinkIcon({
    icon: props.icon,
    // Icons follow the English label, so they do not change with the language.
    label: text(props.label, { locale: "en" }),
    to: resolvedTarget.value.href || props.to
  })
);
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
