<script setup>
import { VLayoutItem } from "vuetify/components/VLayout";
import { useShellErrorHost } from "../composables/useShellErrorHost.js";
import {
  actionsFor,
  resolveSeverityColor,
  resolveSeverityIcon,
  resolveTimeout
} from "../error/presentation.js";
import { useJskitText } from "../i18n.js";

// Entries keep the server's code and params, so an API error shows in the
// user's language; anything else shows as reported.
const { t, text, serverMessage } = useJskitText();
const {
  bannerEntries,
  bannerLayoutItemProps,
  bannerPlacement,
  bannersElement,
  dialogEntry,
  dismiss,
  displayedSnackbarEntry,
  onDialogModelValue,
  onSnackbarAfterLeave,
  onSnackbarModelValue,
  runAction,
  snackbarLocation,
  snackbarOpen,
  snackbarStyle
} = useShellErrorHost();
</script>

<template>
  <div
    class="shell-error-host"
    :class="{ 'shell-error-host--inline-banners': bannerPlacement.inline }"
    aria-live="polite"
  >
    <!-- Below a top app bar the banners are a top layout item of their own height, so the layout starts the page's
         content below them as it starts it below the app bar; without one they are a block in the page flow. -->
    <component
      :is="bannerPlacement.inline ? 'div' : VLayoutItem"
      v-if="bannerEntries.length > 0"
      v-bind="bannerPlacement.inline ? {} : bannerLayoutItemProps"
      class="shell-error-host__banners-place"
    >
      <div
        ref="bannersElement"
        class="shell-error-host__banners"
        :class="{ 'shell-error-host__banners--inline': bannerPlacement.inline }"
        data-testid="shell-error-host-banners"
      >
        <div class="shell-error-host__banner-stack">
          <v-alert
            v-for="entry in bannerEntries"
            :key="entry.id"
            :color="`${resolveSeverityColor(entry.severity)}-container`"
            :icon="resolveSeverityIcon(entry.severity)"
            variant="flat"
            density="comfortable"
            :rounded="12"
            class="shell-error-host__banner"
            closable
            :close-label="t('jskit.shell.actions.close')"
            @click:close="dismiss(entry)"
          >
            <div class="d-flex align-center ga-3 flex-wrap">
              <span>{{ serverMessage(entry) }}</span>
              <v-spacer />
              <v-btn
                v-for="(action, index) in actionsFor(entry)"
                :key="index"
                variant="text"
                size="small"
                class="text-none"
                @click="runAction(entry, action)"
              >
                {{ text(action.label) }}
              </v-btn>
            </div>
          </v-alert>
        </div>
      </div>
    </component>

    <!-- Material 3 keeps a snackbar clear of the actions it reports on. Vuetify places it inside the layout, above the
         navigation bar and a FAB that takes layout room (`<v-fab app layout>`). On a phone it is centred there; on
         wider windows it starts at the content's start edge and takes at most half its width, clear of end-aligned
         FABs and form actions (Save), so a person can press Save again while it shows. A message that shows while a
         dialog or a bottom sheet is open goes to the top at every width, clear of that surface's actions at its bottom
         (a tall dialog keeps them near the window's bottom on a desktop too).
         One that shows while a side drawer is open goes just below the drawer's header at every width, clear of the
         header's actions (an assistant's Minimise and Close) and of the composer at its bottom: `snackbarStyle` starts
         the area it lays itself out in there.
         `_disable-global-stack` keeps the snackbar out of Vuetify's overlay stack, as VTooltip keeps itself: on the
         stack, a message took the top from the dialog under it, so Escape and the browser's Back no longer closed that
         dialog. It is a private Vuetify prop, kept until Vuetify leaves snackbars off the stack itself; then it goes.
         Since Vuetify 4.1.0 (vuetifyjs/vuetify#22796). Reported upstream:
         https://github.com/vuetifyjs/vuetify/issues/23392; remove the prop once a fixed Vuetify is pinned. -->
    <v-snackbar
      :model-value="snackbarOpen"
      class="shell-error-host__snackbar"
      :location="snackbarLocation"
      :style="snackbarStyle"
      :_disable-global-stack="true"
      :timeout="resolveTimeout(displayedSnackbarEntry)"
      :vertical="actionsFor(displayedSnackbarEntry).length > 1"
      @update:model-value="onSnackbarModelValue"
      @after-leave="onSnackbarAfterLeave"
    >
      <span v-if="displayedSnackbarEntry">{{ serverMessage(displayedSnackbarEntry) }}</span>

      <template #actions>
        <v-btn
          v-for="(action, index) in actionsFor(displayedSnackbarEntry)"
          :key="index"
          variant="text"
          @click="runAction(displayedSnackbarEntry, action)"
        >
          {{ text(action.label) }}
        </v-btn>
        <v-btn
          v-if="displayedSnackbarEntry"
          icon="$close"
          variant="text"
          color="inverse-on-surface"
          :aria-label="t('jskit.shell.actions.dismiss')"
          @click="dismiss(displayedSnackbarEntry)"
        />
      </template>
    </v-snackbar>

    <!-- Named by its title, as a dialog must be (WCAG 4.1.2, axe aria-dialog-name): Vuetify names no dialog itself. -->
    <v-dialog
      :model-value="Boolean(dialogEntry)"
      :aria-label="t('jskit.shell.error.attentionRequired')"
      max-width="560"
      :persistent="Boolean(dialogEntry?.persist)"
      @update:model-value="onDialogModelValue"
    >
      <v-card v-if="dialogEntry">
        <v-card-title>{{ t("jskit.shell.error.attentionRequired") }}</v-card-title>
        <v-card-text>{{ serverMessage(dialogEntry) }}</v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            v-for="(action, index) in actionsFor(dialogEntry)"
            :key="index"
            variant="text"
            @click="runAction(dialogEntry, action)"
          >
            {{ text(action.label) }}
          </v-btn>
          <v-btn
            variant="text"
            @click="dismiss(dialogEntry)"
          >
            {{ t("jskit.shell.actions.close") }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>

<style scoped>
.shell-error-host--inline-banners {
  order: -1;
}

/* The floating banners' layout item spans the content's width under the app bar and takes no clicks itself. */
.shell-error-host__banners-place {
  pointer-events: none;
}

.shell-error-host__banners {
  pointer-events: none;
  padding: 10px 12px;
}

.shell-error-host__banners--inline {
  position: relative;
  padding-top: calc(env(safe-area-inset-top, 0px) + 10px);
}

.shell-error-host__banner-stack {
  margin: 0 auto;
  width: min(1120px, 100%);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.shell-error-host__banner {
  pointer-events: auto;
  box-shadow:
    0 1px 3px 0 rgba(var(--v-theme-shadow), 0.3),
    0 4px 8px 3px rgba(var(--v-theme-shadow), 0.15);
}

/*
 * The close button always uses the banner's own on-color (the message colour) on
 * a tonal disc of that colour, so a themed button default can never turn it into
 * a low-contrast red-on-red mark, in light or dark themes.
 */
.shell-error-host__banner :deep(.v-alert__close .v-btn) {
  color: inherit;
  opacity: 1;
  background-color: color-mix(in srgb, currentColor 18%, transparent);
}

.shell-error-host__banner :deep(.v-alert__close .v-btn .v-icon) {
  font-size: 20px;
}

/* The snackbar is teleported out of this component, so its rules are written for its own classes. Compact windows
   (below 600dp) centre it; wider ones keep it at the start, at most half the content's width. Over a dialog it is
   centred at the top at every width, and over a side drawer centred below the drawer's header. */
@media (max-width: 599.98px) {
  :global(.shell-error-host__snackbar.v-snackbar--start) {
    justify-content: center;
  }
}

@media (min-width: 600px) {
  :global(.shell-error-host__snackbar .v-snackbar__wrapper) {
    max-width: min(672px, 50%);
  }
}

@media (max-width: 600px) {
  .shell-error-host__banners {
    padding: 8px;
  }

  .shell-error-host__banners--inline {
    padding-top: calc(env(safe-area-inset-top, 0px) + 8px);
  }
}
</style>
