import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Hct, argbFromHex } from "@material/material-color-utilities";
import { md3 } from "vuetify/blueprints";
import { materialThemes, createMaterialVuetifyOptions } from "../src/client/index.js";
import { materialSymbols, vuetifyAliasNames } from "../src/client/symbols.js";
import { buildSymbolsSource } from "../scripts/generate-symbols.mjs";

const require = createRequire(import.meta.url);
const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const KEBAB = /^[a-z]+(?:-[a-z0-9]+)*$/u;
const HEX = /^#[0-9a-f]{6}$/u;
const MATERIAL_ROLES = [
  "primary", "on-primary", "primary-container", "on-primary-container", "inverse-primary",
  "secondary", "on-secondary", "secondary-container", "on-secondary-container",
  "tertiary", "on-tertiary", "tertiary-container", "on-tertiary-container",
  "error", "on-error", "error-container", "on-error-container",
  "background", "on-background", "surface", "on-surface", "surface-variant", "on-surface-variant",
  "surface-dim", "surface-bright", "surface-container-lowest", "surface-container-low", "surface-container",
  "surface-container-high", "surface-container-highest", "inverse-surface", "inverse-on-surface",
  "outline", "outline-variant", "shadow", "scrim", "surface-tint",
  "primary-fixed", "primary-fixed-dim", "on-primary-fixed", "on-primary-fixed-variant",
  "secondary-fixed", "secondary-fixed-dim", "on-secondary-fixed", "on-secondary-fixed-variant",
  "tertiary-fixed", "tertiary-fixed-dim", "on-tertiary-fixed", "on-tertiary-fixed-variant"
];

test("one seed generates every Material 3 role, light and dark, in kebab-case", () => {
  const themes = materialThemes("#6750A4");
  assert.deepEqual(Object.keys(themes), ["light", "dark"]);
  assert.equal(themes.light.dark, false);
  assert.equal(themes.dark.dark, true);
  for (const theme of [themes.light, themes.dark]) {
    for (const role of MATERIAL_ROLES) {
      assert.match(theme.colors[role], HEX, role);
    }
    for (const [name, value] of Object.entries(theme.colors)) {
      assert.match(name, KEBAB, name);
      assert.match(value, HEX, name);
    }
  }
  // Material Color Utilities' SchemeTonalSpot values for the baseline seed.
  assert.equal(themes.light.colors.primary, "#65558f");
  assert.equal(themes.dark.colors.primary, "#cfbdfe");
  assert.equal(themes.light.colors["secondary-container"], "#e8def8");
  assert.equal(themes.light.colors.surface, "#fdf7ff");
  assert.equal(themes.dark.colors.surface, "#141218");
  assert.equal(themes.light.colors["surface-container-highest"], "#e6e0e9");
});

test("status colours come from customColor harmonized to the seed, each with its container roles", () => {
  const themes = materialThemes("#6750A4");
  for (const status of ["success", "warning", "info"]) {
    for (const theme of [themes.light, themes.dark]) {
      for (const role of [status, `on-${status}`, `${status}-container`, `on-${status}-container`]) {
        assert.match(theme.colors[role], HEX, role);
      }
    }
  }
  // A red seed pulls the green the other way round the hue circle from the baseline purple.
  assert.notEqual(materialThemes("#B3261E").light.colors.success, themes.light.colors.success);
  assert.equal(themes.light.colors["surface-light"], themes.light.colors["surface-container-highest"]);
  for (const theme of [themes.light, themes.dark]) {
    assert.equal(theme.colors["on-surface-container"], theme.colors["on-surface"]);
    assert.equal(theme.colors["on-surface-container-high"], theme.colors["on-surface"]);
  }
});

