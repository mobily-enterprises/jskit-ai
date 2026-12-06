import {
  computed,
  inject,
  onBeforeUnmount,
  onMounted,
  ref
} from "vue";
import {
  SHELL_WEB_PLACEMENT_RUNTIME_KEY,
  useWebPlacementContext
} from "@jskit-ai/shell-web/client/placement";

const ACCOUNT_SETTINGS_SECTION_TARGET = "account-settings:sections";
const EMPTY_ACCOUNT_SETTINGS_SECTIONS = Object.freeze([]);
// The icon of each section the account-settings pattern places, for a placement that names none. Any other section
// without one takes the settings icon, so every entry of the list has its tile.
const ACCOUNT_SETTINGS_SECTION_ICONS = Object.freeze({
  profile: "$person",
  preferences: "$tune",
  notifications: "$notifications",
  // push-web's notifications on phones and browsers (push.web.settings.section).
  push: "$notifications",
  "sign-in-methods": "$key",
  // users-web's password change (users.web.account.security).
  security: "$lock",
  "delete-account": "$delete"
});
const ACCOUNT_SETTINGS_SECTION_ICON = "$settings";
// The line under the title of each section the account-settings pattern places, for a placement that names none, as a
// message key. Any other section without one shows its title alone.
const ACCOUNT_SETTINGS_SECTION_SUMMARIES = Object.freeze({
  profile: "jskit.users.accountSettings.summary.profile",
  preferences: "jskit.users.accountSettings.summary.preferences",
  notifications: "jskit.users.accountSettings.summary.notifications",
  push: "jskit.users.accountSettings.summary.push",
  "sign-in-methods": "jskit.users.accountSettings.summary.signInMethods",
  security: "jskit.users.accountSettings.summary.security",
  "delete-account": "jskit.users.accountSettings.summary.deleteAccount"
});

// A section title is plain text, a message key or { key, fallback, params };
// the settings host renders it with useJskitText().text().
function normalizeSectionTitle(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value.key || value.fallback ? Object.freeze({ ...value }) : "";
  }
  return String(value || "").trim();
}

// A section's icon: its placement's (an icon alias such as "$person"), else users-web's for its own sections, else the
// settings icon.
function resolveSectionIcon(value, icon) {
  const named = String(icon || "").trim();
  if (named) {
    return named;
  }
  return Object.hasOwn(ACCOUNT_SETTINGS_SECTION_ICONS, value) ? ACCOUNT_SETTINGS_SECTION_ICONS[value] : ACCOUNT_SETTINGS_SECTION_ICON;
}

// A section's summary: its placement's (plain text, a message key or { key, fallback, params }), else users-web's for its
// own sections, else "".
function resolveSectionSummary(value, summary) {
  const named = normalizeSectionTitle(summary);
  if (named) {
    return named;
  }
  return Object.hasOwn(ACCOUNT_SETTINGS_SECTION_SUMMARIES, value) ? ACCOUNT_SETTINGS_SECTION_SUMMARIES[value] : "";
}

// The props the account settings read for themselves; a placement's others are its section's own.
const HOST_PROPS = Object.freeze(["value", "title", "icon", "summary", "usesSharedRuntime"]);

function normalizeAccountSettingsSectionEntry(entry = null) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return null;
  }

  const props = entry?.props && typeof entry.props === "object" && !Array.isArray(entry.props)
    ? entry.props
    : {};
  const value = String(props.value || entry.value || "").trim().toLowerCase();
  const title = normalizeSectionTitle(props.title || entry.title);
  const component = entry.component;
  if (!value || !title || !component) {
    return null;
  }

  return Object.freeze({
    value,
    title,
    icon: resolveSectionIcon(value, props.icon || entry.icon),
    summary: resolveSectionSummary(value, props.summary || entry.summary),
    component,
    order: Number.isFinite(Number(entry.order)) ? Number(entry.order) : 500,
    usesSharedRuntime: props.usesSharedRuntime === true || entry.usesSharedRuntime === true,
    props: Object.freeze(Object.fromEntries(Object.entries(props).filter(([name]) => !HOST_PROPS.includes(name))))
  });
}

function sortAccountSettingsSections(entries = []) {
  return Object.freeze(
    [...entries].sort((left, right) => {
      const orderDelta = left.order - right.order;
      if (orderDelta !== 0) {
        return orderDelta;
      }
      return left.value.localeCompare(right.value);
    })
  );
}

function resolveAccountSettingsSections(entries = []) {
  const normalized = [];

  for (const entry of Array.isArray(entries) ? entries : []) {
    const resolved = normalizeAccountSettingsSectionEntry(entry);
    if (!resolved) {
      continue;
    }

    normalized.push(resolved);
  }

  const sorted = sortAccountSettingsSections(normalized);
  const seen = new Set();
  const deduplicated = [];
  for (const entry of sorted) {
    if (seen.has(entry.value)) {
      continue;
    }

    seen.add(entry.value);
    deduplicated.push(entry);
  }

  return Object.freeze(deduplicated);
}

function stopListening() {}

function useAccountSettingsSections() {
  /** @type {import("../types.js").AccountSectionsPlacementRuntime} */
  const placementRuntime = inject(SHELL_WEB_PLACEMENT_RUNTIME_KEY);
  const { context: placementContext } = useWebPlacementContext();
  const revision = ref(placementRuntime.getRevision());
  let unsubscribe = stopListening;

  onMounted(() => {
    unsubscribe = placementRuntime.subscribe((event = {}) => {
      const nextRevision = Number(event.revision);
      revision.value = Number.isInteger(nextRevision) ? nextRevision : revision.value + 1;
    });
  });

  onBeforeUnmount(() => {
    unsubscribe();
    unsubscribe = stopListening;
  });

  return computed(() => {
    void revision.value;
    const placements = placementRuntime.getPlacements({
      surface: "account",
      target: ACCOUNT_SETTINGS_SECTION_TARGET,
      context: placementContext.value
    });
    return resolveAccountSettingsSections(placements);
  });
}

export {
  ACCOUNT_SETTINGS_SECTION_TARGET,
  EMPTY_ACCOUNT_SETTINGS_SECTIONS,
  normalizeAccountSettingsSectionEntry,
  resolveAccountSettingsSections,
  sortAccountSettingsSections,
  useAccountSettingsSections
};
