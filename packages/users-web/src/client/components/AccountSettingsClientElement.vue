<script setup>
import { computed, onBeforeUnmount, onMounted, shallowRef, useId, watch } from "vue";
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute } from "vue-router";
import ShellListDetail from "@jskit-ai/shell-web/client/components/ShellListDetail";
import ShellPageAction from "@jskit-ai/shell-web/client/components/ShellPageAction";
import ShellPageActions from "@jskit-ai/shell-web/client/components/ShellPageActions";
import { useShellPageTitle } from "@jskit-ai/shell-web/client/composables/useShellPageTitle";
import { useShellWindowSizeClass } from "@jskit-ai/shell-web/client/composables/useShellWindowSizeClass";
import { usePaths } from "@jskit-ai/shell-web/client/navigation/usePaths";
import { useShellNavigation, useShellNavigationRuntime } from "@jskit-ai/shell-web/client/navigation/useShellNavigation";
import { useAccountSettingsRuntime } from "../composables/useAccountSettingsRuntime.js";
import AccountSettingsForm from "./AccountSettingsForm.vue";
import AccountSettingsHeader from "./AccountSettingsHeader.vue";
import AccountSettingsList from "./AccountSettingsList.vue";
import AccountSettingsListItem from "./AccountSettingsListItem.vue";
import { useAccountSettingsSections } from "../account-settings/sections.js";
import { useJskitText } from "../i18n.js";

const { t, text } = useJskitText();
const runtime = useAccountSettingsRuntime();
const route = useRoute();
const paths = usePaths();
const sections = useAccountSettingsSections();
// The app bar's leading Up arrow (or a close, X) is the way out at every width; a Done action beside it would be a
// second back control. Done shows only where Up can't take the person back: a page without a parent, or a returnTo on
// another of the app's origins.
const navigation = useShellNavigation();
const navigationRuntime = useShellNavigationRuntime();
const { canGoUp } = navigation;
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

// The app bar's title says where the person is: a section open alone (a phone or a tablet) is the section's page,
// under Up to the list; the list, alone or beside the open section, is Account settings.
useShellPageTitle(() =>
  !twoPane.value && shownSection.value ? text(shownSection.value.title) : t("jskit.users.accountSettings.title")
);

// On compact and medium windows a section's page is the list's detail, under Up to the list. Beside the list the
// settings are one screen whose rows switch the section in place, as tabs do (each replaces the address).
const detailOpen = computed(() => Boolean(openSection.value));

// That screen closes as a whole: the bar's close (X), over the open form's Cancel, leaves the settings in one step for
// the page they were opened from, or with none before them (a pasted link) for returnTo, else the app's start.
function closeSettings() {
  const opened = navigationRuntime.trail.value.length > 0;
  return navigation.finish(opened || !doneTarget.value.sameOrigin ? "" : doneTarget.value.href);
}

let releaseScreenClose = null;
watch(
  twoPane,
  (screen) => {
    releaseScreenClose?.();
    releaseScreenClose = screen
      ? navigationRuntime.setPageClose({ label: () => "jskit.shell.actions.close", close: closeSettings, screen: true })
      : null;
  },
  { immediate: true }
);
onBeforeUnmount(() => releaseScreenClose?.());

function isShown(section) {
  return shownSection.value?.value === section.value;
}

// A section's page keeps the address's returnTo, where Done leads.
function sectionTarget(value) {
  const returnTo = route.query?.returnTo;
  return { path: paths.page(`/${value}`), query: returnTo ? { returnTo } : {} };
}

// Leaving a section's form with edits the person has not saved asks first: its close, Done, another section, the
// browser's Back, and closing or reloading the tab (the browser's own question). Keep editing stays; Discard gives the
// form back its saved values and goes on.
const leaving = shallowRef(null);
const discardTitleId = `${useId()}-discard-title`;
const discardTextId = `${discardTitleId}-text`;

// The open question's answer; with none open, nothing to answer.
function answerLeaving(discard) {
  const resolve = leaving.value;
  if (!resolve) {
    return;
  }
  leaving.value = null;
  if (discard) {
    runtime.discardEdits();
  }
  resolve(discard);
}

// A navigation started while the question is open (a second Back) ends the first one where it is.
function askBeforeLeaving() {
  if (!runtime.hasUnsavedEdits.value) {
    return true;
  }
  answerLeaving(false);
  return new Promise((resolve) => {
    leaving.value = resolve;
  });
}