test("an app's own colours become harmonized custom colour roles, light and dark", () => {
  const themes = materialThemes("#6750A4", { partner: "#0A7D3E", brandAccent: "#FF6D00" });
  for (const theme of [themes.light, themes.dark]) {
    for (const role of ["partner", "on-partner", "partner-container", "on-partner-container", "brand-accent", "on-brand-accent-container"]) {
      assert.match(theme.colors[role], HEX, role);
    }
  }
  assert.notEqual(themes.light.colors.partner, themes.dark.colors.partner);
  assert.notEqual(
    materialThemes("#B3261E", { partner: "#0A7D3E" }).light.colors.partner,
    themes.light.colors.partner,
    "a custom colour is harmonized toward the seed"
  );
  assert.throws(() => materialThemes("#6750A4", { "partner-green": "#0A7D3E" }), /camelCase name/u);
  assert.throws(() => materialThemes("#6750A4", { error: "#0A7D3E" }), /replace the scheme's "error" role/u);
  assert.throws(() => materialThemes("#6750A4", { surfaceContainer: "#0A7D3E" }), /"surface-container" role/u);
  assert.throws(() => materialThemes("#6750A4", { partner: "green" }), /six-digit hex/u);
  assert.deepEqual(
    Object.keys(createMaterialVuetifyOptions({ colors: { partner: "#0A7D3E" } }).theme.themes.light.colors)
      .filter((role) => role.includes("partner")),
    ["partner", "on-partner", "partner-container", "on-partner-container"]
  );
});

test("an app colour with blend: false keeps its own hue; a hex string or { value } stays harmonized", () => {
  const hue = (hex) => Hct.fromInt(argbFromHex(hex)).hue;
  const learning = "#F5C518";
  const kept = materialThemes("#6750A4", { learning: { value: learning, blend: false } });
  const blended = materialThemes("#6750A4", { learning });
  for (const scheme of ["light", "dark"]) {
    for (const role of ["learning", "learning-container"]) {
      assert.ok(Math.abs(hue(kept[scheme].colors[role]) - hue(learning)) < 3, `${scheme} ${role} keeps the colour's hue`);
      assert.ok(Math.abs(hue(blended[scheme].colors[role]) - hue(learning)) > 5, `${scheme} ${role} moves toward the seed`);
    }
    assert.match(kept[scheme].colors["on-learning-container"], HEX);
  }
  assert.deepEqual(materialThemes("#6750A4", { learning: { value: learning } }), blended);
  assert.deepEqual(materialThemes("#6750A4", { learning: { value: learning, blend: true } }), blended);
  assert.throws(() => materialThemes("#6750A4", { learning: { value: learning, blend: "no" } }), /blend: true or false/u);
  assert.throws(() => materialThemes("#6750A4", { learning: { blend: false } }), /six-digit hex/u);
});

test("theme variables carry Material 3 state layers and channel strings for border and shadow", () => {
  const { light, dark } = materialThemes("#6750A4");
  for (const theme of [light, dark]) {
    assert.equal(theme.variables["hover-opacity"], 0.08);
    assert.equal(theme.variables["focus-opacity"], 0.1);
    assert.equal(theme.variables["pressed-opacity"], 0.1);
    assert.equal(theme.variables["dragged-opacity"], 0.16);
    assert.match(theme.variables["border-color"], /^\d+, \d+, \d+$/u);
    assert.match(theme.variables["shadow-color"], /^\d+, \d+, \d+$/u);
  }
  assert.equal(light.variables["border-color"], "202, 196, 207");
});

test("every colour's state layers keep Material 3's one opacity: no colour doubles them", () => {
  const { light, dark } = materialThemes("#6750A4", { brand: "#0B57D0" });
  for (const theme of [light, dark]) {
    const roles = Object.keys(theme.colors).filter((role) => !role.startsWith("on-"));
    assert.ok(roles.includes("primary") && roles.includes("error") && roles.includes("brand-container"));
    for (const role of roles) {
      assert.equal(theme.variables[`theme-${role}-overlay-multiplier`], 1, role);
    }
  }
});

// A browser's localStorage for one origin; `refuse` makes it throw as blocked or full storage does.
function browserStorage({ refuse = false } = {}) {
  const items = new Map();
  const check = () => {
    if (refuse) throw new Error("SecurityError: storage is disabled");
  };
  return {
    items,
    getItem(key) { check(); return items.has(key) ? items.get(key) : null; },
    setItem(key, value) { check(); items.set(key, String(value)); },
    removeItem(key) { check(); items.delete(key); }
  };
}

let pageStarts = 0;
/** One app start in a browser that has `storage`: colorSchemes.js loads afresh, as on every page load. */
async function browserStart(t, storage) {
  globalThis.window = { localStorage: storage };
  t.after(() => delete globalThis.window);
  pageStarts += 1;
  return import(`../src/client/colorSchemes.js?start=${pageStarts}`);
}

const VIBE64_INPUT = ["#1867C0", { learning: { value: "#F5C518", blend: false }, subsystem: { value: "#367E70", blend: false } }];

test("a later start reuses the colours an earlier start computed for the same theme, without computing them", async (t) => {
  const storage = browserStorage();
  const first = (await browserStart(t, storage)).materialThemes(...VIBE64_INPUT);
  assert.deepEqual(first, materialThemes(...VIBE64_INPUT));
  assert.equal(storage.items.size, 1, "the first start keeps its colours for the next");
  const [[item, stored]] = storage.items;
  // Changed where the first start stored it, a colour the next start shows is the stored one: it was not computed.
  storage.setItem(item, stored.replaceAll(`"${first.light.colors.primary}"`, '"#010203"'));
  const later = await browserStart(t, storage);
  const reused = later.materialThemes(...VIBE64_INPUT);
  assert.equal(reused.light.colors.primary, "#010203");
  assert.deepEqual(reused.dark.colors.learning, first.dark.colors.learning);
  assert.equal(reused.light.variables["border-color"], first.light.variables["border-color"]);
  // Each call has its own objects, so an app that changes a theme changes only its own.
  reused.light.colors.primary = "#ffffff";
  reused.light.variables["hover-opacity"] = 1;
  const again = later.materialThemes(...VIBE64_INPUT);
  assert.equal(again.light.colors.primary, "#010203");
  assert.equal(again.light.variables["hover-opacity"], 0.08);
});

test("a changed seed or colour computes the theme again and keeps the last four inputs", async (t) => {
  const storage = browserStorage();
  (await browserStart(t, storage)).materialThemes(...VIBE64_INPUT);
  const [[item, stored]] = storage.items;
  // The light scheme's primary, the first one stored.
  storage.setItem(item, stored.replace(/"primary":"#[0-9a-f]{6}"/u, '"primary":"#010203"'));
  const start = await browserStart(t, storage);
  // The seed's case is not another input: the stored colours are reused for it.
  assert.equal(start.materialThemes("#1867c0", VIBE64_INPUT[1]).light.colors.primary, "#010203");
  const inputs = [
    ["#B3261E", VIBE64_INPUT[1]],
    ["#1867C0", { ...VIBE64_INPUT[1], learning: { value: "#F5C518", blend: true } }],
    ["#1867c0", { subsystem: VIBE64_INPUT[1].subsystem, learning: VIBE64_INPUT[1].learning }],
    ["#6750A4"]
  ];
  for (const input of inputs) {
    assert.deepEqual(start.materialThemes(...input), materialThemes(...input), JSON.stringify(input));
  }
  const kept = JSON.parse(storage.getItem(item));
  assert.equal(kept.inputs.length, 4);
  const next = await browserStart(t, storage);
  for (const input of inputs) {
    assert.deepEqual(next.materialThemes(...input), materialThemes(...input), JSON.stringify(input));
  }
  // The oldest input fell out of storage, so the next start computes it again.
  assert.deepEqual(next.materialThemes(...VIBE64_INPUT), materialThemes(...VIBE64_INPUT));
});

test("a stored input a start reuses becomes the newest, so the app's own theme stays stored while others come and go", async (t) => {
  const storage = browserStorage();
  const others = [["#B3261E"], ["#386A20"], ["#7D5260"], ["#006A6A"]];
  const first = await browserStart(t, storage);
  first.materialThemes(...VIBE64_INPUT);
  for (const input of others.slice(0, 3)) first.materialThemes(...input);
  const [[item, stored]] = storage.items;
  const kept = JSON.parse(stored);
  // The app's theme is the oldest of the four; marked where it is stored, a start that shows the mark reused it.
  kept.inputs[3].light.primary = "#010203";
  storage.setItem(item, JSON.stringify(kept));
  const second = await browserStart(t, storage);
  assert.equal(second.materialThemes(...VIBE64_INPUT).light.colors.primary, "#010203");
  second.materialThemes(...others[3]);
  const third = await browserStart(t, storage);
  assert.equal(third.materialThemes(...VIBE64_INPUT).light.colors.primary, "#010203",
    "the reused input was newer than the three others, so a fifth input did not push it out");
  assert.equal(JSON.parse(storage.getItem(item)).inputs.length, 4);
});

test("a page remembers the colours of its last sixteen inputs: a seventeenth pushes out the oldest, which it then reads again", async (t) => {
  const seeds = Array.from({ length: 17 }, (_, index) => `#${(0x102030 + index * 0x050403).toString(16)}`);
  // An earlier start stored the two oldest inputs; marked where they are stored, a page that shows the mark read them.
  const earlier = browserStorage();
  const before = await browserStart(t, earlier);
  before.materialThemes(seeds[1]);
  before.materialThemes(seeds[0]);
  const [[item, stored]] = earlier.items;
  const marked = JSON.parse(stored);
  for (const entry of marked.inputs) entry.light.primary = "#010203";
  const storage = browserStorage();
  const page = await browserStart(t, storage);
  const computed = seeds.map((seed) => page.materialThemes(seed).light.colors.primary);
  storage.setItem(item, JSON.stringify(marked));
  assert.notEqual(computed[1], "#010203");
  assert.equal(page.materialThemes(seeds[1]).light.colors.primary, computed[1],
    "the sixteenth newest input is still remembered: the page did not read storage for it");
  assert.equal(page.materialThemes(seeds[0]).light.colors.primary, "#010203",
    "the oldest of seventeen inputs was forgotten: the page read it again");
});

test("colours stored under another revision, or that are not a scheme's, are computed again", async (t) => {
  const computed = materialThemes(...VIBE64_INPUT);
  const tampered = (change) => {
    const storage = browserStorage();
    return browserStart(t, storage).then(({ materialThemes: themes }) => {
      themes(...VIBE64_INPUT);
      const [[item, stored]] = storage.items;
      storage.setItem(item, JSON.stringify(change(JSON.parse(stored))));
      return storage;
    });
  };
  const cases = {
    "an older revision": (stored) => ({ ...stored, revision: stored.revision - 1, inputs: stored.inputs.map((entry) => ({ ...entry, light: { ...entry.light, primary: "#010203" } })) }),
    "a value that is not a hex colour": (stored) => ({ ...stored, inputs: stored.inputs.map((entry) => ({ ...entry, light: { ...entry.light, primary: "red; } body { display: none" } })) }),
    "a role name that is not one": (stored) => ({ ...stored, inputs: stored.inputs.map((entry) => ({ ...entry, light: { ...entry.light, "x} body {": "#010203" } })) }),
    "a missing role": (stored) => ({
      ...stored,
      inputs: stored.inputs.map((entry) => ({ ...entry, light: Object.fromEntries(Object.entries(entry.light).filter(([role]) => role !== "primary")) }))
    }),
    "a missing role of an app colour": (stored) => ({
      ...stored,
      inputs: stored.inputs.map((entry) => ({ ...entry, dark: Object.fromEntries(Object.entries(entry.dark).filter(([role]) => role !== "on-learning-container")) }))
    }),
    "not this module's": () => ["#010203"]
  };
  for (const [name, change] of Object.entries(cases)) {
    const storage = await tampered(change);
    assert.deepEqual((await browserStart(t, storage)).materialThemes(...VIBE64_INPUT), computed, name);
    // The computed colours replace the unusable ones: the input is stored once.
    assert.equal(JSON.parse(storage.getItem("jskit:material-themes")).inputs.length, 1, name);
  }
  const garbage = browserStorage();
  garbage.setItem("jskit:material-themes", "{not json");
  assert.deepEqual((await browserStart(t, garbage)).materialThemes(...VIBE64_INPUT), computed);
  assert.equal(JSON.parse(garbage.getItem("jskit:material-themes")).inputs.length, 1);
});

// The colours of each stored revision: one digest of three inputs' light and dark colours, which is what a browser
// stores (each start builds its themes' variables from them).
const REVISION_COLOURS = Object.freeze({ 1: "91308426d160318bcfc8363055a003919c691a6dd00da36fe9ff1779827c5caf" });

test("the colours a theme input gives change only with the revision browsers store them under", async (t) => {
  const storage = browserStorage();
  const { materialThemes: themes } = await browserStart(t, storage);
  const colours = [themes("#6750A4"), themes(...VIBE64_INPUT), themes("#B3261E", { partner: "#0A7D3E", brandAccent: "#FF6D00" })];
  const { revision } = JSON.parse(storage.getItem("jskit:material-themes"));
  // A browser keeps showing the colours it stored until the revision changes.
  const stored = colours.map(({ light, dark }) => ({ light: light.colors, dark: dark.colors }));
  assert.equal(createHash("sha256").update(JSON.stringify(stored)).digest("hex"), REVISION_COLOURS[revision],
    `The colours differ from revision ${revision}'s: bump THEMES_REVISION in colorSchemes.js and record its digest here.`);
});

test("a browser that refuses storage still gets its theme", async (t) => {
  const { materialThemes: themes } = await browserStart(t, browserStorage({ refuse: true }));
  assert.deepEqual(themes(...VIBE64_INPUT), materialThemes(...VIBE64_INPUT));
  globalThis.window = {
    get localStorage() { throw new Error("SecurityError: the document is sandboxed"); }
  };
  pageStarts += 1;
  const sandboxed = await import(`../src/client/colorSchemes.js?start=${pageStarts}`);
  assert.deepEqual(sandboxed.materialThemes(...VIBE64_INPUT), materialThemes(...VIBE64_INPUT));
});

// A window whose document's fonts list each face asked for, answering with `answer`.
function fontsWindow(t, answer = () => Promise.resolve([])) {
  const loads = [];
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
    document: {
      fonts: {
        load(font) {
          loads.push(font);
          return answer(font);
        }
      }
    }
  };
  t.after(() => delete globalThis.window);
  return loads;
}

