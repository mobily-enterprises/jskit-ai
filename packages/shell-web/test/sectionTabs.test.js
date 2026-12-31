import assert from "node:assert/strict";
import test from "node:test";
import { h, nextTick } from "vue";
import {
  SECTION_TAB_ROW_INSET,
  readSectionTabRowOverflow,
  scrollSectionTabIntoView,
  watchSectionTabRowOverflow
} from "../src/client/support/sectionTabRow.js";
import { importSfcs } from "./support/importSfc.js";
import { mountWithStubs } from "./support/mountComposable.js";

// A window that draws a row: each element's computed style is its `style`, and reduced motion is what the test says.
function view({ reducedMotion = false } = {}) {
  const observers = [];
  return {
    observers,
    getComputedStyle: (element) => ({ overflowX: "visible", direction: "ltr", ...element.style }),
    matchMedia: (query) => ({ matches: query === "(prefers-reduced-motion: reduce)" && reducedMotion }),
    ResizeObserver: class {
      constructor(callback) {
        this.callback = callback;
        this.observed = [];
        observers.push(this);
      }
      observe(element) {
        this.observed.push(element);
      }
      disconnect() {
        this.observed = [];
        this.disconnected = true;
      }
    }
  };
}

// A 300px row starting at x=0 whose tabs run 600px wide, scrolled by `scrollLeft`, and a tab at [left, right] in the
// window. Every scroll the row is asked for is recorded.
function row({ window = view(), scrollLeft = 0, scrollWidth = 600, clientWidth = 300, style = { overflowX: "auto" } } = {}) {
  const listeners = new Map();
  const document = { defaultView: window };
  const element = {
    ownerDocument: document,
    style,
    scrollLeft,
    scrollWidth,
    clientWidth,
    children: [],
    scrolls: [],
    parentElement: { ownerDocument: document, style: {}, scrollWidth: 2000, clientWidth: 300, parentElement: null },
    querySelector: () => null,
    getBoundingClientRect: () => ({ left: 0, right: clientWidth }),
    scrollBy(options) {
      this.scrolls.push(options);
    },
    addEventListener: (type, handler) => listeners.set(type, handler),
    removeEventListener: (type, handler) => listeners.get(type) === handler && listeners.delete(type)
  };
  return { element, listeners, window };
}

function tabIn(rowElement, left, right) {
  const tab = {
    ownerDocument: rowElement.ownerDocument,
    style: {},
    parentElement: rowElement,
    getBoundingClientRect: () => ({ left, right })
  };
  rowElement.children.push(tab);
  return tab;
}

test("a selected tab past the row's end scrolls the row until it sits clear of the end's fade", () => {
  const { element } = row();
  scrollSectionTabIntoView(tabIn(element, 320, 420));
  assert.deepEqual(element.scrolls, [{ left: 420 - (300 - SECTION_TAB_ROW_INSET), behavior: "auto" }]);
});

test("a selected tab before the row's start scrolls the row back, smoothly when the tab was just chosen", () => {
  const { element } = row({ scrollLeft: 200 });
  scrollSectionTabIntoView(tabIn(element, -80, 10), { smooth: true });
  assert.deepEqual(element.scrolls, [{ left: -80 - SECTION_TAB_ROW_INSET, behavior: "smooth" }]);
});

test("a chosen tab scrolls its row at once when the person asks for reduced motion", () => {
  const { element } = row({ window: view({ reducedMotion: true }) });
  scrollSectionTabIntoView(tabIn(element, 320, 420), { smooth: true });
  assert.equal(element.scrolls[0].behavior, "auto");
});

test("a selected tab already clear of both edges, or wider than the row, moves the row no further than its start", () => {
  const { element } = row();
  scrollSectionTabIntoView(tabIn(element, 40, 200));
  assert.deepEqual(element.scrolls, [], "a tab in view leaves the row where it is");
  scrollSectionTabIntoView(tabIn(element, 100, 900));
  assert.deepEqual(element.scrolls, [{ left: 100 - SECTION_TAB_ROW_INSET, behavior: "auto" }], "its start shows");
  // A right-to-left row starts at its right edge, so a tab wider than it shows its right edge.
  const rtl = row({ style: { overflowX: "auto", direction: "rtl" } });
  scrollSectionTabIntoView(tabIn(rtl.element, 100, 900));
  assert.deepEqual(rtl.element.scrolls, [{ left: 900 - (300 - SECTION_TAB_ROW_INSET), behavior: "auto" }],
    "a right-to-left tab's start shows");
});

