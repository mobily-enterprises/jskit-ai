// JSKIT's Material 3 component defaults, on top of Vuetify's md3 blueprint: full-shape filled buttons, cards that rest
// flat on surface-container-low, flat expansion panels, outlined fields, 8dp chips that close with $close, segmented buttons and
// filter chips that select in secondary-container, the inverse-surface snackbar, the Material switch, Material 3's
// slider (Vuetify's pill variant) with a secondary-container inactive track, the linear progress indicator's
// secondary-container track, and the 16dp primary-container FAB. A number for `rounded` is an exact corner in dp.
// Card, dialog and bottom sheet corners and colours, a menu's own list, skeleton loader bones, and the sizes and states
// props cannot set, are in material.css. No VMenu sub-component defaults: under them, in Vuetify 4.2.1 to 4.3.2, an
// ancestor's re-render makes the menu's virtual list lose its item heights, so a v-select's typeahead never scrolls to
// its match (https://github.com/vuetifyjs/vuetify/issues/23366; README, Upstream workarounds).
// A tooltip opened by focus closes when its activator loses focus to nothing, as blur() takes it. Vuetify 4.3.2's
// activator ignores a blur with no relatedTarget, which it keeps for a click on an empty area inside an open menu, so
// the tooltip stayed over the page, and neither hovering nor leaving its activator closed it. On the focusout that
// follows (an event Vuetify's activator does not use, so this adds a listener rather than replacing or merging with
// Vuetify's own), Vuetify's handler gets the blur it acts on, with the page as where focus went, unless the pointer is
// on the tooltip itself (an interactive tooltip being clicked). The tooltip's overlay first records the focus as gone,
// as its click-outside record does after a click elsewhere, so closing leaves the focus where blur() put it: an overlay
// opened from its focused activator otherwise hands the focus back to the activator when it closes with the focus on
// the page.
function closeTooltipOnFocusLoss(event) {
  if (event.relatedTarget || !event.isTrusted) return;
  const activator = event.currentTarget;
  const tooltips = String(activator.getAttribute("aria-describedby") || "").split(/\s+/u)
    .filter(Boolean).map((id) => document.getElementById(id)).filter((element) => element?.classList.contains("v-tooltip"));
  if (tooltips.some((tooltip) => tooltip.matches(":hover"))) return;
  for (const tooltip of tooltips) {
    const clickOutside = tooltip.querySelector(":scope > .v-overlay__content")?._clickOutside;
    if (clickOutside) clickOutside.lastMousedownWasOutside = true;
  }
  activator.dispatchEvent(new FocusEvent("blur", { relatedTarget: document.body }));
}

const materialDefaults = Object.freeze({
  VAppBar: {
    color: "surface",
    flat: true,
    height: 64
  },
  // `exact`: a button with `to` is active (its selected state layer) only on exactly its route, not on the pages under
  // it; navigation that marks a section, such as tabs, keeps its own.
  VBtn: {
    color: "primary",
    exact: true,
    rounded: "pill",
    variant: "flat"
  },
  // Cards rest flat. `variant="elevated"` is Material 3's elevated card, with its level-1 shadow; no default
  // elevation, which would lift flat, tonal and outlined cards too. Their 12dp corners are in material.css, so a
  // dialog's card can have 28dp ones: a `rounded` number would be an inline style no rule can outrank, and the md3
  // blueprint's `rounded: "lg"` goes too.
  VCard: {
    color: "surface-container-low",
    rounded: undefined,
    variant: "flat"
  },
  VChip: {
    closeIcon: "$close",
    rounded: 8
  },
  // Material 3 segmented buttons: an outlined pill divided into segments, the selected one in secondary-container.
  VBtnToggle: {
    border: true,
    color: "secondary-container",
    divided: true,
    rounded: "pill",
    variant: "flat"
  },
  // Material 3 filter chips: a selected chip is secondary-container with a check; material.css draws the outline.
  VChipGroup: {
    color: "secondary-container",
    filter: true,
    variant: "flat"
  },
  // A dialog's and a bottom sheet's card are drawn by material.css. Nothing goes under VDialog, Vuetify's other root
  // defaults provider: with any default there, a virtual-scroll list in a dialog loses its item heights whenever an
  // ancestor re-renders, as a select's list does under VMenu defaults (README, Upstream workarounds). Under
  // VBottomSheet, a VCard default never reached the card: the dialog it renders starts again from the app's defaults.
  VBottomSheet: {
    contentClass: "jskit-material-bottom-sheet"
  },
  // Expansion panels rest flat, as Material 3's lists and cards do.
  VExpansionPanels: {
    flat: true
  },
  VFab: {
    color: "primary-container",
    rounded: 16,
    variant: "elevated"
  },
  VList: {
    bgColor: "transparent"
  },
  VSnackbar: {
    color: "inverse-surface",
    rounded: 4,
    VBtn: {
      color: "inverse-primary",
      variant: "text"
    }
  },
  // Material 3 sliders: Vuetify's pill variant, Material 3's slider at its default (extra-small) size, with a 16dp track,
  // a 4x44dp handle bar set apart from the track by a gap, and a stop indicator at the end of the track. The active
  // track and the handle follow `color`, so an app's color prop still sets them, and the inactive track is
  // secondary-container, which material.css draws at full strength: on Vuetify's 4dp track that pale role all but
  // vanished on a light container. The md3 blueprint gives a range slider no colour at all.
  VSlider: {
    color: "primary",
    trackColor: "secondary-container",
    variant: "pill"
  },
  // Material 3's linear progress indicator: a secondary-container track beside the primary active indicator and stop.
  // Vuetify draws the track in the bar's own colour at the border opacity, which the outline roles keep at full
  // strength, so the track was as solid as the bar. An app's color prop still sets the bar and the stop, and its
  // bg-color the track.
  VProgressLinear: {
    bgColor: "secondary-container"
  },
  VRangeSlider: {
    color: "primary",
    trackColor: "secondary-container",
    variant: "pill"
  },
  VSwitch: {
    color: "primary",
    inset: "material"
  },
  // Outlined fields keep Vuetify's line for their supporting text, as a Material 3 text field does, so an error or
  // hint appears in place without moving what is below it. A field outside a form (a search box, a filter, a
  // composer) sets `hide-details` itself. A focused field draws its outline and label in primary, as a Material 3 text
  // field does (Vuetify uses `color` only while the field is focused; without it the focus was on-surface). A select's,
  // autocomplete's or combobox's menu would colour its chosen item with that `color` too; `itemColor` keeps it
  // on-surface, as it was.
  VAutocomplete: {
    color: "primary",
    itemColor: "on-surface",
    variant: "outlined"
  },
  VCombobox: {
    color: "primary",
    itemColor: "on-surface",
    variant: "outlined"
  },
  VFileInput: {
    color: "primary",
    variant: "outlined"
  },
  VSelect: {
    color: "primary",
    itemColor: "on-surface",
    variant: "outlined"
  },
  VTextarea: {
    color: "primary",
    variant: "outlined"
  },
  VTextField: {
    color: "primary",
    variant: "outlined"
  },
  VCheckbox: {
    color: "primary"
  },
  VRadioGroup: {
    color: "primary"
  },
  VTabs: {
    color: "primary"
  },
  VToolbar: {
    color: "surface"
  },
  VTooltip: {
    activatorProps: { onFocusout: closeTooltipOnFocusLoss },
    location: "bottom"
  }
});

export { materialDefaults };
