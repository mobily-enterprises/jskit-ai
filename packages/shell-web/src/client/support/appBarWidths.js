import { SHELL_PAGE_TITLE_TRAILING_ID } from "./navigationPresentation.js";

// Material 3's icon button: the width of an item, or of the overflow button, that the bar has not drawn yet.
const ICON_BUTTON_WIDTH = 48;
// The least room an expanded or large top app bar leaves its page title before a page action folds, or the whole
// title when that is narrower: about fourteen characters of the title's type (title-large, 22px). The title truncates
// down to it.
const WIDE_BAR_TITLE_FLOOR = 200;

/**
 * The title's whole width: its text, or what its slot draws, to the next pixel when it fits, else the text it clips,
 * a pixel more, since scrollWidth is a whole number and a rounding must never make a clipped title fit.
 * @param {HTMLElement} title
 */
function wholeTitleWidth(title) {
  if (title.scrollWidth > title.clientWidth) {
    return title.scrollWidth + 1;
  }
  const range = document.createRange();
  range.selectNodeContents(title);
  return Math.ceil(range.getBoundingClientRect().width);
}

/**
 * The width the title's row needs beside the bar's items: the title's, whole when `wholeTitle`, else that up to
 * WIDE_BAR_TITLE_FLOOR, past which it truncates; then what the page shows right after it (ShellPageTitleTrailing),
 * whole: its place's padding and its content as wide as it draws with the room, or nothing when it shows none.
 * @param {HTMLElement} title
 * @param {boolean} wholeTitle
 */
function titleRowWidth(title, wholeTitle) {
  const whole = wholeTitleWidth(title);
  const place = document.getElementById(SHELL_PAGE_TITLE_TRAILING_ID);
  let trailing = 0;
  if (place && place.childElementCount > 0) {
    const style = window.getComputedStyle(place);
    trailing = Number.parseFloat(style.paddingInlineStart) + Number.parseFloat(style.paddingInlineEnd) +
      widthOfChildren(place);
  }
  return (wholeTitle ? whole : Math.min(whole, WIDE_BAR_TITLE_FLOOR)) + trailing;
}

/**
 * An element's width in its row: its box and its inline margins.
 * @param {Element} element
 */
function widthInRow(element) {
  const style = window.getComputedStyle(element);
  return element.getBoundingClientRect().width +
    Number.parseFloat(style.marginInlineStart) +
    Number.parseFloat(style.marginInlineEnd);
}

/**
 * The width of an element's children in its row, such as the page actions an actions' box draws.
 * @param {Element} element
 */
function widthOfChildren(element) {
  return [...element.children].reduce((total, child) => total + widthInRow(child), 0);
}

/**
 * The width inside an element's padding.
 * @param {HTMLElement} element
 */
function contentWidth(element) {
  const style = window.getComputedStyle(element);
  return element.clientWidth - Number.parseFloat(style.paddingInlineStart) - Number.parseFloat(style.paddingInlineEnd);
}

export { ICON_BUTTON_WIDTH, WIDE_BAR_TITLE_FLOOR, contentWidth, titleRowWidth, wholeTitleWidth, widthInRow, widthOfChildren };
