import assert from "node:assert/strict";
import test from "node:test";
import { resolveWorkspaceThemePalette } from "@jskit-ai/workspaces-core/shared/settings";
import {
  followSystemColorScheme,
  hexColorToRgb,
  setVuetifyPrimaryColorOverride,
  setVuetifyThemeName
} from "../src/client/lib/theme.js";
import { createVuetifyThemeController } from "./support/vuetifyThemeController.js";

test("hexColorToRgb returns Vuetify rgb tuple and rejects invalid values", () => {
  assert.equal(hexColorToRgb("#0f6b54"), "15,107,84");
  assert.equal(hexColorToRgb("#CC3344"), "204,51,68");
  assert.equal(hexColorToRgb("invalid"), "");
});

test("setVuetifyPrimaryColorOverride mutates workspace themes and restores base theme names", () => {
  const themeController = createVuetifyThemeController("light");
  const themeInput = {
    lightPrimaryColor: "#CC3344",
    lightSecondaryColor: "#884455",
    lightSurfaceColor: "#F4F4F4",
    lightSurfaceVariantColor: "#444444",
    darkPrimaryColor: "#BB2233",
    darkSecondaryColor: "#557799",
    darkSurfaceColor: "#202020",
    darkSurfaceVariantColor: "#A0A0A0"
  };
  const expectedLightPalette = resolveWorkspaceThemePalette(themeInput, {
    mode: "light"
  });
  const expectedDarkPalette = resolveWorkspaceThemePalette(themeInput, {
    mode: "dark"
  });

  assert.equal(setVuetifyPrimaryColorOverride(themeController, themeInput), true);
  assert.equal(themeController.global.name.value, "workspace-light");
  assert.equal(themeController.themes.value["workspace-light"].colors.primary, expectedLightPalette.color);
  assert.equal(themeController.themes.value["workspace-light"].colors.secondary, expectedLightPalette.secondaryColor);
  assert.equal(themeController.themes.value["workspace-light"].colors.surface, expectedLightPalette.surfaceColor);
  assert.equal(
    themeController.themes.value["workspace-light"].colors["surface-variant"],
    expectedLightPalette.surfaceVariantColor
  );

  assert.equal(setVuetifyPrimaryColorOverride(themeController, themeInput), false);

  assert.equal(setVuetifyThemeName(themeController, "dark"), true);
  assert.equal(setVuetifyPrimaryColorOverride(themeController, themeInput), true);
  assert.equal(themeController.global.name.value, "workspace-dark");
  assert.equal(themeController.themes.value["workspace-dark"].colors.primary, expectedDarkPalette.color);
  assert.equal(themeController.themes.value["workspace-dark"].colors.secondary, expectedDarkPalette.secondaryColor);
  assert.equal(themeController.themes.value["workspace-dark"].colors.surface, expectedDarkPalette.surfaceColor);
  assert.equal(
    themeController.themes.value["workspace-dark"].colors["surface-variant"],
    expectedDarkPalette.surfaceVariantColor
  );

  assert.equal(setVuetifyPrimaryColorOverride(themeController, null), true);
  assert.equal(themeController.global.name.value, "dark");
  assert.equal(setVuetifyPrimaryColorOverride(themeController, null), false);
});

function createColorSchemeMedia(matches = false) {
  const listeners = new Set();
  return {
    get matches() {
      return matches;
    },
    addEventListener(type, listener) {
      if (type === "change") {
        listeners.add(listener);
      }
    },
    removeEventListener(type, listener) {
      if (type === "change") {
        listeners.delete(listener);
      }
    },
    setMatches(nextMatches) {
      matches = nextMatches;
      for (const listener of [...listeners]) {
        listener({ matches });
      }
    },
    get listenerCount() {
      return listeners.size;
    }
  };
}

function createPreferenceStorage(preference) {
  return {
    getItem: (key) => (key === "jskit.themePreference" ? preference : null),
    setItem() {}
  };
}

test("followSystemColorScheme re-applies the theme when the system scheme changes under the system preference", () => {
  const themeController = createVuetifyThemeController("light");
  const media = createColorSchemeMedia(false);
  const changes = [];
  const stop = followSystemColorScheme(themeController, {
    media,
    storage: createPreferenceStorage("system"),
    onChange: () => changes.push(themeController.global.name.value)
  });

  media.setMatches(true);
  assert.equal(themeController.global.name.value, "dark");
  media.setMatches(false);
  assert.equal(themeController.global.name.value, "light");
  assert.deepEqual(changes, ["dark", "light"]);

  stop();
  assert.equal(media.listenerCount, 0);
  media.setMatches(true);
  assert.equal(themeController.global.name.value, "light");
});

test("followSystemColorScheme leaves a chosen light or dark theme alone", () => {
  const themeController = createVuetifyThemeController("light");
  const media = createColorSchemeMedia(false);
  let changes = 0;
  followSystemColorScheme(themeController, {
    media,
    storage: createPreferenceStorage("light"),
    onChange: () => {
      changes += 1;
    }
  });

  media.setMatches(true);
  assert.equal(themeController.global.name.value, "light");
  assert.equal(changes, 0);
});

test("followSystemColorScheme lets a workspace palette move to its dark theme", () => {
  const themeController = createVuetifyThemeController("light");
  const workspaceTheme = { lightPrimaryColor: "#CC3344", darkPrimaryColor: "#BB2233" };
  setVuetifyPrimaryColorOverride(themeController, workspaceTheme);
  assert.equal(themeController.global.name.value, "workspace-light");
  const media = createColorSchemeMedia(false);
  followSystemColorScheme(themeController, {
    media,
    storage: createPreferenceStorage("system"),
    onChange: () => setVuetifyPrimaryColorOverride(themeController, workspaceTheme)
  });

  media.setMatches(true);
  assert.equal(themeController.global.name.value, "workspace-dark");
});

test("followSystemColorScheme does nothing where the page has no colour scheme query", () => {
  const themeController = createVuetifyThemeController("light");
  const stop = followSystemColorScheme(themeController, { media: null, storage: createPreferenceStorage("system") });
  assert.equal(typeof stop, "function");
  stop();
  assert.equal(themeController.global.name.value, "light");
});
