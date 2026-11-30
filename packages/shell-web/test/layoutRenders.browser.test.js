import assert from "node:assert/strict";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { sharedBrowserFixture } from "../../../tooling/testUtils/browserFixture.mjs";

// What the shell draws again, part by part, as a person uses it: the layout (ShellLayout), its app bar, drawer, main
// area, route transition and navigation bar, and the page. A pull-to-refresh redrew the layout, and with it every part,
// on each move of the finger (271 component renders for a ten-move pull); a layout mounted through the
// application-shell pattern's wrapper, a render function, got slots Vue treats as dynamic, so each of its renders
// redrew the app bar and the main area too, whatever changed. Each case reports its counts as diagnostics.
const SKIP = process.env.JSKIT_SHELL_WEB_BROWSER_INTEGRATION === "1"
  ? false
  : "set JSKIT_SHELL_WEB_BROWSER_INTEGRATION=1 to check what the shell draws again";
const FIXTURE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/adaptive-shell");
const open = sharedBrowserFixture({ fixtureRoot: FIXTURE_ROOT, configFile: "vite.config.mjs" });
const MEDIUM = Object.freeze({ width: 768, height: 1024 });
const COMPACT = Object.freeze({ width: 390, height: 844 });
const PARTS = Object.freeze({
  layout: "ShellLayout",
  appBar: "VAppBar#jskit-shell-app-bar",
  drawer: "VNavigationDrawer#jskit-shell-drawer",
  main: "VMain",
  routeTransition: "ShellRouteTransition",
  bottomNavigation: "VBottomNavigation#jskit-shell-bottom-nav",
  page: "ScreenPage"
});

// Runs in the page before the app. The fixture runs on Vite's development server, where Vue reports each component it
// mounts and updates to a devtools hook; this hook counts, per component, the renders that drew a new tree (Vue also
// reports a component each time one of its compiled slots runs, which draws nothing of its own). It also counts, for
// the app bar and the main area, the renders their parent asked for: Vue's parent updates a child only when it gives
// the child something new, or when the child's slots are dynamic.
function countRenders(parts) {
  const counts = {};
  const drawn = new WeakMap();
  const add = (key) => {
    counts[key] = (counts[key] ?? 0) + 1;
  };
  function label(instance) {
    const name = instance.type.name || instance.type.__name || "anonymous";
    // The application-shell pattern's wrapper is named ShellLayout too; Vite gives each component its file.
    if (String(instance.type.__file || "").includes("/patterns/")) {
      return `${name} (pattern)`;
    }
    // Each outlet by what it draws: a page's section tabs, the navigation, the bar's items.
    if (name === "ShellOutlet") {
      return `${name}:${instance.props.target}`;
    }
    const testId = instance.attrs?.["data-testid"];
    return testId ? `${name}#${testId}` : name;
  }
  globalThis.__VUE_DEVTOOLS_GLOBAL_HOOK__ = {
    emit(event, _app, _uid, _parentUid, instance) {
      if (!instance?.subTree) {
        return;
      }
      if (event === "component:added") {
        drawn.set(instance, instance.subTree);
        const name = label(instance);
        if (name === parts.appBar || name === parts.main) {
          const update = instance.update;
          instance.update = () => {
            add(`${name} from its parent`);
            return update();
          };
        }
      } else if (event === "component:updated" && drawn.get(instance) !== instance.subTree) {
        drawn.set(instance, instance.subTree);
        add(label(instance));
      }
    },
    on() {},
    once() {},
    off() {}
  };
  globalThis.__shellRenders = () => {
    const taken = { ...counts };
    for (const key of Object.keys(counts)) {
      delete counts[key];
    }
    return taken;
  };
}

async function frames(page, count) {
  await page.evaluate((remaining) => new Promise((resolve) => {
    const step = () => (--remaining <= 0 ? resolve() : requestAnimationFrame(step));
    requestAnimationFrame(step);
  }), count);
}

async function settle(page) {
  await page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== "running"));
  await frames(page, 5);
}

/** The renders since the last call, and none counted after it. */
const renders = (page) => page.evaluate(() => globalThis.__shellRenders());

async function openSettled(t, url) {
  const { vite, browser } = await open(t);
  const page = await browser.newPage({ baseURL: vite.baseURL, viewport: COMPACT });
  await page.addInitScript(countRenders, PARTS);
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  t.after(() => assert.deepEqual(errors, [], "the page threw"));
  await page.goto(url);
  await page.waitForFunction(() => document.querySelector("[data-shell-page]") &&
    !document.querySelector(".shell-layout--waiting, .shell-layout--placing"));
  await settle(page);
  t.diagnostic(`settle: ${JSON.stringify(await renders(page))}`);
  return page;
}

// The parts of `counts` that drew again, by part name.
function partsDrawn(counts, names) {
  return Object.fromEntries(names.map((name) => [name, counts[PARTS[name]] ?? 0]).filter(([, count]) => count > 0));
}

// The fixture's /home/reports page draws two rows of section tabs, each a ShellOutlet of page.section-nav placements.
const SECTION_OUTLETS = Object.freeze(["ShellOutlet:reports:section-nav", "ShellOutlet:reports-views:section-nav"]);
const SECTION_TABS = Object.freeze(["ShellSectionTabLinkItem", "ShellTabLinkItem"]);

