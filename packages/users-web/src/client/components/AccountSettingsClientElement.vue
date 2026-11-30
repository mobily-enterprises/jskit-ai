<script setup>
import { computed } from "vue";
import { useRoute } from "vue-router";
import ShellListDetail from "@jskit-ai/shell-web/client/components/ShellListDetail";
import ShellPageAction from "@jskit-ai/shell-web/client/components/ShellPageAction";
import ShellPageActions from "@jskit-ai/shell-web/client/components/ShellPageActions";
import { useShellPageTitle } from "@jskit-ai/shell-web/client/composables/useShellPageTitle";
import { useShellWindowSizeClass } from "@jskit-ai/shell-web/client/composables/useShellWindowSizeClass";
import { usePaths } from "@jskit-ai/shell-web/client/navigation/usePaths";
import { useShellNavigation } from "@jskit-ai/shell-web/client/navigation/useShellNavigation";
import { useAccountSettingsRuntime } from "../composables/useAccountSettingsRuntime.js";
import { useAccountSettingsSections } from "../account-settings/sections.js";
import { useJskitText } from "../i18n.js";

const { t, text } = useJskitText();
const runtime = useAccountSettingsRuntime();
const route = useRoute();
const paths = usePaths();
const sections = useAccountSettingsSections();
// The app bar carries the page's title. Its Up arrow, on a page that declares a parent, is the way out; a Done action
// beside it would be a second back control. Done shows only where Up can't take the person back: a page without a
// parent, an open section beside the list on a wide window (the list is the parent, already in view), or a returnTo
// on another of the app's origins.
useShellPageTitle(() => t("jskit.users.accountSettings.title"));
const { canGoUp } = useShellNavigation();
const doneTarget = computed(() => runtime.backNavigationTarget.value);
const showsDone = computed(() => !canGoUp.value || !doneTarget.value.sameOrigin);
const sectionValues = computed(() => Object.freeze(sections.value.map((section) => section.value)));
const defaultSection = computed(() => {
  if (sectionValues.value.includes("profile")) {
    return "profile";
  }

  return sectionValues.value[0] || "";
});

// Sections are pages: the surface's "/" is the list (/account) and "/<section>" one section (/account/preferences),
// the app's src/pages/account/[section].vue, whose parent is the list. Compact and medium windows show one pane at a
// time, so the list leads to a section and Up returns to it; wide windows show the list beside the open section, or
// beside the first section on the list's own page.
const openSection = computed(() => {
  const value = route.params?.section;
  const section = String(Array.isArray(value) ? value[0] : value || "").trim().toLowerCase();
  return sectionValues.value.includes(section) ? section : "";
});
const { isExpanded, isLarge } = useShellWindowSizeClass();
// The list beside the open section (expanded and large windows), or alone, each row opening its section's page.
const twoPane = computed(() => isExpanded.value || isLarge.value);
const shownSection = computed(() => {
  const value = openSection.value || (twoPane.value ? defaultSection.value : "");
  return sections.value.find((section) => section.value === value) || null;
});

function isShown(section) {
  return shownSection.value?.value === section.value;
}

// A section's page keeps the address's returnTo, where Done leads.
function sectionTarget(value) {
  const returnTo = route.query?.returnTo;
  return { path: paths.page(`/${value}`), query: returnTo ? { returnTo } : {} };
}
</script>

