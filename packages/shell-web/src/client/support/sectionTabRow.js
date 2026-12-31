// A page's section tabs sit in one row that scrolls sideways when they don't fit. The selected tab keeps itself in
// view in that row, and the row fades each side that has tabs past it (ShellSectionTabs).

// How far from the row's edge a tab scrolled into view stops: the width of the fade drawn over an edge with tabs past it.
const SECTION_TAB_ROW_INSET = 24;

// The window that draws an element in the page.
function windowOf(element) {
  return element.ownerDocument.defaultView;
}

function scrollsSideways(element, view) {
  if (!(element.scrollWidth > element.clientWidth + 1)) {
    return false;
  }
  const overflowX = view.getComputedStyle(element).overflowX;
  return overflowX === "auto" || overflowX === "scroll";
}

// The tab's nearest ancestor that scrolls sideways: its row, never the page (which never scrolls sideways).
function findSectionTabRow(tab) {
  if (!tab) {
    return null;
  }
  const view = windowOf(tab);
  for (let element = tab.parentElement; element; element = element.parentElement) {
    if (scrollsSideways(element, view)) {
      return element;
    }
  }
  return null;
}

// Scrolls the tab's row, and only its row, the least distance that shows the whole tab clear of the edges' fades (a
// tab wider than that shows its start). `smooth` animates it, unless the person asks for reduced motion.
function scrollSectionTabIntoView(tab, { smooth = false } = {}) {
  const row = findSectionTabRow(tab);
  if (!row) {
    return;
  }
  const rowBox = row.getBoundingClientRect();
  const tabBox = tab.getBoundingClientRect();
  const pastStart = tabBox.left - (rowBox.left + SECTION_TAB_ROW_INSET);
  const pastEnd = tabBox.right - (rowBox.right - SECTION_TAB_ROW_INSET);
  // A tab wider than the room between the fades shows its start: its left edge, or its right in a right-to-left row.
  const wider = tabBox.right - tabBox.left > rowBox.right - rowBox.left - 2 * SECTION_TAB_ROW_INSET;
  const rightToLeft = windowOf(tab).getComputedStyle(row).direction === "rtl";
  const left = wider ? (rightToLeft ? pastEnd : pastStart) : pastStart < 0 ? pastStart : Math.max(pastEnd, 0);
  if (left === 0) {
    return;
  }
  const reducedMotion = windowOf(tab).matchMedia("(prefers-reduced-motion: reduce)").matches;
  row.scrollBy({ left, behavior: smooth && !reducedMotion ? "smooth" : "auto" });
}

// The sides of the row with tabs past them. A right-to-left row starts at its right edge, its scrollLeft running from
// 0 to minus the distance it scrolls.
function readSectionTabRowOverflow(row) {
  const none = { left: false, right: false };
  if (!row) {
    return none;
  }
  const distance = row.scrollWidth - row.clientWidth;
  if (!(distance > 1)) {
    return none;
  }
  const fromStart = Math.abs(row.scrollLeft);
  const pastStart = fromStart > 1;
  const pastEnd = fromStart < distance - 1;
  const rightToLeft = windowOf(row).getComputedStyle(row).direction === "rtl";
  return rightToLeft ? { left: pastEnd, right: pastStart } : { left: pastStart, right: pastEnd };
}

// Reads the row's overflow now, and again whenever it scrolls or it or one of its tabs changes size. A change of size
// (its font loading, its page settling after the tabs were drawn) also scrolls the selected tab back into view; a
// person scrolling the row moves nothing else. Returns the stop.
function watchSectionTabRowOverflow(row, onChange) {
  if (!row) {
    return () => {};
  }
  const read = () => onChange(readSectionTabRowOverflow(row));
  const laidOut = () => {
    scrollSectionTabIntoView(row.querySelector("[aria-current=\"page\"]"));
    read();
  };
  const view = windowOf(row);
  const ResizeObserverClass = view.ResizeObserver;
  const resizes = typeof ResizeObserverClass === "function" ? new ResizeObserverClass(laidOut) : null;
  const MutationObserverClass = view.MutationObserver;
  const observeTabs = () => {
    if (!resizes) {
      return;
    }
    resizes.disconnect();
    resizes.observe(row);
    for (const tab of Array.from(row.children || [])) {
      resizes.observe(tab);
    }
  };
  // Tabs come and go with the page's placements: each new one is watched too.
  const mutations = typeof MutationObserverClass === "function"
    ? new MutationObserverClass(() => {
      observeTabs();
      laidOut();
    })
    : null;
  row.addEventListener("scroll", read, { passive: true });
  observeTabs();
  mutations?.observe(row, { childList: true });
  read();
  return () => {
    row.removeEventListener("scroll", read);
    resizes?.disconnect();
    mutations?.disconnect();
  };
}

export {
  SECTION_TAB_ROW_INSET,
  findSectionTabRow,
  readSectionTabRowOverflow,
  scrollSectionTabIntoView,
  watchSectionTabRowOverflow
};
