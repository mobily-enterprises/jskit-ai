import { computed } from "vue";
import { useRoute } from "vue-router";
import {
  resolveSurfaceIdFromPlacementPathname,
  useWebPlacementContext
} from "../placement/index.js";
import { resolveMenuLinkIcon } from "../lib/menuIcons.js";
import { resolveMenuLinkHref, resolveMenuLinkTarget } from "../support/menuLinkTarget.js";
import { resolveNavigationBadge } from "../support/navigationBadge.js";
import { useJskitText } from "../i18n.js";

const shellNavigationLinkProps = Object.freeze({
  // A message key, { key, fallback } or plain text.
  label: {
    type: [String, Object],
    default: ""
  },
  // The label in the navigation bar, where a phone gives each destination about 68px; as `label`, and `label` when
  // empty. Menus, the rail and the drawer show `label`.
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

/**
 * Surface-aware link resolution shared by the shell menu and tab link items.
 * @param {import("../types.js").ShellNavigationLinkProps} props
 */
function useShellNavigationLink(props) {
  const route = useRoute();
  const { context: placementContext } = useWebPlacementContext();
  const { t, text } = useJskitText();
  const resolvedLabel = computed(() => text(props.label));
  const resolvedShortLabel = computed(() => text(props.shortLabel) || resolvedLabel.value);

  const resolvedTo = computed(() => {
    const currentSurfaceId = resolveSurfaceIdFromPlacementPathname(placementContext.value, route.path);
    return resolveMenuLinkTarget({
      to: props.to,
      surface: props.surface,
      currentSurfaceId,
      currentPathname: route.path,
      placementContext: placementContext.value,
      scopedSuffix: props.scopedSuffix,
      unscopedSuffix: props.unscopedSuffix,
      routeParams: route.params
    });
  });

  const resolvedTarget = computed(() => resolveMenuLinkHref(placementContext.value, resolvedTo.value));

  const resolvedIcon = computed(() =>
    resolveMenuLinkIcon({
      icon: props.icon,
      // Icons follow the English label, so they do not change with the language.
      label: text(props.label, { locale: "en" }),
      to: resolvedTarget.value.href || resolvedTo.value
    })
  );

  const resolvedBadge = computed(() =>
    resolveNavigationBadge({ badge: props.badge, context: placementContext.value, label: resolvedLabel.value, t, text })
  );
  const resolvedShortBadge = computed(() =>
    resolveNavigationBadge({ badge: props.badge, context: placementContext.value, label: resolvedShortLabel.value, t, text })
  );

  return {
    resolvedBadge,
    resolvedShortBadge,
    resolvedLabel,
    resolvedShortLabel,
    resolvedTarget,
    resolvedIcon
  };
}

export {
  shellNavigationLinkProps,
  useShellNavigationLink
};