test("in a browser the Vuetify options start loading the theme's typefaces, regular and medium, without waiting", (t) => {
  const loads = fontsWindow(t, () => new Promise(() => {}));
  const robotoFlex = '"Roboto Flex Variable", "Roboto Flex", Roboto, system-ui, sans-serif';

  createMaterialVuetifyOptions();
  assert.deepEqual(loads, [`400 1em ${robotoFlex}`, `500 1em ${robotoFlex}`]);

  loads.length = 0;
  createMaterialVuetifyOptions({ typography: { brand: '"Fraunces", serif', plain: '"Inter", sans-serif' } });
  assert.deepEqual(loads, [
    '400 1em "Fraunces", serif',
    '500 1em "Fraunces", serif',
    '400 1em "Inter", sans-serif',
    '500 1em "Inter", sans-serif'
  ]);
});

test("a typeface that fails to load leaves the fallback in place, with no unhandled failure", async (t) => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const loads = fontsWindow(t, () => Promise.reject(new Error("NetworkError: the font did not load")));

  const options = createMaterialVuetifyOptions();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(loads.length, 2);
  assert.equal(options.theme.themes.light.variables["font-body"], '"Roboto Flex Variable", "Roboto Flex", Roboto, system-ui, sans-serif');
  assert.deepEqual(unhandled, []);
});

