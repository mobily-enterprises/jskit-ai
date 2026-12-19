<script setup>
import { computed, getCurrentInstance, inject } from "vue";
import { useLink } from "vue-router";
import {
  NO_SHELL_NAVIGATION_PRESENTATION,
  NO_VUETIFY_ICONS,
  NO_VUETIFY_LIST,
  SHELL_NAVIGATION_PRESENTATION_KEY,
  VUETIFY_ICONS_KEY,
  VUETIFY_LIST_KEY,
  filledIconAlias
} from "../support/navigationPresentation.js";
import { activateShellNavigationLinkOnSpace } from "../support/navigationLinkKeyboard.js";
import { rootScopeAttributes } from "../support/rootScope.js";

// One navigation destination as Material 3 draws it where it sits: a drawer item (a 56dp pill), a rail item (icon in a
// 56x32 indicator with its label below) or a list item. The active destination's icon is filled. In a list (the
// drawer's, the rail's, a settings section's) it is a list item holding its link: Vuetify makes the item itself the
// link, and a list holds only list items (WCAG 1.3.1). Attributes land on the link, with the scope Vue gives the
// component's root, so the scoped rules of the template that gives it a class reach the link inside the list item.
defineOptions({ inheritAttrs: false });

const props = defineProps({
  label: {
    type: String,
    default: ""
  },
  // The rail's label where the full one is too long for it, as the navigation bar's; the full label stays the link's
  // accessible name and is the whole rail item's tooltip.
  shortLabel: {
    type: String,
    default: ""
  },
  href: {
    type: String,
    default: ""
  },
  sameOrigin: {
    type: Boolean,
    default: true
  },
  icon: {
    type: String,
    default: ""
  },
  // The destination's count as resolveNavigationBadge resolves it ({ content, color, name }), or null for none: the rail
  // draws it on the icon, the drawer as a trailing count, and its name is the link's accessible name.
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

/** @type {{ value: string }} */
const presentation = inject(SHELL_NAVIGATION_PRESENTATION_KEY, NO_SHELL_NAVIGATION_PRESENTATION);
/** @type {{ aliases?: Record<string, unknown> }} */
const iconOptions = inject(VUETIFY_ICONS_KEY, NO_VUETIFY_ICONS);
const link = useLink({ to: computed(() => (props.sameOrigin && props.href) || "/") });
const active = computed(() =>
  props.sameOrigin && Boolean(props.exact ? link.isExactActive.value : link.isActive.value)
);
const displayIcon = computed(() => (active.value ? filledIconAlias(props.icon, iconOptions.aliases) : props.icon));
const rail = computed(() => presentation.value === "rail");
const railLabel = computed(() => props.shortLabel || props.label);
/** @type {object | null} */
const list = inject(VUETIFY_LIST_KEY, NO_VUETIFY_LIST);
// Vuetify gives an item in a list the role "link" when it links somewhere, and "listitem" when it doesn't.
const listItem = computed(() => Boolean(list && props.href));

// What holds an item outside a list: nothing, the link stands alone.
const Unwrapped = (_props, { slots }) => slots.default();
Unwrapped.inheritAttrs = false;
const scope = rootScopeAttributes(getCurrentInstance());
</script>

<template>
  <component
    :is="listItem ? 'div' : Unwrapped"
    :role="listItem ? 'listitem' : undefined"
    :class="listItem ? ['shell-navigation-item', { 'shell-navigation-item--rail': rail }] : undefined"
  >
    <v-list-item
      v-if="rail"
      class="shell-menu-link-item shell-menu-link-item--rail"
      :to="props.sameOrigin ? props.href : undefined"
      :href="props.sameOrigin ? undefined : props.href"
      :active="active"
      :disabled="props.disabled"
      :ripple="false"
      :aria-label="props.badge?.name || (railLabel !== props.label ? props.label : undefined)"
      v-bind="{ ...scope, ...$attrs }"
      @keydown.space="activateShellNavigationLinkOnSpace"
    >
      <span class="shell-menu-link-item__indicator">
        <v-badge
          v-if="displayIcon && props.badge"
          class="shell-navigation-badge"
          :content="props.badge.content"
          :color="props.badge.color"
          aria-hidden="true"
        >
          <v-icon :icon="displayIcon" />
        </v-badge>
        <v-icon v-else-if="displayIcon" :icon="displayIcon" />
      </span>
      <span class="shell-menu-link-item__rail-label">{{ railLabel }}</span>
      <!-- Where the rail shows a short label, the whole item (icon included) shows the full one as a tooltip, on hover and
           keyboard focus. -->
      <v-tooltip v-if="railLabel !== props.label" activator="parent" location="end" :text="props.label" />
    </v-list-item>
    <v-list-item
      v-else
      class="shell-menu-link-item"
      :title="props.label"
      :to="props.sameOrigin ? props.href : undefined"
      :href="props.sameOrigin ? undefined : props.href"
      :prepend-icon="displayIcon || undefined"
      :active="active"
      :disabled="props.disabled"
      :aria-label="props.badge?.name"
      v-bind="{ ...scope, ...$attrs }"
      @keydown.space="activateShellNavigationLinkOnSpace"
    >
      <template v-if="props.badge" #append>
        <span class="shell-navigation-badge-text" aria-hidden="true">{{ props.badge.content }}</span>
      </template>
    </v-list-item>
  </component>
</template>

<style scoped>
/* A nav list spaces each item but its first 4dp below the one before (Vuetify's `.v-list--nav
   .v-list-item:not(:first-child)`). In its list item the item is always a first child, so the list item keeps that
   spacing; the rail spaces its destinations itself. */
.v-list--nav .shell-navigation-item:not(.shell-navigation-item--rail, :first-child) {
  margin-top: 4px;
}

.shell-menu-link-item {
  --v-activated-opacity: 0;
  border-radius: 9999px;
  color: rgb(var(--v-theme-on-surface-variant));
  min-height: 56px;
}

.shell-menu-link-item :deep(.v-list-item-title) {
  font-size: 0.875rem;
  font-weight: 500;
  letter-spacing: 0.00625rem;
  line-height: 1.25rem;
}

.shell-menu-link-item:not(.shell-menu-link-item--rail).v-list-item--active {
  background: rgb(var(--v-theme-secondary-container));
  color: rgb(var(--v-theme-on-secondary-container));
}

.shell-menu-link-item :deep(.v-list-item__prepend > .v-icon) {
  opacity: 1;
}

.shell-menu-link-item--rail {
  background: transparent;
  border-radius: 0;
  min-height: 56px;
  padding: 0;
}

.shell-menu-link-item--rail > :deep(.v-list-item__overlay) {
  display: none;
}

.shell-menu-link-item--rail :deep(.v-list-item__content) {
  align-items: center;
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow: visible;
}

.shell-menu-link-item__indicator {
  align-items: center;
  border-radius: 16px;
  display: flex;
  height: 32px;
  justify-content: center;
  position: relative;
  width: 56px;
}

/* The state layer takes the pill's shape itself, so the pill clips nothing: a badge stands past its top edge. */
.shell-menu-link-item__indicator::before {
  background: currentColor;
  border-radius: inherit;
  content: "";
  inset: 0;
  opacity: 0;
  position: absolute;
  transition: opacity 200ms cubic-bezier(0.2, 0, 0, 1);
}

.shell-menu-link-item--rail:hover .shell-menu-link-item__indicator::before {
  opacity: var(--v-hover-opacity);
}

.shell-menu-link-item--rail:focus-visible .shell-menu-link-item__indicator::before,
.shell-menu-link-item--rail:active .shell-menu-link-item__indicator::before {
  opacity: var(--v-focus-opacity);
}

.shell-menu-link-item--rail.v-list-item--active .shell-menu-link-item__indicator {
  background: rgb(var(--v-theme-secondary-container));
  color: rgb(var(--v-theme-on-secondary-container));
}

/* A rail label is shown in full: one wider than the rail wraps to a second line between its words, as Material 3's rail
   labels do, and only a label that needs a third line ends the second in an ellipsis. A word is never broken: one
   wider than the rail ends in an ellipsis. */
.shell-menu-link-item__rail-label {
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  display: -webkit-box;
  font-size: 0.75rem;
  font-weight: 500;
  hyphens: manual;
  letter-spacing: 0.03125rem;
  line-height: 1rem;
  max-width: calc(var(--shell-navigation-rail-width, 80px) - 8px);
  overflow: hidden;
  overflow-wrap: normal;
  text-align: center;
  text-overflow: ellipsis;
  white-space: normal;
  word-break: normal;
}

.shell-menu-link-item--rail.v-list-item--active .shell-menu-link-item__rail-label {
  color: rgb(var(--v-theme-on-surface));
}

/* Material 3's navigation drawer badge label: label-large text after the destination's label. */
.shell-navigation-badge-text {
  font-size: 0.875rem;
  font-weight: 500;
  letter-spacing: 0.00625rem;
  line-height: 1.25rem;
}
</style>
