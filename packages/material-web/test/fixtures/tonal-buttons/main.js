import { argbFromHex, Hct, hexFromArgb, MaterialDynamicColors, SchemeMonochrome } from "@material/material-color-utilities";
import { createApp, h } from "vue";
import { createVuetify } from "vuetify";
import { VApp } from "vuetify/components/VApp";
import { VBtn } from "vuetify/components/VBtn";
import { VMain } from "vuetify/components/VMain";
import "vuetify/styles";
import "../../../src/client/material.css";
import { createMaterialVuetifyOptions } from "../../../src/client/index.js";

// A tonal button in each colour with a container role, with JSKIT's Material 3 options and stylesheet, in the
// browser's light or dark scheme (tonalButtons.browser.test.js). ?scheme=monochrome gives the app a monochrome scheme
// of its own, Material Color Utilities' SchemeMonochrome from #1F1F1F, whose primary is black in light and white in
// dark and whose on-primary-container is white in light and black in dark: a tonal primary button's label is white
// on a 10% tint of black there unless the button draws its container. Without it, the seed's schemes.
const MONOCHROME_SEED = "#1F1F1F";
const MONOCHROME_ROLES = Object.freeze([
  "background", "onBackground", "surface", "onSurface", "surfaceVariant", "onSurfaceVariant", "surfaceContainerLowest",
  "surfaceContainerLow", "surfaceContainer", "surfaceContainerHigh", "surfaceContainerHighest", "primary", "onPrimary",
  "primaryContainer", "onPrimaryContainer", "secondary", "onSecondary", "secondaryContainer", "onSecondaryContainer",
  "tertiary", "onTertiary", "tertiaryContainer", "onTertiaryContainer", "error", "onError", "errorContainer",
  "onErrorContainer"
]);
const COLORS = Object.freeze(["primary", "secondary", "tertiary", "error", "warning", "info", "success"]);

/** The monochrome scheme's roles, kebab-case, light or dark. */
function monochromeRoles(dark) {
  const scheme = new SchemeMonochrome(Hct.fromInt(argbFromHex(MONOCHROME_SEED)), dark, 0);
  return Object.fromEntries(MONOCHROME_ROLES.map((name) => [
    name.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`),
    hexFromArgb(MaterialDynamicColors[name].getArgb(scheme))
  ]));
}

const options = createMaterialVuetifyOptions();
if (new URLSearchParams(globalThis.location.search).get("scheme") === "monochrome") {
  for (const [name, theme] of Object.entries(options.theme.themes)) {
    Object.assign(theme.colors, monochromeRoles(name === "dark"));
  }
}

const buttons = () => COLORS.map((color) => h(VBtn, { variant: "tonal", color, text: `The ${color} button`, "data-testid": color }));
const App = () => h(VApp, () => h(VMain, { class: "pa-6 d-flex flex-column ga-3 align-start" }, buttons));

createApp(App).use(createVuetify(options)).mount("#app");
