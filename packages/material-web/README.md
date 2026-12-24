# Material 3 for JSKIT apps

`@jskit-ai/material-web` makes a JSKIT Vuetify app exact Material 3 out of the
box, in light and dark: no app CSS, overrides or patches. It has no client
provider and registers nothing; the app's `src/main.js` passes its options to
`createVuetify()`.

```js
import "vuetify/styles";
import "@jskit-ai/material-web/client/material.css";
import { createVuetify } from "vuetify";
import { createMaterialVuetifyOptions } from "@jskit-ai/material-web/client";
import { theme } from "./theme/index.js";

const vuetify = createVuetify(createMaterialVuetifyOptions(theme));
```

The app's only theme file is `src/theme/index.js`:

```js
export const theme = {
  seed: "#6750A4",
  colors: {},
  icons: {},
  typography: {}
};
```

## What it sets

- **Colour.** One seed colour generates the light and dark schemes with
  Material Color Utilities (`SchemeTonalSpot`, the Material 3 default). Every
  Material 3 role is a Vuetify theme colour in kebab-case (`primary`,
  `on-primary-container`, `surface-container-high`, `outline-variant`, ...).
  `success`, `warning` and `info` are custom colours harmonized to the seed
  (`customColor` with `blend`), each with `on-`, `-container` and
  `on-…-container` roles. An app's own colours go in `theme.colors` by
  camelCase name and become custom colours the same way: `partner: "#0A7D3E"`
  gives `partner`, `on-partner`, `partner-container` and
  `on-partner-container`, harmonized to the seed, in both schemes;
  `{ value: "#F5C518", blend: false }` keeps the colour's own hue (Material
  Theme Builder's Blend switched off); a name that would replace a scheme role
  is refused. `defaultTheme` is `"system"`, so the app follows the
  device's light or dark setting. Theme variables carry the Material 3 state
  layers (hover 8%, focus 10%, pressed 10%, dragged 16%) and `border-color` and
  `shadow-color` as channel strings (`outline-variant` and `shadow`).
  `border-opacity` is 1, so outlines and dividers draw their role at full
  strength; the Vuetify parts that reuse it for a fill get their own role
  instead (a skeleton loader's bones, a linear progress indicator's track, a
  pagination's current page). There is no
  hand-picked colour and no generator command: change the seed and both schemes
  follow. The schemes are computed once per theme input, the seed (in any
  case) and the app's colours with their order and `blend`: a page or process
  reuses the ones it has, and a browser keeps the schemes of the last four
  inputs it used, computed or reused, in `localStorage`
  (`jskit:material-themes`), so its next start computes none (the app's own
  theme stays stored while a seed picker previews others). A
  changed seed or colour is another input and is computed again. Stored
  schemes that are not complete sets of hex roles, or were stored under an
  earlier revision of the generator (`THEMES_REVISION` in `colorSchemes.js`,
  raised whenever the same input gives other colours), are computed again, and
  a browser that refuses storage computes them at each start, as a server does.
- **Icons.** Every Vuetify alias and JSKIT's own aliases are Material Symbols
  Rounded glyphs (outlined, Material Symbols' default; `$<name>Filled` for the
  active navigation item). JSKIT names are the symbol in camelCase: `$arrowBack`,
  `$add`, `$edit`, `$delete` (the trash can), `$search`, `$moreVert`,
  `$filterList`, `$home`, `$settings`, `$person`, ... The full list is
  `@jskit-ai/material-web/client/symbols`. An app adds its own in
  `theme.icons` as `{ name: "<24x24 path data>" }`, copied from the Material
  Symbols Rounded glyph (the `material-symbols:<name>-rounded` path in
  `@iconify-json/material-symbols`); `$name` then works everywhere.
- **Type.** Material 3's two typefaces, Roboto Flex (variable weight) unless
  the app names its own in `theme.typography`: `brand` for display, headline
  and title-large, `plain` for title-medium and -small, body and label. Each is
  a CSS font-family value, such as `'"Fraunces", serif'`; the app declares
  the face (its `@font-face`, as `material.css` does for Roboto Flex), and in a
  browser `createMaterialVuetifyOptions()` starts loading each typeface at the
  regular and medium weights (`document.fonts.load`, without waiting), so it
  is usually in before the app mounts. The Material 3 type scale is Vuetify's `text-display-*`,
  `text-headline-*`, `text-title-*`, `text-body-*` and `text-label-*` classes,
  which read them as `--v-font-heading` and `--v-font-body`.
- **Components.** The md3 blueprint plus JSKIT's defaults: full-shape filled
  buttons (with `to`, active only on exactly their route), cards that rest
  flat on `surface-container-low` (`variant="elevated"` for level 1), flat expansion panels, outlined fields
  whose focus is `primary`, 8dp chips that close with
  `$close`, the inverse-surface snackbar, the Material switch, Material 3's
  slider and range slider (Vuetify's pill variant: a 16dp track, a 4x44dp
  handle bar set apart from it and a stop indicator) in `primary` with a
  `secondary-container` inactive track, the linear progress indicator's
  `secondary-container` track (its bar and stop in the app's `color`), and the
  16dp `primary-container` FAB;
  `v-btn-toggle` as a segmented button and `v-chip-group` as filter chips,
  selected in `secondary-container`.
- **`material.css`.** What props cannot set: 40dp buttons and 40dp icon
  buttons (none under 32dp, whatever its density), a 48dp touch target on
  every button size (small and x-small keep their look, and their state
  layers keep their corners) that stops at a neighbouring button, a 48dp touch
  target on every switch, checkbox and radio at every density (the control's
  own transparent input reaches 48dp around its box, which keeps its size and
  place) that stops at a neighbouring radio's box in a radio group, whose
  radios sit closer than 48dp (40dp apart, 36dp comfortable, 28dp compact),
  disabled container
  buttons in on-surface at 12% and 38%, a slider's inactive track at full
  strength (Vuetify fades it to 24%) and a disabled slider in on-surface at
  38% with its inactive track at 12%, a pagination's current page in the
  activated layer, skeleton loader bones in `surface-container-highest` under
  their shimmer, placeholders, text field labels, supporting text and
  character counters, radio group labels, checkbox, radio and switch
  descriptions, and list item and card subtitles in on-surface-variant
  at full strength (an invalid field's counter in error, as its messages),
  one-line button and chip labels that
  end in an ellipsis, 12dp card corners, 28dp dialogs on
  `surface-container-high` at level 3 and bottom sheets with a square card on
  `surface-container-low`, square full-screen dialogs on `surface`, a 48dp touch target on clickable chips,
  inverse-surface tooltips, and every other overlay (menu, dialog, snackbar),
  hidden whole while their content is (Vuetify keeps a mounted overlay around
  its hidden content: a hidden tooltip was an empty tooltip to assistive
  technology, and a closed eager menu lay over the whole page, so axe judged the
  contrast of no text under it), state layers and tints under the label on
  buttons, chips, list items, cards and avatars (axe judges the label's
  contrast), Material 3's one state-layer opacity on every colour (Vuetify
  doubles it on a colour of the opposite tone, which took a hovered or focused
  primary button's label under 4.5:1), a tonal button or alert in its colour's
  container with its label, icons and spinner (or text) in the colour's
  on-container role (primary, secondary, tertiary, error, success, warning and
  info), no activated state layer on a filled or elevated
  button (it took a primary button's label under 4.5:1), `on-surface` text on a
  tonal card of the
  default colour, 40dp outlined segmented buttons and outlined
  filter chips that lead with a check when selected (chips with
  `aria-pressed` too), fixed tabs that share the width or else scroll, dialog
  actions 24dp from the edges, a menu's own list as its container
  (`surface-container` at level 2, in the menu's 4dp corners) while a list in a
  rich menu panel (a card or sheet in the menu) stays plain, a
  `v-bottom-navigation` as Material 3's navigation bar (each destination's 24dp
  icon in a 64x32 indicator, in `secondary-container` when active and holding
  the state layer, over a label-medium label; the indicator 24dp tall in a
  compact bar; a bar's `bg-color` or a destination's `color`, `base-color` or
  colour class keeps the app's colours), emphasized easing and reduced
  motion. It adds a `text-on-*` class for every `on-*` role of the
  scheme, which Vuetify names only `.on-<role>`, so `color="on-surface-variant"`
  and `class="text-on-surface-variant"` work; an app colour's `on-*` roles keep
  only Vuetify's `.on-<name>` class. Its
  component rules sit in Vuetify's `vuetify-overrides` cascade layer, so an
  app's own props and utility classes still win (a typography class for a
  navigation bar's label goes on the label); only a disabled button's
  colours and a full-screen dialog's surface are unlayered, over the colour
  class a `color` prop gives. Nothing uses
  `!important` or Sass.

## In a browser

- **Keyboard ripples.** `createMaterialVuetifyOptions()` adds capture-phase
  `keydown` and `keyup` listeners to `window`, once per window however often
  it is called, for as long as the page lives; nothing releases them. When a
  key comes up, each control around where it went down that still shows a
  ripple but no longer holds focus (its own key handler moved focus away) is
  sent the `blur` it missed, so Vuetify ends the ripple. A `blur` listener of
  the control's own hears that blur a second time.

## Upstream workarounds

Each one comes off when the upstream fix ships; its test says when.

- **Vuetify 4.2.1 to 4.3.2 (measured): `VMenu` defaults and a `v-select`
  typeahead.** With any `VMenu` entry in the app's defaults, a sub-component
  default such as `VMenu: { VSheet: {} }` or even a prop default such as
  `VMenu: { scrim: false }`, a re-render of an ancestor of a `v-select` makes
  VMenu's `root` defaults provider build a new merged object; the menu's
  `VVirtualScroll` then resets its item height to 0 and `scrollToIndex`
  silently gives up. Letters typed during or after the menu's opening change
  the selection, but the match further down ("o" then "s" for Osaka, the last
  AWS region) is never scrolled to or focused. JSKIT sets no `VMenu` defaults:
  `material.css` draws a menu's own list as its container instead. Upstream
  issue:
  [vuetifyjs/vuetify#23366](https://github.com/vuetifyjs/vuetify/issues/23366).
  connectors-web's browser test "Vuetify still loses a select's typeahead
  match under a VMenu sub-component default when a panel around it re-renders"
  fails once a Vuetify release past 4.3.2 fixes it; then delete that test, and
  the menu list may go back to `VMenu` defaults. An app that adds its own
  `VMenu` defaults brings the bug back, except in connectors-web's
  configuration form, whose fields take the app's root defaults instead of
  each expansion panel's; an app's own panels can wrap their fields in
  `<v-defaults-provider root>` the same way. `VDialog`, Vuetify's other `root`
  defaults provider, does the same to a virtual-scroll list in a dialog under
  any `VDialog` default, so JSKIT sets none either: `material.css` draws a
  dialog's card (and every card's 12dp corners, which a `rounded` default
  would make an inline style). shell-web's browser test "a virtual-scroll list
  in a dialog reaches its last item after the page around it re-renders"
  guards it; it fails with `VDialog: { VCard: {} }` in the defaults.
- **Vuetify 4.3.2 (measured): a tooltip opened by focus stays open when its
  activator loses focus to nothing.** Its activator ignores a blur with no
  `relatedTarget` (as `blur()` gives), which it keeps for a click on an empty
  area inside an open menu, so the tooltip a keyboard user opened stayed over
  the page, and neither hovering nor leaving its button closed it. JSKIT's
  `VTooltip` default `activatorProps` listens for the `focusout` that follows
  (an event Vuetify's activator does not use) and hands Vuetify's handler the
  blur it acts on, with the page as where focus went, unless the pointer is on
  the tooltip itself. It first sets the tooltip's click-outside record
  (`lastMousedownWasOutside`, as a click elsewhere does), so the closing
  overlay leaves the focus where `blur()` put it instead of handing it back to
  the activator. material-web's browser test "a tooltip opened by focus closes
  when its button loses focus to nothing" guards both; it fails without the
  default, and without the record the button is focused again. Drop the default once a Vuetify release passes that test
  without it. A tooltip given its own `activator-props` replaces the default
  and keeps Vuetify's behaviour.
- **Vuetify 4.3.2 and 4.3.3 (measured): idle loaders read layout as they
  mount.** Every field built on `VField` (`v-text-field`, `v-select`,
  `v-textarea` and the others) mounts an idle `VProgressLinear` in its loader
  slot, and Vuetify's loaders (`VProgressLinear`, `VProgressCircular` and labs'
  `VLoadingIndicator`) call `useElementIntersection(root)`, whose first check
  runs at once and reads `getBoundingClientRect()`. In a form that writes a
  style as it mounts, that is a forced layout per field: in this package's
  browser test, 300 fields took 15.9 s to mount as Vuetify publishes them and
  1.3 s patched. Upstream issue:
  [vuetifyjs/vuetify#23393](https://github.com/vuetifyjs/vuetify/issues/23393).
  material-web's install script (`scripts/patch-vuetify-loaders.mjs`, its
  `postinstall`) passes `{ immediate: false }` to those three calls in the
  installed Vuetify: its `lib/` modules and the builds `vuetify/dist/vuetify.js`
  and `vuetify/dist/vuetify-labs.js` resolve to (`.esm.js`, `.cjs` and the UMD
  build at that path). The intersection observer still reports what is in
  view, so a loading field's bar still shows and a bar scrolled into view still
  animates; no form needs a workaround of its own. `dist/vuetify.min.js` stays
  as published: no export names it (it is the CDN script build), and its
  minified names would need a looser match. So do Vuetify's other callers
  (`VOtpInput`, `VAlert`'s auto-dismiss, `VInfiniteScroll`, `VParallax`). The
  script patches a Vuetify copy only where it finds exactly the calls it
  expects, all of them or none, and otherwise prints one line naming the issue
  and changes nothing; a second run changes nothing, and it never fails an
  install. It patches the Vuetify the installing project resolves and the
  copies nested under that project's other packages.

  The app's root `package.json` approves the script, as `jskit update` writes
  it: `"allowScripts": { "@jskit-ai/material-web": true }`. Without it npm 11
  runs it with a warning, and a strict install (`strict-allow-scripts`, as
  JSKIT's CI runs) fails. An install with `--ignore-scripts` leaves Vuetify as
  published; `npm rebuild @jskit-ai/material-web` patches it afterwards. The
  browser test "300 fields mount with no layout read from their idle loaders
  once patched; Vuetify as published reads one per field" fails once a Vuetify
  release fixes the issue; then pin it and delete the script, its tests, the
  `postinstall` and `jskit update`'s approval.

## Maintaining the icon set

`src/client/symbols.js` is generated. Add a glyph to
`scripts/generate-symbols.mjs`, then run
`npm run symbols:generate --workspace @jskit-ai/material-web`; the package test
fails while the file is stale.