test("a tab scrolls only the row that scrolls sideways, never the page, and nothing when its row fits", () => {
  const fits = row({ scrollWidth: 300 });
  scrollSectionTabIntoView(tabIn(fits.element, 320, 420));
  assert.deepEqual(fits.element.scrolls, [], "a row whose tabs fit is not a scrolling row");
  const clipped = row({ style: { overflowX: "hidden" } });
  scrollSectionTabIntoView(tabIn(clipped.element, 320, 420));
  assert.deepEqual(clipped.element.scrolls, [], "a row that clips is not scrolled either");
  scrollSectionTabIntoView(null);
});

test("a row's overflow is the sides with tabs past them, in either direction", () => {
  assert.deepEqual(readSectionTabRowOverflow(row().element), { left: false, right: true });
  assert.deepEqual(readSectionTabRowOverflow(row({ scrollLeft: 150 }).element), { left: true, right: true });
  assert.deepEqual(readSectionTabRowOverflow(row({ scrollLeft: 300 }).element), { left: true, right: false });
  assert.deepEqual(readSectionTabRowOverflow(row({ scrollWidth: 300 }).element), { left: false, right: false });
  const rtl = { overflowX: "auto", direction: "rtl" };
  assert.deepEqual(readSectionTabRowOverflow(row({ style: rtl }).element), { left: true, right: false },
    "a right-to-left row starts at its right edge");
  assert.deepEqual(readSectionTabRowOverflow(row({ style: rtl, scrollLeft: -300 }).element), { left: false, right: true });
  assert.deepEqual(readSectionTabRowOverflow(null), { left: false, right: false });
});

test("a row's overflow is read again when it scrolls or it or its tabs change size, until the watch stops", () => {
  const { element, listeners, window } = row();
  tabIn(element, 0, 100);
  const seen = [];
  const stop = watchSectionTabRowOverflow(element, (overflow) => seen.push(overflow));
  assert.deepEqual(seen, [{ left: false, right: true }], "read at once");
  element.scrollLeft = 300;
  listeners.get("scroll")();
  assert.deepEqual(seen.at(-1), { left: true, right: false });
  const [observer] = window.observers;
  assert.deepEqual(observer.observed, [element, element.children[0]], "the row and each tab");
  element.scrollWidth = 300;
  observer.callback();
  assert.deepEqual(seen.at(-1), { left: false, right: false });
  stop();
  assert.equal(listeners.has("scroll"), false);
  assert.equal(observer.disconnected, true);
});

// A row laid out again after its tabs were drawn (its font loading, its page settling) can push the selected tab out of
// view: the row scrolls back to it then, but leaves alone a person scrolling it.
test("a row whose tabs change size scrolls the selected tab back into view, but not when it is scrolled", () => {
  const { element, listeners, window } = row();
  tabIn(element, 0, 100);
  let selected = null;
  element.querySelector = (selector) => (selector === "[aria-current=\"page\"]" ? selected : null);
  const stop = watchSectionTabRowOverflow(element, () => {});
  const [observer] = window.observers;
  observer.callback();
  assert.deepEqual(element.scrolls, [], "a row with no selected tab stays where it is");
  selected = tabIn(element, 400, 500);
  listeners.get("scroll")();
  assert.deepEqual(element.scrolls, [], "a person scrolling the row moves nothing else");
  observer.callback();
  assert.deepEqual(element.scrolls, [{ left: 500 - (300 - SECTION_TAB_ROW_INSET), behavior: "auto" }]);
  stop();
});

