import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  APP_ENVIRONMENT_BAND_HEIGHT,
  appEnvironmentBannerShown,
  createAppEnvironmentBannerRuntime,
  installAppEnvironmentBanner
} from "../src/client/appEnvironment/appEnvironmentBanner.js";

// The part of a document the banner uses: a body to append to, elements, and lookup by id. Its meta tags answer
// `environment`, and the real-people tag `realPeople` when given.
function fakeDocument(environment, realPeople) {
  const appended = [];
  const documentObject = {
    appended,
    body: {
      append(element) {
        appended.push(element);
        element.remove = () => appended.splice(appended.indexOf(element), 1);
      }
    },
    createElement(tag) {
      const attributes = {};
      return { tag, style: {}, attributes, setAttribute: (name, value) => { attributes[name] = value; } };
    },
    getElementById: (id) => appended.find((element) => element.id === id) || null,
    querySelector: (selector) => {
      const content = selector.includes("jskit-staging-reaches-real-people") ? realPeople : environment;
      return content === undefined ? null : { getAttribute: () => content };
    }
  };
  return documentObject;
}

test("a development, test or staging page gets one banner naming its environment, which takes no clicks", () => {
  for (const [environment, label, description] of [
    ["development", "Development", "Development: emails and messages are logged, not sent; payments use the sandbox."],
    ["test", "Test", "Test: emails and messages are logged, not sent; payments use the sandbox."],
    ["staging", "Staging", "Staging: email and text messages reach only the staging test addresses, other messages are " +
      "logged and payments use the sandbox."]
  ]) {
    const documentObject = fakeDocument(environment);
    const remove = installAppEnvironmentBanner({ documentObject });
    assert.equal(documentObject.appended.length, 1, environment);
    const [banner] = documentObject.appended;
    assert.equal(banner.textContent, label);
    assert.equal(banner.attributes.role, "note");
    assert.equal(banner.attributes["aria-description"], description);
    // No label, so a field lookup by label (Playwright's getByLabel reads aria-label and aria-labelledby) never finds it.
    assert.equal("aria-label" in banner.attributes, false);
    assert.equal("aria-labelledby" in banner.attributes, false);
    assert.equal(banner.attributes["data-testid"], "jskit-app-environment-banner");
    assert.equal(banner.style.pointerEvents, "none");
    assert.equal(banner.style.position, "fixed");
    installAppEnvironmentBanner({ documentObject });
    assert.equal(documentObject.appended.length, 1, "never two");
    remove();
    assert.equal(documentObject.appended.length, 0);
  }
});

test("a staging page real people use says so in its banner, and only a staging page can", () => {
  const documentObject = fakeDocument("staging", "true");
  installAppEnvironmentBanner({ documentObject });
  const [banner] = documentObject.appended;
  assert.equal(banner.textContent, "Staging · real people");
  assert.equal(banner.attributes["aria-description"], "Staging that real people use: email and text messages reach the " +
    "people they are for, other messages are logged and payments use the sandbox.");
  assert.equal(banner.style.pointerEvents, "none");
  for (const environment of ["development", "test"]) {
    const other = fakeDocument(environment, "true");
    installAppEnvironmentBanner({ documentObject: other });
    assert.equal(other.appended[0].textContent, environment === "test" ? "Test" : "Development", environment);
  }
  const production = fakeDocument("production", "true");
  installAppEnvironmentBanner({ documentObject: production });
  assert.equal(production.appended.length, 0, "production never gets one");
  const plain = fakeDocument("staging");
  installAppEnvironmentBanner({ documentObject: plain });
  assert.equal(plain.appended[0].textContent, "Staging", "without the tag, the test-copy wording");
});

test("a production page, a page that names no environment and no document get no banner", () => {
  for (const environment of ["production", "", "live", undefined]) {
    const documentObject = fakeDocument(environment);
    installAppEnvironmentBanner({ documentObject });
    assert.equal(documentObject.appended.length, 0, String(environment));
  }
  assert.doesNotThrow(() => installAppEnvironmentBanner({ documentObject: null })());
});

test("the shell's banner runtime shows the banner on install and removes it on dispose", () => {
  const documentObject = fakeDocument("development");
  const runtime = createAppEnvironmentBannerRuntime({ documentObject });
  runtime.install();
  runtime.install();
  assert.equal(documentObject.appended.length, 1);
  runtime.dispose();
  assert.equal(documentObject.appended.length, 0);
  runtime.dispose();
});

// ShellLayout reserves a band of this height above its app bar while the banner shows, so the banner, hanging from the
// top edge, covers neither the bar's items nor the page title at any width (the bar starts below the band).
test("the banner fits the band the shell's layout reserves for it, and the layout can tell when it shows", () => {
  const documentObject = fakeDocument("development");
  assert.equal(appEnvironmentBannerShown(documentObject), false, "before the shell installs it");
  const remove = installAppEnvironmentBanner({ documentObject });
  assert.equal(appEnvironmentBannerShown(documentObject), true);
  const { padding, font } = documentObject.appended[0].style;
  const [top, , bottom] = padding.split(" ").map((value) => Number.parseFloat(value));
  const height = top + Number.parseFloat(font.split("/")[1]) + bottom;
  assert.ok(height <= APP_ENVIRONMENT_BAND_HEIGHT, `${height}px in a ${APP_ENVIRONMENT_BAND_HEIGHT}px band`);
  remove();
  assert.equal(appEnvironmentBannerShown(documentObject), false, "once removed");
  const production = fakeDocument("production");
  installAppEnvironmentBanner({ documentObject: production });
  assert.equal(appEnvironmentBannerShown(production), false, "production shows none");
  assert.equal(appEnvironmentBannerShown(null), false, "no document");
});

test("a layout of the app's own imports what it needs to reserve the band from the shell's client entry", () => {
  const clientIndex = readFileSync(new URL("../src/client/index.js", import.meta.url), "utf8");
  assert.match(clientIndex,
    /export \{\s*APP_ENVIRONMENT_BAND_HEIGHT,\s*appEnvironmentBannerShown\s*\} from "\.\/appEnvironment\/appEnvironmentBanner\.js";/u);
});