// How often each section row and its tabs drew in `counts`, zeros included.
function sectionsDrawn(counts) {
  return Object.fromEntries([...SECTION_OUTLETS, ...SECTION_TABS].map((name) => [name, counts[name] ?? 0]));
}

test("a pull redraws its indicator alone: neither the layout, nor its app bar, drawer, main area or navigation bar, nor the page", {
  skip: SKIP,
  timeout: 90_000
}, async (t) => {
  const page = await openSettled(t, "/home");
  const touch = { pointerId: 41, pointerType: "touch", isPrimary: true, button: 0 };
  await page.dispatchEvent("body", "pointerdown", { ...touch, clientX: 180, clientY: 90 });
  for (let move = 1; move <= 10; move += 1) {
    await page.dispatchEvent("body", "pointermove", { ...touch, clientX: 180, clientY: 90 + move * 10 });
    await frames(page, 1);
  }
  const shown = await page.getByTestId("jskit-shell-pull-refresh").isVisible();
  // Released short of the refresh distance, so the pull ends without a refresh.
  await page.dispatchEvent("body", "pointerup", { ...touch, clientX: 180, clientY: 190 });
  await settle(page);
  const counts = await renders(page);
  t.diagnostic(`pull: ${JSON.stringify(counts)}`);

  assert.equal(shown, true, "the pull-to-refresh indicator did not show while the page was pulled");
  assert.deepEqual(partsDrawn(counts, Object.keys(PARTS)), {}, "a pull's moves drew these parts again");
});

test("through the application-shell pattern's wrapper, the layout redraws neither its app bar nor its main area when the drawer opens, and the page never runs again", {
  skip: SKIP,
  timeout: 90_000
}, async (t) => {
  // The fixture's /home/wrapped draws the shell from its own page, through the pattern's wrapper, as an app's surface
  // page does.
  const page = await openSettled(t, "/home/wrapped");
  for (const width of [400, 410, 420]) {
    await page.setViewportSize({ ...COMPACT, width });
    await settle(page);
  }
  const resized = await renders(page);
  t.diagnostic(`resize within the compact size class: ${JSON.stringify(resized)}`);
  assert.deepEqual(partsDrawn(resized, ["layout", "page"]), {}, "a resize within a size class drew these again");

  await page.setViewportSize(MEDIUM);
  await settle(page);
  t.diagnostic(`to medium: ${JSON.stringify(await renders(page))}`);
  await page.getByTestId("jskit-shell-nav-toggle").filter({ visible: true }).click();
  await settle(page);
  const opened = await renders(page);
  t.diagnostic(`drawer open: ${JSON.stringify(opened)}`);

  await assert.doesNotReject(
    page.locator("[data-testid='jskit-shell-drawer'].v-navigation-drawer--active").waitFor({ timeout: 5_000 }),
    "the drawer did not open"
  );
  assert.ok((opened[PARTS.layout] ?? 0) > 0, "the layout did not draw the opened drawer");
  // Opening the drawer gives the app bar and the main area nothing new; what the drawer's state changes inside them
  // (the menu control's aria-expanded) they redraw themselves. Vuetify's own layout may redraw the main area once.
  assert.deepEqual({
    appBar: opened[`${PARTS.appBar} from its parent`] ?? 0,
    main: opened[`${PARTS.main} from its parent`] ?? 0,
    page: opened[PARTS.page] ?? 0
  }, { appBar: 0, main: 0, page: 0 }, "opening the drawer made the layout redraw these, or ran the page again");
});

test("a page's sections draw again only when the window crosses into another size class: never in a resize within one, once on crossing", {
  skip: SKIP,
  timeout: 90_000
}, async (t) => {
  const page = await openSettled(t, "/home/reports/overview");
  // A drag of the window's edge across the compact size class, 20px at a time.
  for (let width = 400; width <= 580; width += 20) {
    await page.setViewportSize({ ...COMPACT, width });
    await settle(page);
  }
  const within = await renders(page);
  t.diagnostic(`resize within the compact size class: ${JSON.stringify(within)}`);
  await page.setViewportSize(MEDIUM);
  await settle(page);
  const across = await renders(page);
  t.diagnostic(`compact to medium: ${JSON.stringify(across)}`);

  assert.deepEqual(sectionsDrawn(within), {
    "ShellOutlet:reports:section-nav": 0,
    "ShellOutlet:reports-views:section-nav": 0,
    ShellSectionTabLinkItem: 0,
    ShellTabLinkItem: 0
  }, "a resize within the compact size class drew the page's sections again");
  // Nor any other outlet (the navigation, the bar's items), nor the bar's actions, which the bar's outlets redrew.
  assert.deepEqual(
    Object.keys(within).filter((name) => name.startsWith("ShellOutlet:") || name === "ShellPageActionsTarget"),
    [],
    "a resize within the compact size class drew these again"
  );
  // Into the medium size class each row of sections draws once, for the placements of its new layout class; the tabs
  // they hold are the same, so they do not.
  assert.deepEqual(sectionsDrawn(across), {
    "ShellOutlet:reports:section-nav": 1,
    "ShellOutlet:reports-views:section-nav": 1,
    ShellSectionTabLinkItem: 0,
    ShellTabLinkItem: 0
  }, "crossing into the medium size class drew the page's sections other than once each");
});
