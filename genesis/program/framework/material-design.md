# Material 3 for Vuetify applications

Makes a JSKIT Vuetify application exact Material 3, in light and dark, from one
seed colour and a theme file, without application CSS or overrides.

## Sources

- Main: `packages/material-web/src/client/index.js`
- `packages/material-web/src/client/colorSchemes.js`
- `packages/material-web/src/client/defaults.js`
- `packages/material-web/src/client/keyboardRipple.js`
- `packages/material-web/src/client/symbols.js`
- `packages/material-web/src/client/material.css`
- `packages/material-web/scripts/patch-vuetify-loaders.mjs`

## Public contract

`@jskit-ai/material-web` has no client provider and registers nothing. The
application passes `createMaterialVuetifyOptions(theme)` from
`@jskit-ai/material-web/client` to `createVuetify()` and imports
`@jskit-ai/material-web/client/material.css` after `vuetify/styles`. The theme
is `{ seed, colors, icons, typography }`, with the seed `#6750A4` by default.

The seed generates the light and dark schemes (Material Color Utilities'
`SchemeTonalSpot`), and every Material 3 role becomes a Vuetify theme colour in
kebab-case; `defaultTheme` is `"system"`. `success`, `warning`, `info` and each
of the application's `colors` (camelCase names; `{ value, blend: false }` keeps
the colour's own hue) become custom colours harmonized to the seed, with their
`on-`, `-container` and `on-…-container` roles. `materialThemes(seed, colors)`
returns the schemes alone. Input is checked and refused with a `TypeError` that
names the fix: a seed or colour that is not a six-digit hex colour, a colour
name that is not camelCase or would replace a scheme role, a `blend` that is not
a boolean, an icon without a camelCase name and 24x24 path data, and a
typography value that is not a CSS font-family. Schemes are computed once per
theme input; in a browser the last four inputs' schemes are kept in the
`localStorage` item `jskit:material-themes`, and stored schemes that are
incomplete or from an earlier `THEMES_REVISION` (in `colorSchemes.js`, raised
whenever the same input gives other colours) are computed again. A browser that
refuses storage computes them at each start.

Every Vuetify and JSKIT icon alias is a Material Symbols Rounded glyph (the
list is `@jskit-ai/material-web/client/symbols`), and `theme.icons` adds the
application's own as `$name`. Typography uses Roboto Flex unless `brand` or
`plain` names another family. The options carry JSKIT's Material 3 component
defaults; `material.css` sets what props cannot, in Vuetify's
`vuetify-overrides` cascade layer so the application's own props and utility
classes still win, without `!important`. Its element defaults sit in Vuetify's
lowest layer, `vuetify-core`: a link in running text takes the `primary` role
(on a surface in a strong colour role, that surface's text colour), and a
paragraph has no top margin of its own. A switch that is off draws Material 3's
unselected switch: a `surface-container-highest` track with an `outline`
border and an `outline` thumb. In a browser, creating the options
also adds key listeners on the window, once per window, that end a keyboard
ripple left on a control whose own key handler moved focus away, and starts
loading the theme's typefaces.

The package's `postinstall` (`scripts/patch-vuetify-loaders.mjs`) rewrites the
installing application's `node_modules/vuetify`: it passes `{ immediate: false }`
to the three loader `useElementIntersection` calls in Vuetify's `lib/` modules
and the `dist` builds its exports resolve to, including copies nested under the
project's other packages, working around Vuetify issue #23393. It patches a
copy only where it finds exactly the calls it expects, all or none, otherwise
prints one line and changes nothing, changes nothing on a second run, and never
fails an install. The application's root `package.json` approves it with
`"allowScripts": { "@jskit-ai/material-web": true }`, which `jskit update`
writes; a strict install without that approval fails, and an install with
`--ignore-scripts` leaves Vuetify as published until
`npm rebuild @jskit-ai/material-web`. The script, its `postinstall` and that
approval are removed once a Vuetify release fixes the issue, which a browser
test reports.