<template>
  <section class="settings-view py-2 py-md-4" :class="{ 'settings-view--two-pane': twoPane }">
    <ShellPageActions v-if="showsDone">
      <ShellPageAction
        :label="t('jskit.users.accountSettings.done')"
        :to="doneTarget.sameOrigin ? doneTarget.href : undefined"
        :href="doneTarget.sameOrigin ? undefined : doneTarget.href"
      />
    </ShellPageActions>
    <div class="settings-panel">
      <div class="settings-panel__body">
        <template v-if="runtime.loadingSettings.value">
          <v-skeleton-loader type="text@2, list-item-two-line@4" class="mb-4" />
          <v-skeleton-loader type="text@2, paragraph, button" />
        </template>
        <div v-else-if="runtime.settingsLoadError.value" class="settings-panel__state">
          <h2 class="text-title-large mb-2">{{ t("jskit.users.accountSettings.loadFailedTitle") }}</h2>
          <p class="text-body-medium on-surface-variant mb-4">{{ runtime.settingsLoadError.value }}</p>
          <v-btn
            color="primary"
            variant="tonal"
            :loading="runtime.refreshingSettings.value"
            @click="runtime.refreshSettings"
          >
            {{ t("jskit.users.accountSettings.retry") }}
          </v-btn>
        </div>
        <template v-else-if="sections.length < 1">
          <p class="text-body-medium on-surface-variant mb-0">{{ t("jskit.users.accountSettings.noSections") }}</p>
        </template>
        <template v-else>
          <v-progress-linear v-if="runtime.refreshingSettings.value" indeterminate class="mb-4" />
          <ShellListDetail :detail-open="Boolean(openSection)">
            <template #list>
              <!-- Whose account this is: its avatar in a container colour, its name and its email. -->
              <div class="settings-account" data-testid="account-settings-account">
                <v-avatar color="primary-container" size="48">
                  <v-img v-if="runtime.profile.avatar.effectiveUrl" :src="runtime.profile.avatar.effectiveUrl" cover />
                  <span v-else class="text-title-medium">{{ runtime.profile.initials.value }}</span>
                </v-avatar>
                <div class="settings-account__names">
                  <p class="settings-account__name text-headline-small">{{ runtime.profile.form.displayName }}</p>
                  <p class="settings-account__email text-body-medium on-surface-variant">{{ runtime.profile.form.email }}</p>
                </div>
              </div>
              <v-list nav class="settings-section-list">
                <!-- A row's name is its section's title; its summary, the line under it, is the row's description. -->
                <v-list-item
                  v-for="section in sections"
                  :key="section.value"
                  class="settings-section-list__item"
                  :to="sectionTarget(section.value)"
                  :active="isShown(section)"
                  :aria-labelledby="`settings-section-${section.value}-title`"
                  :aria-describedby="section.summary ? `settings-section-${section.value}-summary` : undefined"
                >
                  <!-- Each section is headed by its tonal icon tile, as Material 3's finished screen heads a section; the
                       open section's tile joins its pill, the selected item's indicator, its icon in on-secondary-container. -->
                  <template #prepend>
                    <v-avatar
                      :color="isShown(section) ? undefined : 'primary-container'"
                      :class="{ 'settings-section-list__tile--open': isShown(section) }"
                      rounded="lg"
                      size="40"
                    >
                      <v-icon
                        :icon="section.icon"
                        :color="isShown(section) ? 'on-secondary-container' : 'on-primary-container'"
                        size="24"
                      />
                    </v-avatar>
                  </template>
                  <template #title>
                    <span :id="`settings-section-${section.value}-title`">{{ text(section.title) }}</span>
                  </template>
                  <template v-if="section.summary" #subtitle>
                    <span :id="`settings-section-${section.value}-summary`">{{ text(section.summary) }}</span>
                  </template>
                  <!-- A row that opens its section's page ends in a chevron; beside the open section it selects in place. -->
                  <template v-if="!twoPane" #append>
                    <v-icon icon="$chevronRight" color="on-surface-variant" />
                  </template>
                </v-list-item>
              </v-list>
            </template>
            <template #detail>
              <div v-if="shownSection" :key="shownSection.value" class="settings-section-detail">
                <!-- The open section is headed by its tile and its title, as its row in the list is. -->
                <div class="settings-section-heading" data-testid="account-settings-section-heading">
                  <v-avatar color="primary-container" rounded="lg" size="40">
                    <v-icon :icon="shownSection.icon" color="on-primary-container" size="24" />
                  </v-avatar>
                  <h2 class="settings-section-heading__title text-title-large">{{ text(shownSection.title) }}</h2>
                </div>
                <component
                  :is="shownSection.component"
                  v-bind="shownSection.usesSharedRuntime ? { runtime } : undefined"
                />
              </div>
            </template>
          </ShellListDetail>
        </template>
      </div>
    </div>
  </section>
</template>

<style scoped>
.settings-panel {
  overflow: hidden;
}

/* The list starts at the page's margin, under the bar's Up arrow: no padding of its own. */
.settings-panel__body {
  padding: 0;
}

.settings-section-list.v-list {
  padding-inline: 0;
}

/* Alone, a row starts at the page's margin; beside the open section, its pill leaves room around the tile. */
.settings-section-list .settings-section-list__item {
  --settings-item-inset: 0px;
  padding-inline: var(--settings-item-inset);
}

.settings-view--two-pane .settings-section-list .settings-section-list__item,
.settings-view--two-pane .settings-account {
  --settings-item-inset: 12px;
}

/* The open section's tile is its pill's: no fill of its own. */
.settings-section-list__tile--open {
  background: transparent;
}

.settings-section-heading {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 1rem 1rem 0;
}

.settings-section-heading__title {
  margin: 0;
}

/* The selected section is Material 3's pill indicator in secondary-container, as the shell's navigation draws it, and
   its hover and pressed state layers take the same pill. */
.settings-section-list__item {
  --v-activated-opacity: 0;
  border-radius: 9999px;
  min-height: 56px;
  color: rgb(var(--v-theme-on-surface-variant));
}

.settings-section-list__item.v-list-item--active {
  background: rgb(var(--v-theme-secondary-container));
  color: rgb(var(--v-theme-on-secondary-container));
}

/* The open section's label is bold as well as on its pill, so the pill's colour is not its only mark. */
.settings-section-list__item.v-list-item--active :deep(.v-list-item-title) {
  font-weight: 700;
}

/* The account, above the list and lined up with its items' tiles. */
.settings-account {
  --settings-item-inset: 0px;
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 8px var(--settings-item-inset) 16px;
}

.settings-account__names {
  min-width: 0;
}

.settings-account__name,
.settings-account__email {
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Material 3's navigation item label (label-large), not Vuetify's 13px nav list title. */
.settings-section-list__item :deep(.v-list-item-title) {
  font-size: 0.875rem;
  font-weight: 500;
  letter-spacing: 0.00625rem;
  line-height: 1.25rem;
}

.settings-panel__state {
  margin-inline: auto;
  max-width: 30rem;
  padding: 2rem 1rem;
  text-align: center;
}
</style>
