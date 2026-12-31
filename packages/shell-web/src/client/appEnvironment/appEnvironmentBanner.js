import { pageAppEnvironment, pageStagingReachesRealPeople } from "@jskit-ai/kernel/shared/support/appEnvironment";
import { pageDocument } from "../browser.js";
import { useJskitText } from "../i18n.js";

const { t } = useJskitText();

const APP_ENVIRONMENT_BANNER_ID = "jskit-app-environment-banner";
// Every environment but production names itself on the page.
const BANNERED_ENVIRONMENTS = Object.freeze(["development", "test", "staging"]);
// Each bannered environment's label and description: `<prefix><environment>` and `<prefix><environment>Description`;
// a staging page that real people use reads `<prefix>stagingRealPeople` and its description instead.
const BANNER_TEXT_PREFIX = "jskit.shell.appEnvironment.";
const STAGING_REAL_PEOPLE_TEXT = "stagingRealPeople";
// The height of the band ShellLayout reserves above its app bar while the banner shows: the banner hangs inside it, so
// it covers neither the bar's items nor the page title at any width.
const APP_ENVIRONMENT_BAND_HEIGHT = 24;

// A small tab hanging from the top edge, above everything, that never takes a click or a tap; under ShellLayout it
// hangs in the band the layout reserves for it (APP_ENVIRONMENT_BAND_HEIGHT), so it covers nothing. Amber with
// near-black text reads the same in light and dark themes.
const APP_ENVIRONMENT_BANNER_STYLE = Object.freeze({
  position: "fixed",
  top: "env(safe-area-inset-top, 0px)",
  left: "50%",
  transform: "translateX(-50%)",
  zIndex: "2147483000",
  pointerEvents: "none",
  userSelect: "none",
  padding: "2px 12px 3px",
  borderRadius: "0 0 8px 8px",
  background: "#ffb300",
  color: "#1f1300",
  font: "600 12px/16px system-ui, -apple-system, \"Segoe UI\", Roboto, sans-serif",
  letterSpacing: "0.02em",
  whiteSpace: "nowrap",
  boxShadow: "0 1px 3px rgba(0, 0, 0, 0.3)"
});

function removeNothing() {}

/**
 * Shows the page's environment, "Development", "Test" or "Staging", from the page's APP_ENV meta tag, so everyone
 * using a copy that is not production knows what it sends; a staging page that real people use shows
 * "Staging · real people", saying its email and messages reach the people they are for. It needs no application
 * code: the shell adds it to the page's body, outside the application's own layout, and ShellLayout moves its app bar
 * and the page below it (`appEnvironmentBannerShown`). A production page, or a page
 * that names no environment, gets none. Returns the function that removes it.
 * @param {object} [options]
 * @param {Document | null} [options.documentObject]
 * @param {"development" | "test" | "staging" | "production" | ""} [options.environment] The page's environment; read
 *   from its meta tag when omitted.
 * @param {boolean} [options.reachesRealPeople] Whether real people use this staging page; read from its meta tag
 *   when omitted.
 * @returns {() => void}
 */
function installAppEnvironmentBanner({
  documentObject = pageDocument(),
  environment = pageAppEnvironment(documentObject),
  reachesRealPeople = pageStagingReachesRealPeople(documentObject)
} = {}) {
  if (!BANNERED_ENVIRONMENTS.includes(environment) || !documentObject?.body ||
    documentObject.getElementById(APP_ENVIRONMENT_BANNER_ID)) {
    return removeNothing;
  }
  const banner = documentObject.createElement("div");
  banner.id = APP_ENVIRONMENT_BANNER_ID;
  banner.setAttribute("data-testid", APP_ENVIRONMENT_BANNER_ID);
  // A note read by its visible text, with the full sentence as its description. A label would make it a labelled
  // element, which a browser test's field lookup such as `getByLabel("Email")` would also find.
  banner.setAttribute("role", "note");
  const text = environment === "staging" && reachesRealPeople === true ? STAGING_REAL_PEOPLE_TEXT : environment;
  banner.setAttribute("aria-description", t(`${BANNER_TEXT_PREFIX}${text}Description`));
  banner.textContent = t(`${BANNER_TEXT_PREFIX}${text}`);
  // Through the style object, not a style attribute, so a strict content policy without inline styles allows it.
  Object.assign(banner.style, APP_ENVIRONMENT_BANNER_STYLE);
  documentObject.body.append(banner);
  return () => banner.remove();
}

/**
 * Whether the page shows the environment banner, so a layout reserves the band it hangs in.
 * @param {Document | null} [documentObject]
 * @returns {boolean}
 */
function appEnvironmentBannerShown(documentObject = pageDocument()) {
  return Boolean(documentObject?.getElementById(APP_ENVIRONMENT_BANNER_ID));
}

/**
 * The shell's banner runtime: `install()` shows the banner as the shell boots, `dispose()` removes it as it shuts
 * down.
 * @param {Parameters<typeof installAppEnvironmentBanner>[0]} [options]
 */
function createAppEnvironmentBannerRuntime(options) {
  let remove = removeNothing;

  function install() {
    remove();
    remove = installAppEnvironmentBanner(options);
  }

  function dispose() {
    remove();
    remove = removeNothing;
  }

  return Object.freeze({
    install,
    dispose
  });
}

export {
  APP_ENVIRONMENT_BAND_HEIGHT,
  APP_ENVIRONMENT_BANNER_ID,
  appEnvironmentBannerShown,
  createAppEnvironmentBannerRuntime,
  installAppEnvironmentBanner
};