// The tab with what it reads from the router and the shell's link stood in for, and the row's scroll recorded.
const linkStubUrl = `data:text/javascript,${encodeURIComponent(
  "import { computed, ref } from \"vue\";" +
  "export const linkActive = ref(false);" +
  "export function useLink() { return { isActive: linkActive, isExactActive: linkActive }; }"
)}`;
const navigationLinkStubUrl = `data:text/javascript,${encodeURIComponent(
  "import { computed } from \"vue\";" +
  "export const shellNavigationLinkProps = { label: { type: String, default: \"\" }, icon: { type: String, default: \"\" }," +
  " disabled: { type: Boolean, default: false }, exact: { type: Boolean, default: false } };" +
  "export function useShellNavigationLink(props) { return { resolvedLabel: computed(() => props.label)," +
  " resolvedTarget: computed(() => ({ sameOrigin: true, href: \"/home/reports/quarterly\" }))," +
  " resolvedIcon: computed(() => \"\") }; }"
)}`;
const textStubUrl = `data:text/javascript,${encodeURIComponent("export function useJskitText() { return { t: (key) => key }; }")}`;
const rowStubUrl = `data:text/javascript,${encodeURIComponent(
  "export const scrolls = []; export const watches = [];" +
  "export function scrollSectionTabIntoView(tab, options) { scrolls.push({ tab, options }); }" +
  "export function watchSectionTabRowOverflow(row, onChange) { const watch = { row, onChange, stopped: false };" +
  " watches.push(watch); return () => { watch.stopped = true; }; }"
)}`;
const componentUrl = (file) => new URL(`../src/client/components/${file}`, import.meta.url).href;
const [ShellSectionTabLinkItem, ShellSectionTabs] = await importSfcs(
  ["ShellSectionTabLinkItem.vue", "ShellSectionTabs.vue"].map(componentUrl),
  (specifier) => ({
    "vue-router": linkStubUrl,
    "../composables/useShellNavigationLink.js": navigationLinkStubUrl,
    "../i18n.js": textStubUrl,
    "../support/sectionTabRow.js": rowStubUrl
  })[specifier] || null
);
const { linkActive } = await import(linkStubUrl);
const { scrolls, watches } = await import(rowStubUrl);

test("the selected tab scrolls its row to it when it is drawn, and smoothly when it becomes the selected one", async () => {
  scrolls.length = 0;
  linkActive.value = true;
  const selected = mountWithStubs(() => h(ShellSectionTabLinkItem, { label: "Quarterly performance" }), { stubs: ["VBtn", "VIcon"] });
  await nextTick();
  const [button] = selected.ofType("VBtn");
  assert.deepEqual(scrolls, [{ tab: button, options: { smooth: false } }], "a page opened on a section shows its tab");
  selected.app.unmount();

  scrolls.length = 0;
  linkActive.value = false;
  const other = mountWithStubs(() => h(ShellSectionTabLinkItem, { label: "Activity" }), { stubs: ["VBtn", "VIcon"] });
  await nextTick();
  assert.deepEqual(scrolls, [], "a tab that is not selected leaves its row alone");
  linkActive.value = true;
  await nextTick();
  assert.deepEqual(scrolls, [{ tab: other.ofType("VBtn")[0], options: { smooth: true } }]);
  linkActive.value = false;
  await nextTick();
  assert.equal(scrolls.length, 1, "a tab losing the selection moves nothing");
  other.app.unmount();
});

test("the section tab row is a labelled navigation over a divider whose sides fade where tabs run past them", async () => {
  watches.length = 0;
  const drawn = mountWithStubs(() => h(ShellSectionTabs, { label: "Report sections", "data-testid": "tabs" }, () => h("tab")));
  await nextTick();
  const [nav] = drawn.ofType("nav");
  assert.equal(nav.props["aria-label"], "Report sections");
  assert.equal(nav.props["data-testid"], "tabs", "the page's attributes reach the navigation");
  const [rowNode] = drawn.all().filter((item) => item.parent === nav);
  assert.equal(watches.length, 1);
  assert.equal(watches[0].row, rowNode, "the row that scrolls is the one watched");
  assert.equal(drawn.ofType("tab")[0].parent, rowNode, "the tabs sit in the row");
  const classes = () => String(rowNode.props.class).split(" ").filter(Boolean);
  assert.deepEqual(classes(), ["shell-section-tabs__row"], "a row whose tabs fit fades neither side");
  watches[0].onChange({ left: true, right: false });
  await nextTick();
  assert.deepEqual(classes(), ["shell-section-tabs__row", "shell-section-tabs__row--fade-left"]);
  watches[0].onChange({ left: true, right: true });
  await nextTick();
  assert.deepEqual(classes(), ["shell-section-tabs__row", "shell-section-tabs__row--fade-left", "shell-section-tabs__row--fade-right"]);
  drawn.app.unmount();
  assert.equal(watches[0].stopped, true, "the watch ends with the row");
});