test("a seed that is not a six-digit hex colour is refused", () => {
  assert.throws(() => materialThemes("purple"), /six-digit hex/u);
  assert.throws(() => createMaterialVuetifyOptions({ seed: "#123" }), /six-digit hex/u);
});

test("the Vuetify options follow the system scheme on the md3 blueprint with Material Symbols", () => {
  const options = createMaterialVuetifyOptions({
    seed: "#006A6A",
    icons: { myLeaf: "M1 1h22v22H1z" }
  });
  assert.equal(options.theme.defaultTheme, "system");
  assert.deepEqual(Object.keys(options.theme.themes), ["light", "dark"]);
  assert.equal(options.blueprint, md3);
  assert.equal(options.icons.defaultSet, "svg");
  assert.equal(options.icons.aliases.arrowBack, materialSymbols.arrowBack);
  assert.equal(options.icons.aliases.myLeaf, "svg:M1 1h22v22H1z");
  // A card's 12dp corners are in material.css; a rounded default would be an inline style a dialog's 28dp couldn't beat.
  assert.ok("rounded" in options.defaults.VCard);
  assert.equal(options.defaults.VCard.rounded, undefined);
  // Cards rest flat; variant="elevated" keeps Material 3's level 1, which a default elevation would add to every card.
  assert.equal(options.defaults.VCard.variant, "flat");
  assert.equal("elevation" in options.defaults.VCard, false);
  assert.deepEqual(options.defaults.VExpansionPanels, { flat: true });
  assert.deepEqual(options.defaults.VBottomSheet, { contentClass: "jskit-material-bottom-sheet" });
  assert.equal(options.defaults.VChip.rounded, 8);
  assert.equal(options.defaults.VFab.rounded, 16);
  assert.equal(options.defaults.VChip.closeIcon, "$close");
  assert.equal(options.defaults.VSwitch.inset, "material");
  assert.equal(options.defaults.VSnackbar.color, "inverse-surface");
  // A button with `to` is active only on exactly its route.
  assert.equal(options.defaults.VBtn.exact, true);
  // Fields keep their supporting-text line, so an error or hint appears without moving the form below it, and a
  // focused field draws its outline and label in primary, as a Material 3 text field does. A field's menu keeps its
  // chosen item in on-surface, as before: Vuetify colours the menu's items with the field's colour unless itemColor says.
  for (const field of ["VFileInput", "VTextarea", "VTextField"]) {
    assert.deepEqual(options.defaults[field], { color: "primary", variant: "outlined" }, field);
  }
  for (const field of ["VAutocomplete", "VCombobox", "VSelect"]) {
    assert.deepEqual(options.defaults[field], { color: "primary", itemColor: "on-surface", variant: "outlined" }, field);
  }
  assert.throws(() => createMaterialVuetifyOptions({ icons: { "my-leaf": "M0 0" } }), /camelCase/u);
  // A glyph already given as Vuetify's svg: alias is kept as it is; a name without its path data is refused.
  assert.equal(createMaterialVuetifyOptions({ icons: { myLeaf: " svg:M1 1h22v22H1z " } }).icons.aliases.myLeaf, "svg:M1 1h22v22H1z");
  assert.throws(() => createMaterialVuetifyOptions({ icons: { myLeaf: "  " } }), /Theme icon "myLeaf" needs a camelCase name and the icon's 24x24 SVG path data/u);
  assert.throws(() => createMaterialVuetifyOptions({ icons: { myLeaf: null } }), /Theme icon "myLeaf"/u);
});

test("every icon alias is a Material Symbols path and replaces every Vuetify alias", async () => {
  const vuetifyIconset = await readFile(require.resolve("vuetify/iconsets/mdi"), "utf8");
  const vuetifyAliases = [...vuetifyIconset.matchAll(/^ {2}(\w+): '/gmu)].map((match) => match[1]);
  assert.ok(vuetifyAliases.length > 50);
  assert.deepEqual([...vuetifyAliases].sort(), [...vuetifyAliasNames].sort());
  for (const [name, value] of Object.entries(materialSymbols)) {
    assert.match(name, /^[a-z][A-Za-z0-9]*$/u);
    assert.match(value, /^svg:[Mm][-0-9.,A-Za-z ]+$/u, name);
  }
  for (const alias of ["arrowBack", "add", "delete", "moreVert", "search", "filterList", "home", "homeFilled"]) {
    assert.ok(materialSymbols[alias], alias);
  }
  assert.notEqual(materialSymbols.home, materialSymbols.homeFilled);
});

test("the generated symbols file is current", async () => {
  const current = await readFile(path.join(PACKAGE_ROOT, "src/client/symbols.js"), "utf8");
  assert.equal(current, await buildSymbolsSource());
});

test("material.css holds the exact-size rules without Sass or !important", async () => {
  const css = await readFile(path.join(PACKAGE_ROOT, "src/client/material.css"), "utf8");
  assert.doesNotMatch(css, /!important/u);
  assert.doesNotMatch(css, /\$[a-z-]+\s*:/u);
  assert.match(css, /--v-btn-height: 40px/u);
  assert.match(css, /height: max\(100%, 48px\)/u);
  // Every button size gets the touch target, not only the default one, and a long label ends in an ellipsis.
  assert.match(
    css,
    /\.v-btn:not\(\.v-btn--stacked\)::before \{[^}]*inset-block: min\(0px, calc\(50% - 24px\)\);[^}]*inset-inline: min\(0px, calc\(50% - 24px\)\);/u
  );
  // A button that follows another stops its target at its own edge on that side, and no icon button is under 32dp,
  // so adjacent compact icon buttons each answer their own presses.
  assert.match(css, /\.v-btn \+ \.v-btn:not\(\.v-btn--stacked\)::before \{\s*inset-inline-start: 0;\s*\}/u);
  assert.match(css, /\.v-btn--icon:not\(\.v-fab \.v-btn\) \{\s*min-height: 32px;\s*min-width: 32px;\s*\}/u);
  assert.match(css, /\.v-btn:not\(\.v-btn--stacked\) \{[^}]*contain: layout;/u);
  // Every switch, checkbox and radio's touch target is measured where it is drawn, in touchTargets.browser.test.js.
  // FABs keep their own sizes: the common and icon button sizes leave them out.
  assert.match(css, /\.v-btn--size-default:not\(\.v-btn--stacked, \.v-btn--icon, \.v-fab \.v-btn\) \{[^}]*--v-btn-height: 40px;/u);
  assert.match(css, /\.v-btn--icon\.v-btn--size-default:not\(\.v-fab \.v-btn\) \{[^}]*--v-btn-height: 28px;/u);
  assert.match(css, /\.v-fab--extended \.v-btn \{[^}]*--v-btn-height: var\(--jskit-fab-size\);/u);
  assert.doesNotMatch(css, /\.v-btn--size-default:not\(\.v-btn--stacked\)::before/u);
  assert.match(css, /> \.v-btn__content:not\(:has\(> \*\)\) \{[^}]*text-overflow: ellipsis;/u);
  assert.match(css, /border-radius: 28px;/u);
  assert.match(css, /v-dialog--fullscreen[^{]+\{\s*border-radius: 0;/u);
  assert.match(css, /border-radius: 28px 28px 0 0/u);
  assert.match(css, /cubic-bezier\(0\.2, 0, 0, 1\)/u);
  assert.match(css, /prefers-reduced-motion: reduce/u);
  assert.match(css, /Roboto Flex/u);
  assert.match(css, /@layer vuetify-overrides \{/u);
  assert.match(css, /\.text-on-surface-variant \{\s*color: rgb\(var\(--v-theme-on-surface-variant\)\);/u);
});

// Vuetify gives an on-* role only the class ".on-<role>", so color="on-<role>" finds no text-on-<role> class unless
// material.css has one: it has one for every Material 3 on-* role the scheme defines (surface-light is a Vuetify-only
// name, so its on-surface-light is not one), and none for a role the scheme lacks.
test("material.css has a text-on-* class for every Material 3 on-* role of the scheme", async () => {
  const css = await readFile(path.join(PACKAGE_ROOT, "src/client/material.css"), "utf8");
  const onRoles = Object.keys(materialThemes("#6750A4").light.colors)
    .filter((role) => role.startsWith("on-") && role !== "on-surface-light")
    .sort();
  const classes = [...css.matchAll(/^ {2}\.text-(on-[a-z-]+) \{\s*color: rgb\(var\(--v-theme-(on-[a-z-]+)\)\);\s*\}/gmu)];
  for (const [, name, role] of classes) assert.equal(name, role, `.text-${name} reads its own role`);
  assert.deepEqual(classes.map(([, name]) => name).sort(), onRoles);
  assert.ok(onRoles.includes("on-primary-fixed-variant") && onRoles.includes("on-surface-container-high"), onRoles.join(", "));
});

test("segmented buttons and filter chips select in secondary-container; a menu's own list is the menu's container", () => {
  const { defaults } = createMaterialVuetifyOptions();
  assert.deepEqual(defaults.VBtnToggle, {
    border: true,
    color: "secondary-container",
    divided: true,
    rounded: "pill",
    variant: "flat"
  });
  assert.deepEqual(defaults.VChipGroup, { color: "secondary-container", filter: true, variant: "flat" });
  // A menu's own list is drawn by material.css, not VMenu sub-component defaults, under which Vuetify 4.2.1 to 4.3.2
  // lose a v-select's typeahead match when an ancestor re-renders (README, Upstream workarounds).
  assert.equal(defaults.VMenu, undefined, "no VMenu sub-component defaults");
  // VDialog is Vuetify's other root defaults provider: a dialog's card is drawn by material.css too.
  assert.equal(defaults.VDialog, undefined, "no VDialog defaults");
});

test("sliders and range sliders are Material 3's pill sliders, primary with a secondary-container inactive track", () => {
  const { defaults } = createMaterialVuetifyOptions();
  // Nothing sets thumbColor or trackFillColor, which Vuetify prefers to `color`: an app's color prop still sets the
  // active track and the handle. sliders.browser.test.js measures what material.css then draws.
  const slider = { color: "primary", trackColor: "secondary-container", variant: "pill" };
  assert.deepEqual(defaults.VSlider, slider);
  assert.deepEqual(defaults.VRangeSlider, slider);
});

test("a linear progress indicator's track is secondary-container", () => {
  const { defaults } = createMaterialVuetifyOptions();
  // Only the track: `color` stays the app's, so its color prop still sets the bar and the stop, and a loader in a
  // coloured bar or card keeps the text colour it inherits. loading.browser.test.js measures what Vuetify then draws.
  assert.deepEqual(defaults.VProgressLinear, { bgColor: "secondary-container" });
});

test("material.css draws cards, a dialog's card and a bottom sheet's card", async () => {
  const css = await readFile(path.join(PACKAGE_ROOT, "src/client/material.css"), "utf8");
  assert.match(css, /\n {2}\.v-card \{\s*border-radius: 12px;\s*\}/u);
  assert.match(
    css,
    /\.v-dialog:not\(\.v-bottom-sheet\) > \.v-overlay__content > form > \.v-card \{[^}]*box-shadow: 0px 1px 3px 0px[^}]*0px 4px 8px 3px/u
  );
  assert.match(
    css,
    /@layer vuetify-utilities \{[\s\S]*\.v-dialog:not\(\.v-bottom-sheet\) > \.v-overlay__content > form > \.v-card\.bg-surface-container-low \{[^}]*background-color: rgb\(var\(--v-theme-surface-container-high\)\);/u
  );
  assert.match(css, /\.v-bottom-sheet > \.v-overlay__content > form > \.v-card \{\s*border-radius: 0;/u);
});

test("material.css draws a menu's own list as its container and leaves other lists in a menu plain", async () => {
  const css = await readFile(path.join(PACKAGE_ROOT, "src/client/material.css"), "utf8");
  assert.match(
    css,
    /@layer vuetify-utilities \{\s*\/\*[^*]*\*\/\s*\.v-menu > \.v-overlay__content > \.v-list\.bg-transparent \{\s*background-color: rgb\(var\(--v-theme-surface-container\)\);/u
  );
  assert.match(css, /\.v-menu > \.v-overlay__content > \.v-list \{[^}]*box-shadow: 0px 1px 2px 0px[^}]*0px 2px 6px 2px/u);
  assert.doesNotMatch(css, /\.v-menu > \.v-overlay__content > \.v-(?:card|sheet)/u);
});

// Material 3's outlined button: its outline is the outline role whatever its label's colour, so a UI kit's neutral
// (secondary) outlined button has the fields' outline, not a bright one in its label's colour.
test("an outlined button draws the outline role around it in any colour, and its label in primary unless it names one", async () => {
  const css = await readFile(path.join(PACKAGE_ROOT, "src/client/material.css"), "utf8");
  const block = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    return css.match(new RegExp(`\\n\\s*${escaped}\\s*\\{([^}]*)\\}`, "u"))?.[1] || "";
  };
  assert.match(block(".v-btn--variant-outlined"), /border-color: rgb\(var\(--v-theme-outline\)\);/u);
  const unnamed = block('.v-btn--variant-outlined:not([class*=" text-"])');
  assert.match(unnamed, /color: rgb\(var\(--v-theme-primary\)\);/u);
  assert.doesNotMatch(unnamed, /border-color/u);
});

test("material.css draws segmented buttons, filter chips, fixed tabs and dialog actions as Material 3 does", async () => {
  const css = await readFile(path.join(PACKAGE_ROOT, "src/client/material.css"), "utf8");
  const rule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    return css.match(new RegExp(`(?:^|\\n)\\s*${escaped}[^{]*\\{([^}]*)\\}`, "u"))?.[1] || "";
  };
  // The check a selected segment or filter chip leads with is Material Symbols' own check glyph.
  const check = materialSymbols.check.slice("svg:".length);
  const mask = css.match(/mask: url\("data:image\/svg\+xml,[^"]*d='([^']+)'/u)?.[1];
  assert.equal(mask, check);
  assert.match(rule(".v-btn-toggle.v-btn-group--horizontal"), /grid-auto-columns: 1fr;/u);
  assert.match(rule(".v-btn-toggle.v-btn-group--horizontal.v-btn-group--density-default"), /height: 40px;/u);
  assert.match(rule(".v-btn-toggle"), /border-color: rgb\(var\(--v-theme-outline\)\);[\s\S]*overflow: visible;/u);
  // Every button group's segments have 12dp sides, after the common button's 24dp (and 16dp beside an icon) rules.
  assert.match(rule(".v-btn-group > .v-btn.v-btn--size-default"), /min-width: 48px;\s*padding-inline: 12px;/u);
  assert.ok(css.indexOf(".v-btn-group > .v-btn.v-btn--size-default") > css.indexOf(":has(> .v-btn__append)"));
  assert.match(css, /\.v-chip--filter,\s*\.v-chip\[aria-pressed\] \{[^}]*border: thin solid rgb\(var\(--v-theme-outline\)\);/u);
  assert.match(css, /\.v-chip--filter\.v-chip--selected,\s*\.v-chip\[aria-pressed="true"\] \{[^}]*secondary-container/u);
  assert.match(rule(".v-chip--variant-outlined:not"), /border-color: rgb\(var\(--v-theme-outline\)\);/u);
  assert.match(rule(".v-tabs--grow .v-tab"), /flex: 1 1 0;[\s\S]*min-width: max-content;/u);
  assert.match(css, /\.v-dialog > \.v-overlay__content > \.v-card > \.v-card-actions,[^{]*\{\s*gap: 8px;\s*padding: 0 24px 24px;/u);
  // A pagination's current page has the activated layer, not the border opacity; a shown placeholder is
  // on-surface-variant, and a labelled field still hides it until active.
  assert.match(
    rule(".v-pagination .v-pagination__item--is-active .v-btn__overlay"),
    /opacity: calc\(var\(--v-activated-opacity\) \* var\(--v-theme-overlay-multiplier\)\);/u
  );
  assert.match(
    css,
    /\.v-field:is\(\.v-field--active, \.v-field--no-label\) :is\(input, textarea\)::placeholder \{\s*color: rgb\(var\(--v-theme-on-surface-variant\)\);\s*opacity: 1;/u
  );
  // A resting field's label and a valid field's supporting text are on-surface-variant at full strength, not on-surface
  // at the medium-emphasis opacity.
  assert.match(
    css,
    /\.v-field:not\(\.v-field--focused, \.v-field--error\) \.v-label\.v-field-label \{\s*color: rgb\(var\(--v-theme-on-surface-variant\)\);\s*opacity: 1;/u
  );
  // So are a valid field's messages, beside its character counter. The counter, valid and invalid, a radio group's own
  // label and a selection control's description are measured where they are drawn, in accessibility.browser.test.js.
  assert.match(
    css,
    /\.v-input:not\(\.v-input--error, \.v-input--disabled\) > \.v-input__details :is\(\.v-messages, \.v-counter\) \{\s*color: rgb\(var\(--v-theme-on-surface-variant\)\);\s*opacity: 1;/u
  );
  // So is an inactive, uncoloured list item's subtitle; every enabled item's subtitle, an active one's included, is
  // at full strength in the item's own colour.
  assert.match(
    css,
    /\.v-list-item:not\(\.v-list-item--active, \.v-list-item--disabled, \[class\*=" text-"\]\) \.v-list-item-subtitle \{\s*color: rgb\(var\(--v-theme-on-surface-variant\)\);\s*\}/u
  );
  assert.match(css, /\.v-list-item:not\(\.v-list-item--disabled\) \.v-list-item-subtitle \{\s*opacity: 1;\s*\}/u);
  // A card's subtitle, on every kind of card, is measured where it is drawn, in accessibility.browser.test.js.
  // An overlay (a tooltip, a closed eager menu) is hidden whole while its content is.
  assert.match(css, /\.v-overlay:has\(> \.v-overlay__content\[style\*="display: none"\]\) \{\s*display: none;\s*\}/u);
  // A disabled container button is on-surface 12% and 38%, unlayered over its colour class.
  assert.match(
    css,
    /^\.v-btn--disabled:is\(\.v-btn--variant-flat, \.v-btn--variant-elevated, \.v-btn--variant-tonal\) \{\s*background-color: rgba\(var\(--v-theme-on-surface\), 0\.12\);/mu
  );
  // The touch target unclips buttons, so their state layer, underlay and ripple keep the button's corners themselves.
  assert.match(
    css,
    /\.v-btn > \.v-btn__overlay,\s*\.v-btn > \.v-btn__underlay,\s*\.v-btn > \.v-ripple__container,\s*\.v-chip > \.v-chip__overlay,\s*\.v-chip > \.v-chip__underlay,\s*\.v-chip > \.v-ripple__container \{\s*border-radius: inherit;/u
  );
});

// The cascade layer a rule of material.css sits in: the last `@layer <name> {` before it whose block is still open at
// the rule, or "" when none is.
function layerOf(css, index) {
  const layers = [...css.slice(0, index).matchAll(/@layer ([a-z-]+) \{/gu)];
  for (const layer of layers.reverse()) {
    const between = css.slice(layer.index + layer[0].length, index);
    const depth = 1 + (between.match(/\{/gu)?.length ?? 0) - (between.match(/\}/gu)?.length ?? 0);
    if (depth > 0) return layer[1];
  }
  return "";
}

function ruleOf(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`, "u").exec(css);
  return match ? { body: match[1], layer: layerOf(css, match.index) } : { body: "", layer: "" };
}

// Material 3's unselected switch: a surface-container-highest track with an outline border and an outline thumb.
// Vuetify's inset "material" switch mixes surface-variant with fixed greys, which assumes Vuetify's dark
// surface-variant; Material 3's is light in a light scheme, so the off track came out inverted. A switch that is on,
// disabled or invalid keeps its own look.
test("an unselected switch draws its track and thumb from Material 3's roles in light and dark", async () => {
  const css = await readFile(path.join(PACKAGE_ROOT, "src/client/material.css"), "utf8");
  const control =
    ".v-switch--inset-material .v-selection-control:not(.v-selection-control--dirty, .v-selection-control--disabled, .v-selection-control--error)";
  const track = ruleOf(css, `${control} .v-switch__track`);
  assert.equal(track.layer, "vuetify-overrides", "the track rule sits in the overrides layer, over Vuetify's switch");
  assert.match(track.body, /background-color: rgb\(var\(--v-theme-surface-container-highest\)\);/u);
  assert.match(track.body, /border-color: rgb\(var\(--v-theme-outline\)\);/u);
  const thumb = ruleOf(css, `${control} .v-switch__thumb`);
  assert.equal(thumb.layer, "vuetify-overrides");
  assert.match(thumb.body, /background-color: rgb\(var\(--v-theme-outline\)\);/u);
  assert.match(thumb.body, /color: rgb\(var\(--v-theme-surface-container-highest\)\);/u);
  // Both themes read the same roles, so each scheme gives its own colours: no fixed grey or surface-variant mix.
  assert.doesNotMatch(`${track.body}${thumb.body}`, /color-mix|surface-variant|#[0-9a-f]{3,6}/u);
  const { themes } = createMaterialVuetifyOptions().theme;
  for (const theme of [themes.light, themes.dark]) {
    assert.match(theme.colors["surface-container-highest"], HEX);
    assert.match(theme.colors.outline, HEX);
  }
});

// A link in running text takes the scheme's primary role. Vuetify gives a bare link no colour, so the browser's own
// blue and visited purple showed. The rule sits in Vuetify's lowest layer, so every component that draws a link of its
// own (a button, list item, card or chip with `to`), every colour class and every app rule keeps its colour.
test("a plain link in text takes the primary role, under every component's and class's colour", async () => {
  const css = await readFile(path.join(PACKAGE_ROOT, "src/client/material.css"), "utf8");
  const link = ruleOf(css, "a");
  assert.equal(link.layer, "vuetify-core", "the link rule sits in Vuetify's lowest layer");
  assert.match(link.body, /^\s*color: rgb\(var\(--v-theme-primary\)\);\s*$/u);
  // On a surface drawn in a strong colour role a link takes that surface's own text colour, since primary text on a
  // primary or inverse surface does not show: it stays underlined.
  const onColour = ruleOf(css, ":is(.v-snackbar, .v-alert--variant-flat, .v-alert--variant-elevated, .bg-primary, " +
    ".bg-secondary, .bg-tertiary, .bg-error, .bg-success, .bg-info, .bg-warning, .bg-inverse-surface) a");
  assert.equal(onColour.layer, "vuetify-core");
  assert.match(onColour.body, /^\s*color: inherit;\s*$/u);
});