onBeforeRouteLeave(askBeforeLeaving);
onBeforeRouteUpdate((to, from) => (to.path === from.path ? true : askBeforeLeaving()));

// The browser asks before the tab closes or reloads; returnValue is for browsers that ask only when it is set (Chrome
// and Edge before 119), as MDN shows.
function warnBeforeUnload(event) {
  if (runtime.hasUnsavedEdits.value) {
    event.preventDefault();
    event.returnValue = true;
  }
}

onMounted(() => window.addEventListener("beforeunload", warnBeforeUnload));
onBeforeUnmount(() => window.removeEventListener("beforeunload", warnBeforeUnload));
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
          <!-- The settings are read again on focus and live updates while the person works: the bar lies over the top of
          the page rather than above it, so nothing under it moves when it shows or goes. -->
          <v-progress-linear :active="runtime.refreshingSettings.value" indeterminate absolute location="top" />
          <ShellListDetail :detail-open="detailOpen" in-place>
            <template #list>
              <AccountSettingsHeader
                :name="runtime.account.saved.displayName"
                :email="runtime.account.saved.email"
                :avatar-url="runtime.profile.avatar.effectiveUrl"
                :initials="runtime.account.initials.value"
              />
              <AccountSettingsList>
                <AccountSettingsListItem
                  v-for="section in sections"
                  :key="section.value"
                  :value="section.value"
                  :title="text(section.title)"
                  :summary="section.summary ? text(section.summary) : ''"
                  :icon="section.icon"
                  :to="sectionTarget(section.value)"
                  :replace="twoPane"
                  :active="isShown(section)"
                  :chevron="!twoPane"
                />
              </AccountSettingsList>
            </template>
            <template #detail>
              <AccountSettingsForm
                v-if="shownSection"
                :key="shownSection.value"
                :title="text(shownSection.title)"
                :icon="shownSection.icon"
                :heading="twoPane"
              >
                <component
                  :is="shownSection.component"
                  v-bind="shownSection.usesSharedRuntime ? { ...shownSection.props, runtime } : shownSection.props"
                />
              </AccountSettingsForm>
            </template>
          </ShellListDetail>
        </template>
      </div>
    </div>
    <v-dialog
      :model-value="Boolean(leaving)"
      max-width="560"
      role="alertdialog"
      aria-modal="true"
      :aria-labelledby="discardTitleId"
      :aria-describedby="discardTextId"
      @update:model-value="(open) => open || answerLeaving(false)"
    >
      <v-card>
        <v-card-title :id="discardTitleId" class="settings-discard__headline">
          {{ t("jskit.users.accountSettings.discard.title") }}
        </v-card-title>
        <v-card-text class="settings-discard__text">
          <p :id="discardTextId" class="my-0">
            {{ t("jskit.users.accountSettings.discard.text", { section: shownSection ? text(shownSection.title) : "" }) }}
          </p>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn autofocus variant="text" @click="answerLeaving(false)">
            {{ t("jskit.users.accountSettings.discard.keepEditing") }}
          </v-btn>
          <v-btn variant="text" @click="answerLeaving(true)">
            {{ t("jskit.users.accountSettings.discard.confirm") }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </section>
</template>

<style scoped>
.settings-panel {
  overflow: hidden;
}

/* A dialog's headline is headline-small, its supporting text 16dp under it: the headline's own padding, with no top
   padding on the text, whose paragraph has no top margin either (my-0: Vuetify 4 leaves the browser's 1em). */
.settings-discard__headline {
  font-size: 1.5rem;
  font-weight: 400;
  line-height: 2rem;
  padding: 24px 24px 16px;
  white-space: normal;
}

.settings-discard__text {
  padding-top: 0;
}

/* The list starts at the page's margin, under the bar's Up arrow: no padding of its own. */
.settings-panel__body {
  position: relative;
  padding: 0;
}

/* Beside the open section, a row's pill and the account row leave room around their icons. */
.settings-view--two-pane .settings-section-list .settings-section-list__item,
.settings-view--two-pane .settings-account {
  --settings-item-inset: 12px;
}

/* A form beside the list keeps a readable width. */
.settings-view--two-pane :deep(.settings-section-detail__body) {
  max-width: 600px;
}

.settings-panel__state {
  margin-inline: auto;
  max-width: 30rem;
  padding: 2rem 1rem;
  text-align: center;
}
</style>
