import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { materialSymbols } from "@jskit-ai/material-web/client/symbols";
import { expect, test } from "../../../tooling/testUtils/browserTest.mjs";

const options = { tag: "@users-web-browser-integration" };
test.use({ fixtureApp: { fixtureRoot: fileURLToPath(new URL("../fixtures/account-settings/", import.meta.url)) } });
const diagnostic = (text) => test.info().attach("diagnostic", { body: text, contentType: "application/json" });

function settings(overrides = {}) {
  return {
    profile: {
      displayName: "Ada",
      email: "ada@example.com",
      avatar: { uploadedUrl: "/a.png", gravatarUrl: "", effectiveUrl: "", hasUploadedAvatar: true, size: 64, version: "1" }
    },
    preferences: {
      theme: "dark",
      locale: "it-IT",
      timeZone: "UTC",
      dateFormat: "system",
      numberFormat: "system",
      currencyCode: "USD",
      avatarSize: 64
    },
    notifications: { productUpdates: true, accountActivity: false, securityAlerts: true },
    security: {
      authMethods: [
        { kind: "password", provider: "local", configured: true },
        { kind: "oauth", provider: "google", label: "Google", configured: true, canDisable: true },
        { kind: "oauth", provider: "github", label: "GitHub", configured: false, canEnable: true }
      ]
    },
    ...overrides
  };
}

function document(attributes, type = "user-settings") {
  return { contentType: "application/vnd.api+json", json: { data: { type, id: "7", attributes } } };
}

/**
 * One page of the test's browser on the file's fixture app, with the settings API behind it; `routes` answers
 * "METHOD /path", anything else is a test failure.
 */
async function openApp({ browser, vite }, { routes = {}, viewport = { width: 1280, height: 900 } } = {}) {
  const page = await browser.newPage({ baseURL: vite.baseURL, viewport, reducedMotion: "reduce" });
  page.setDefaultTimeout(15_000);
  page.setDefaultNavigationTimeout(60_000);
  const api = { requests: [], unexpected: [], errors: [], page };
  page.on("pageerror", (error) => api.errors.push(error.message));
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname, search } = new URL(request.url());
    const key = `${request.method()} ${pathname}`;
    if (key === "GET /api/session") {
      await route.fulfill({ json: { authenticated: true, csrfToken: "fixture-csrf" } });
      return;
    }
    api.requests.push({ key, search, body: request.postDataJSON() });
    const answer = routes[key] || (key === "GET /api/settings" ? document(settings()) : null);
    if (!answer) {
      api.unexpected.push(key);
      await route.fulfill({ status: 500, json: { error: `unexpected ${key}` } });
      return;
    }
    await route.fulfill(typeof answer === "function" ? await answer(request.postDataJSON()) : answer);
  });
  return api;
}

async function finish(api) {
  assert.deepEqual(api.unexpected, []);
  assert.deepEqual(api.errors, []);
  await api.page.close();
}

/**
 * What the page does during one idle second, in measures the machine's load cannot inflate: the component updates
 * (a re-render loop) and the main thread's CPU seconds (a busy loop keeps them near 1). A page at rest has neither.
 */
async function idleSecond(page) {
  const session = await page.context().newCDPSession(page);
  // Thread time, not wall time: on a loaded machine a task waits longer for the CPU but still uses only what it needs.
  await session.send("Performance.enable", { timeDomain: "threadTicks" });
  async function reading() {
    const { metrics } = await session.send("Performance.getMetrics");
    return {
      updates: await page.evaluate(() => window.accountFixture.updates),
      cpu: metrics.find((metric) => metric.name === "TaskDuration").value
    };
  }
  const start = await reading();
  // jskit-test: fixed-wait - the idle second whose component updates and CPU time the check measures
  await page.waitForTimeout(1000);
  const end = await reading();
  return { updates: end.updates - start.updates, busy: end.cpu - start.cpu };
}

// A section's Save: the app bar's primary action, as Material 3 puts a form's Save, named for what it saves.
function barSave(page, name) {
  return page.getByTestId("jskit-shell-page-actions").getByRole("button", { name, exact: true });
}

// The question leaving a form with unsaved edits asks.
function discardQuestion(page) {
  return page.getByRole("alertdialog", { name: "Discard unsaved changes?" });
}

// Picks an option of a select field, as a person does: open its menu, then choose.
async function choose(page, label, option) {
  await page.locator(".v-select").filter({ has: page.getByLabel(label, { exact: true }) }).locator(".v-field").click();
  const menu = page.getByRole("listbox");
  await menu.getByRole("option", { name: option, exact: true }).click();
  await expect(menu).toBeHidden();
}

function lastReport(page) {
  return page.evaluate(() => window.accountFixture.reports.at(-1)?.message);
}

test("the profile section loads, saves, shows a refused field and removes the avatar", options, async ({ browser, vite }) => {
  let saves = 0;
  const api = await openApp({ browser, vite }, {
    routes: {
      "PATCH /api/settings/profile": () => {
        saves += 1;
        return saves === 1
          ? document(settings({ profile: { ...settings().profile, displayName: "Ada Lovelace" } }))
          : {
              status: 422,
              json: { error: "Validation failed.", details: { fieldErrors: { displayName: "Name is taken." } } }
            };
      },
      "DELETE /api/settings/profile/avatar": document(settings({
        profile: { ...settings().profile, avatar: { ...settings().profile.avatar, hasUploadedAvatar: false } }
      }))
    }
  });
  const { page } = api;
  // A section open beside the list: the bar's close leads out of the settings, so there is no Done beside it.
  await page.goto("/account/profile?returnTo=/home");
  const name = page.getByLabel("Display name");
  await expect(name).toHaveValue("Ada");
  await expect(page.getByTestId("account-email")).toContainText("ada@example.com");
  await expect(page.getByRole("textbox", { name: "Email" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Done" })).toHaveCount(0);
  await expect(page.getByTestId("jskit-shell-back")).toHaveAttribute("data-action", "close");
  // The app bar's title is the page's one h1.
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Account settings");

  await name.fill("  Ada Lovelace ");
  await barSave(page, "Save profile").click();
  await expect.poll(() => lastReport(page)).toBe("Profile updated.");
  await expect(name).toHaveValue("Ada Lovelace");
  const saved = api.requests.find((request) => request.key === "PATCH /api/settings/profile");
  assert.deepEqual(saved.body.data.attributes, { displayName: "Ada Lovelace" });
  assert.equal(saved.body.data.type, "user-profiles");

  await name.fill("Taken");
  await barSave(page, "Save profile").click();
  await expect(page.getByText("Name is taken.")).toBeVisible();
  // A new error array on every render keeps Vuetify's form updating past Vue's limit, which shows here as a page error.
  assert.deepEqual(api.errors, []);

  await page.getByRole("button", { name: "Remove avatar" }).click();
  await expect(page.getByRole("button", { name: "Remove avatar" })).toHaveCount(0);
  await expect.poll(() => lastReport(page)).toBe("Avatar removed.");

  // The close with the refused name still unsaved asks first; discarding it leaves the settings. Opened from a pasted
  // link, with no page before it, it leaves for the link's returnTo.
  await page.getByTestId("jskit-shell-back").click();
  await discardQuestion(page).getByRole("button", { name: "Discard" }).click();
  await expect(page.getByTestId("home")).toBeVisible();

  // On a wide window the list's own page shows the first section beside the list, as that section's page does, and
  // its bar is the same: the close, and no Done.
  await page.goto("/account?returnTo=/home");
  await expect(page.getByLabel("Display name")).toHaveValue("Ada");
  await expect(page.getByTestId("jskit-shell-back")).toHaveAttribute("data-action", "close");
  await expect(page.getByRole("link", { name: "Done" })).toHaveCount(0);
  await finish(api);
});

// The settings are read again while the person edits them: an `account.settings.changed` event, or here the window
// regaining focus (TanStack's refetchOnWindowFocus). Another session changed the settings meanwhile.
test("settings read again keep an unsaved display name, take the rest, and say when the server changed it", options, async ({ browser, vite }) => {
  let current = settings();
  const api = await openApp({ browser, vite }, {
    routes: {
      "GET /api/settings": () => document(current),
      "PATCH /api/settings/profile": (body) => {
        current = settings({ profile: { ...current.profile, displayName: body.data.attributes.displayName } });
        return document(current);
      }
    }
  });
  const { page } = api;
  await page.goto("/account/profile");
  const name = page.getByLabel("Display name");
  // The email is a value to read, which the sign-in account manages: the read shows the server's.
  const email = page.getByTestId("account-email");
  await expect(name).toHaveValue("Ada");

  await name.fill("Ada Lovelace");
  current = settings({ profile: { ...current.profile, displayName: "Countess Ada", email: "countess@example.com" } });
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));

  await expect(email).toContainText("countess@example.com");
  await expect(name).toHaveValue("Ada Lovelace");
  const notice = page.locator(".account-settings-section").getByRole("status");
  await expect(notice).toContainText("Display name changed to “Countess Ada” while you were editing.");
  await notice.getByRole("button", { name: "Keep your Display name" }).click();
  await expect(notice.getByRole("button")).toHaveCount(0);
  await expect(name).toHaveValue("Ada Lovelace");

  await barSave(page, "Save profile").click();
  await expect.poll(() => lastReport(page)).toBe("Profile updated.");
  const saved = api.requests.find((request) => request.key === "PATCH /api/settings/profile");
  assert.deepEqual(saved.body.data.attributes, { displayName: "Ada Lovelace" });
  await expect(name).toHaveValue("Ada Lovelace");
  await finish(api);
});

// The settings are read again on every window focus while the person works in them: the read's progress bar lies over
// the page, so nothing under it moves while the read runs or when it ends.
test("a read of the settings again moves nothing on the page", options, async ({ browser, vite }) => {
  let reads = 0;
  let release = () => {};
  const api = await openApp({ browser, vite }, {
    routes: {
      "GET /api/settings": () => {
        reads += 1;
        return reads === 1
          ? document(settings())
          : new Promise((resolve) => {
              release = () => resolve(document(settings()));
            });
      }
    }
  });
  const { page } = api;
  await page.goto("/account/profile");
  const name = page.getByLabel("Display name");
  await expect(name).toHaveValue("Ada");
  const before = await name.boundingBox();
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  // The panel's own bar is the body's direct child; a text field's hidden loader bar lies deeper in the page.
  const bar = page.locator(".settings-panel__body > .v-progress-linear");
  await expect(bar).toBeVisible();
  assert.equal((await name.boundingBox()).y, before.y);
  release();
  await expect(bar).toBeHidden();
  assert.equal((await name.boundingBox()).y, before.y);
  await finish(api);
});

// Done shows where Up can't go back: a returnTo on another of the app's origins, which a wide window's close cannot
// reach, gets a Done that links to that origin's page itself.
test("a returnTo on another of the app's origins shows Done linking to it", options, async ({ browser, vite }) => {
  const api = await openApp({ browser, vite });
  const { page } = api;
  await page.goto(`/account/profile?returnTo=${encodeURIComponent("https://admin.example.test/home")}`);
  await expect(page.getByLabel("Display name")).toHaveValue("Ada");
  await expect(page.getByRole("link", { name: "Done" })).toHaveAttribute("href", "https://admin.example.test/home");
  await finish(api);
});

// Material 3's list-detail layout: a phone shows the section list or one section, and the bar's leading button (a
// form section's close, X) returns from the section to the list and Up from the list to home; a wide window shows the
// list beside the open section, with no way back to the list in the bar.
// Material 3's top app bar leads with the way out at every width. Beside the list the sections are one screen whose
// rows switch in place, as tabs do, so the screen's close leaves the settings for the page they were opened from in one
// step, whichever section is open, and so does the browser's Back.
test("on a wide window the bar leads out of the settings in one step, whichever sections were opened", options, async ({ browser, vite }) => {
  const api = await openApp({ browser, vite });
  const { page } = api;
  const close = page.getByTestId("jskit-shell-back");
  const open = async () => {
    await page.goto("/home");
    await page.getByRole("link", { name: "Open account settings" }).click();
    await page.waitForURL((url) => url.pathname === "/account");
    await page.getByRole("link", { name: "Preferences" }).click();
    await page.waitForURL("**/account/preferences");
    await page.getByRole("link", { name: "Notifications" }).click();
    await page.waitForURL("**/account/notifications");
  };
  await open();
  // The settings' own close, not the open form's Cancel: it closes the whole screen.
  await expect(close).toHaveAttribute("data-action", "close");
  await expect(close).toHaveAccessibleName("Close");
  await expect(page.getByRole("link", { name: "Done" })).toHaveCount(0);
  await close.click();
  await expect(page.getByTestId("home")).toBeVisible();

  await open();
  await page.goBack();
  await expect(page.getByTestId("home")).toBeVisible();

  // Sign-in methods has no form: the same close leaves the same way.
  await page.getByRole("link", { name: "Open account settings" }).click();
  await page.getByRole("link", { name: "Sign-in methods" }).click();
  await page.waitForURL("**/account/sign-in-methods");
  await expect(close).toHaveAccessibleName("Close");
  await close.click();
  await expect(page.getByTestId("home")).toBeVisible();

  // A pasted link, with no page before it, closes in one step too: to its returnTo, else to the app's start.
  await page.goto("/account/preferences?returnTo=/home");
  await close.click();
  await expect(page.getByTestId("home")).toBeVisible();
  await finish(api);
});

// An app's own look reaches the settings through its Vuetify defaults, as it does Vuetify's components: each named
// part takes its props from `defaults.<Name>`, with Material 3's look when the app sets none (the tests above).
test("an app's Vuetify defaults set the look of the settings' named parts", options, async ({ browser, vite }) => {
  const api = await openApp({ browser, vite });
  const { page } = api;
  await page.goto("/account/preferences?appDefaults=compact");
  const account = page.getByTestId("account-settings-account");
  await expect(page.getByLabel("Theme")).toBeVisible();
  const look = await page.evaluate(() => {
    const box = (element) => element.getBoundingClientRect();
    const active = document.querySelector(".settings-section-list__item.v-list-item--active");
    return {
      avatar: Math.round(box(document.querySelector(".settings-account .v-avatar")).height),
      name: document.querySelector(".settings-account__name").className,
      email: document.querySelector(".settings-account__email").className,
      list: document.querySelector(".settings-section-list").className.includes("v-list--density-compact"),
      rowHeight: Math.round(box(active).height),
      rowRadius: window.getComputedStyle(active).borderTopLeftRadius,
      rowTiles: document.querySelectorAll(".settings-section-list__item .v-avatar").length,
      heading: document.querySelector(".settings-section-heading__title").className,
      headingTiles: document.querySelectorAll(".settings-section-heading .v-avatar").length
    };
  });
  assert.deepEqual(look, {
    avatar: 32,
    name: "settings-account__name text-body-large",
    email: "settings-account__email text-body-small on-surface-variant",
    list: true,
    rowHeight: 80,
    rowRadius: "0px",
    rowTiles: 4,
    heading: "settings-section-heading__title text-body-large",
    headingTiles: 1
  });
  await expect(account).toContainText("Ada");

  await page.goto("/profile-element?appDefaults=compact");
  await expect(page.getByTestId("profile-client-element")).toHaveClass(/profile-client-element--surface-plain/u);
  await finish(api);
});

test("a phone shows the section list and one section at a time, and the bar returns to the list", options, async ({ browser, vite }) => {
  const api = await openApp({ browser, vite }, { viewport: { width: 390, height: 844 } });
  const { page } = api;
  const up = page.getByTestId("jskit-shell-back");
  const sectionLinks = page.getByRole("link", { name: /^(Profile|Preferences|Notifications|Sign-in methods)$/u });
  await page.goto("/account");
  await expect(sectionLinks).toHaveCount(4);
  await expect(page.getByLabel("Display name")).toHaveCount(0);
  await expect(page.locator(".settings-section-list__item.v-list-item--active")).toHaveCount(0);

  await page.getByRole("link", { name: "Preferences" }).click();
  await page.waitForURL("**/account/preferences");
  await expect(barSave(page, "Save preferences")).toBeVisible();
  await expect(sectionLinks.first()).toBeHidden();
  await expect(page.getByRole("link", { name: "Done" })).toHaveCount(0);

  await up.click();
  await page.waitForURL((url) => url.pathname === "/account");
  await expect(sectionLinks.first()).toBeVisible();
  await expect(barSave(page, "Save preferences")).toHaveCount(0);

  // A section opened from a pasted link has the list as its parent too.
  await page.goto("/account/notifications");
  await expect(barSave(page, "Save notifications")).toBeVisible();
  await up.click();
  await page.waitForURL((url) => url.pathname === "/account");
  await up.click();
  await expect(page.getByTestId("home")).toBeVisible();
  await finish(api);

  const wide = await openApp({ browser, vite });
  await wide.page.goto("/account");
  await expect(wide.page.getByRole("link", { name: "Preferences" })).toBeVisible();
  await expect(wide.page.getByLabel("Display name")).toBeVisible();
  // The open row is Profile's: its name is its title, and the line under it its description.
  await expect(wide.page.locator(".settings-section-list__item.v-list-item--active")).toHaveAccessibleName("Profile");
  await wide.page.getByRole("link", { name: "Preferences" }).click();
  await wide.page.waitForURL("**/account/preferences");
  await expect(wide.page.getByRole("link", { name: "Profile" })).toBeVisible();
  await expect(barSave(wide.page, "Save preferences")).toBeVisible();
  // The bar leads out of the settings, not back to the list beside it (the wide-window test follows where it goes).
  await expect(wide.page.getByTestId("jskit-shell-back")).toHaveAttribute("data-action", "close");
  await finish(wide);
});

// A section's form is an edit form: the app bar's Up arrow is its close (X), Cancel, as the guide's forms have; Save
// says what it saves and stays off until something changes; and leaving unsaved edits (the close, the browser's Back,
// another section, closing the tab) asks first. A section that is no form keeps the Up arrow.
test("a section's form closes with the bar's X, saves only a change, and asks before unsaved edits are left", options, async ({ browser, vite }) => {
  const api = await openApp({ browser, vite }, { viewport: { width: 390, height: 844 } });
  const { page } = api;
  const close = page.getByTestId("jskit-shell-back");
  const question = discardQuestion(page);
  await page.goto("/account");
  await page.getByRole("link", { name: "Profile" }).click();
  await page.waitForURL("**/account/profile");
  const name = page.getByLabel("Display name");
  const save = barSave(page, "Save profile");
  await expect(name).toHaveValue("Ada");
  await expect(close).toHaveAttribute("data-action", "close");
  await expect(close).toHaveAccessibleName("Cancel");
  await expect(save).toBeDisabled();
  await name.fill("Ada L");
  await expect(save).toBeEnabled();
  await name.fill("Ada");
  await expect(save).toBeDisabled();

  // The close with an edit asks; keeping on editing stays, with the edit.
  await name.fill("Ada L");
  await close.click();
  await expect(question).toBeVisible();
  await expect(question).toContainText("Your changes to Profile will be lost.");
  // The supporting text sits 16dp under the headline, as in a Material 3 dialog. Measured by layout offsets within the
  // card, which the dialog's opening scale does not change, as it does the boxes on screen.
  const textGap = await question.evaluate((dialog) => {
    const title = dialog.querySelector(".v-card-title");
    const text = dialog.querySelector(".v-card-text p");
    const titleBottom = title.offsetTop + title.offsetHeight - Number.parseFloat(window.getComputedStyle(title).paddingBottom);
    let textTop = 0;
    for (let node = text; node && node !== title.offsetParent; node = node.offsetParent) {
      textTop += node.offsetTop;
    }
    return textTop - titleBottom;
  });
  assert.equal(textGap, 16, `the question's text is ${textGap}px under its headline`);
  await question.getByRole("button", { name: "Keep editing" }).click();
  await expect(question).toHaveCount(0);
  await expect(page).toHaveURL(/\/account\/profile$/u);
  await expect(name).toHaveValue("Ada L");

  // The browser's Back asks too; discarding leaves for the list, and the form has the saved name again.
  await page.goBack();
  await expect(question).toBeVisible();
  await question.getByRole("button", { name: "Discard" }).click();
  await page.waitForURL((url) => url.pathname === "/account");
  await expect(page.locator(".settings-account__name")).toHaveText("Ada");
  await page.getByRole("link", { name: "Profile" }).click();
  await expect(name).toHaveValue("Ada");

  // With nothing changed the close leaves at once.
  await close.click();
  await page.waitForURL((url) => url.pathname === "/account");
  await expect(question).toHaveCount(0);

  // Sign-in methods is no form: its way back is the Up arrow.
  await page.getByRole("link", { name: "Sign-in methods" }).click();
  await page.waitForURL("**/account/sign-in-methods");
  await expect(close).toHaveAttribute("data-action", "up");
  await finish(api);

  // Beside the list, the account's header shows the saved name while the form holds an unsaved one.
  const wide = await openApp({ browser, vite });
  await wide.page.goto("/account/profile");
  const account = wide.page.getByTestId("account-settings-account");
  await wide.page.getByLabel("Display name").fill("Grace Hopper");
  await expect(account.locator(".settings-account__name")).toHaveText("Ada");
  await expect(account.locator(".v-avatar")).toHaveText("A");
  await wide.page.getByLabel("Display name").fill("Ada");

  // Choosing another section asks too, and so does closing the tab.
  await wide.page.goto("/account/notifications");
  const saveNotifications = barSave(wide.page, "Save notifications");
  const accountActivity = wide.page.getByLabel("Account activity alerts");
  await expect(saveNotifications).toBeDisabled();
  await accountActivity.click();
  await expect(saveNotifications).toBeEnabled();
  await wide.page.getByRole("link", { name: "Preferences" }).click();
  const wideQuestion = discardQuestion(wide.page);
  await expect(wideQuestion).toBeVisible();
  await wideQuestion.getByRole("button", { name: "Keep editing" }).click();
  await expect(wide.page).toHaveURL(/\/account\/notifications$/u);
  await expect(accountActivity).toBeChecked();

  // Closing or reloading the tab: the page has the browser ask (it cancels beforeunload) while a form has unsaved
  // edits, and lets it go once none has. The browser's own question can't show here: headless Chromium 149 closes a
  // page without it, even a bare page whose handler asks as Playwright's own test page does (probed 1 Dec).
  const unloadAsks = () => wide.page.evaluate(() => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
  assert.equal(await unloadAsks(), true);
  await accountActivity.click();
  await expect(saveNotifications).toBeDisabled();
  assert.equal(await unloadAsks(), false);
  await finish(wide);
});

test("saved preferences follow into the theme, the stored preference and the account locale", options, async ({ browser, vite }) => {
  const api = await openApp({ browser, vite }, {
    routes: {
      "PATCH /api/settings/preferences": document(settings({
        preferences: { ...settings().preferences, theme: "light", locale: "en-GB" }
      }))
    }
  });
  const { page } = api;
  await page.goto("/account");
  await expect(page.locator(".v-application.v-theme--dark")).toHaveCount(1);
  await expect(page.getByTestId("account-locale")).toHaveText("it-IT");
  assert.equal(await page.evaluate(() => localStorage.getItem("jskit.themePreference")), "dark");

  await page.getByRole("link", { name: "Preferences" }).click();
  await page.waitForURL("**/account/preferences");
  await choose(page, "Theme", "Light");
  await barSave(page, "Save preferences").click();
  await expect.poll(() => lastReport(page)).toBe("Preferences updated.");
  const saved = api.requests.find((request) => request.key === "PATCH /api/settings/preferences");
  assert.equal(saved.body.data.type, "user-preferences");
  assert.equal(saved.body.data.attributes.avatarSize, 64);
  await expect(page.locator(".v-application.v-theme--light")).toHaveCount(1);
  await expect(page.getByTestId("account-locale")).toHaveText("en-GB");
  assert.equal(await page.evaluate(() => localStorage.getItem("jskit.themePreference")), "light");
  await finish(api);
});

test("a refused preference shows its message", options, async ({ browser, vite }) => {
  const api = await openApp({ browser, vite }, {
    routes: {
      "PATCH /api/settings/preferences": {
        status: 422,
        json: { error: "Validation failed.", details: { fieldErrors: { theme: "Theme is not allowed." } } }
      }
    }
  });
  const { page } = api;
  await page.goto("/account/preferences");
  await choose(page, "Theme", "Light");
  await barSave(page, "Save preferences").click();
  await expect(page.getByText("Theme is not allowed.")).toBeVisible();
  // The old error array looped here for seconds before Vue gave up, so the page must also stay idle.
  const idle = await idleSecond(page);
  assert.equal(idle.updates, 0, `the page updated components ${idle.updates} times in an idle second`);
  assert.ok(idle.busy < 0.5, `the page worked for ${idle.busy} CPU s of an idle second`);
  await finish(api);
});

test("notifications save, and sign-in methods link through the provider and unlink in place", options, async ({ browser, vite }) => {
  const api = await openApp({ browser, vite }, {
    routes: {
      "PATCH /api/settings/notifications": document(settings()),
      "DELETE /api/settings/security/oauth/google": document({
        securityStatus: { authMethods: [{ kind: "oauth", provider: "google", label: "Google", configured: false, canEnable: true }] }
      }, "user-security-settings"),
      "GET /api/settings/security/oauth/google/start": { contentType: "text/html", body: "<p>Provider</p>" }
    }
  });
  const { page } = api;
  await page.goto("/account/notifications");
  await page.getByLabel("Account activity alerts").click();
  await barSave(page, "Save notifications").click();
  await expect.poll(() => lastReport(page)).toBe("Notification settings updated.");
  const saved = api.requests.find((request) => request.key === "PATCH /api/settings/notifications");
  assert.deepEqual(saved.body.data.attributes, { productUpdates: true, accountActivity: true, securityAlerts: true });

  await page.getByRole("link", { name: "Sign-in methods" }).click();
  await page.getByRole("button", { name: "Unlink" }).click();
  await expect.poll(() => lastReport(page)).toBe("Sign-in method removed.");
  await expect(page.getByRole("button", { name: "Unlink" })).toHaveCount(0);
  await page.getByRole("button", { name: "Link" }).click();
  await page.getByText("Provider").waitFor();
  assert.equal(api.requests.at(-1).search, "?returnTo=%2Faccount%2Fsign-in-methods");
  await finish(api);
});

// Material 3 type and layout: the section list's labels and the buttons are label-large (14px/500), a switch sits
// after its label at the row's end, and each field has the form's full width, so a long email shows whole.
// Each section in the list is its title after its icon, the placement's icon or users-web's for its own sections, on
// every window: the list beside the open section on wide windows and the list alone on a phone. The open section's row
// carries Material 3's active indicator, a secondary-container pill as tall as the row with its icon and label in
// on-secondary-container, and no other row has one; its label is bold too, so the pill's colour is not its only mark.
// Every other row's icon is on-surface-variant (the next test measures how far the open one stands out of its pill).
test("the section list leads each section with its icon, at every width", options, async ({ browser, vite }) => {
  const symbolPath = (alias) => materialSymbols[alias].slice("svg:".length);
  for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 900 }]) {
    const at = `${viewport.width}px`;
    const api = await openApp({ browser, vite }, { viewport });
    const { page } = api;
    await page.goto("/account");
    await expect(page.getByRole("link", { name: "Preferences" }), at).toBeVisible();
    await page.evaluate(() => window.accountFixture.placeSection());
    await expect(page.getByRole("link", { name: "Extra" }), at).toBeVisible();
    const tiles = await page.locator(".settings-section-list__item").evaluateAll((items) => items.map((item) => {
      const icon = item.querySelector(".v-list-item__prepend .v-icon");
      // A role as the item's theme draws it (these settings choose the dark theme), read from a new element each time:
      // recolouring one element would read its colour transition's start.
      const role = (name) => {
        const probe = item.appendChild(document.createElement("span"));
        probe.style.color = `rgb(var(--v-theme-${name}))`;
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      };
      const active = item.classList.contains("v-list-item--active");
      // The row's own container: Material 3's active indicator is a secondary-container pill, its corners half the
      // row's height, behind a label in on-secondary-container; a row at rest has no container.
      const row = getComputedStyle(item);
      const title = item.querySelector(".v-list-item-title");
      let indicator = row.backgroundColor === "rgba(0, 0, 0, 0)" ? "none" : row.backgroundColor;
      if (row.backgroundColor === role("secondary-container")) {
        const pill = Number.parseFloat(row.borderTopLeftRadius) >= item.getBoundingClientRect().height / 2;
        const label = getComputedStyle(title).color === role("on-secondary-container");
        indicator = `secondary-container${pill ? " pill" : ""}${label ? ", on-secondary-container label" : ""}`;
      }
      return {
        title: title.textContent.trim(),
        summary: item.querySelector(".v-list-item-subtitle")?.textContent.trim() || "",
        chevron: item.querySelectorAll(".v-list-item__append .v-icon").length,
        icon: icon?.querySelector("path")?.getAttribute("d") || "",
        // No tile: the icon alone, in the role of the two it may take.
        tiles: item.querySelectorAll(".v-avatar").length,
        iconColor: ["on-secondary-container", "on-surface-variant"]
          .find((name) => icon && getComputedStyle(icon).color === role(name)) || "",
        weight: getComputedStyle(title).fontWeight,
        indicator,
        active
      };
    }));
    assert.deepEqual(tiles, [
      ["Profile", "person", "Name, avatar and email"],
      ["Extra", "settings", ""],
      ["Preferences", "tune", "Theme, language and formats"],
      ["Notifications", "notifications", "Updates and alerts we send you"],
      ["Sign-in methods", "key", "Password and linked accounts"]
    ].map(([title, alias, summary]) => {
      // A wide window opens the first section beside the list; a phone shows the list alone, each row opening a page.
      const active = viewport.width >= 840 && title === "Profile";
      const chevron = viewport.width >= 840 ? 0 : 1;
      return {
        title,
        summary,
        chevron,
        icon: symbolPath(alias),
        tiles: 0,
        iconColor: active ? "on-secondary-container" : "on-surface-variant",
        weight: active ? "700" : "400",
        indicator: active ? "secondary-container pill, on-secondary-container label" : "none",
        active
      };
    }), at);
    // Material 3's list item: the title in body-large, the summary under it in body-medium; a row 56dp tall, 64dp with
    // its summary.
    const rows = await page.locator(".settings-section-list__item").evaluateAll((items) => items.map((item) => {
      const subtitle = item.querySelector(".v-list-item-subtitle");
      return {
        title: getComputedStyle(item.querySelector(".v-list-item-title")).fontSize,
        summary: subtitle ? getComputedStyle(subtitle).fontSize : "",
        height: Math.round(item.getBoundingClientRect().height)
      };
    }));
    assert.deepEqual(rows, tiles.map((tile) => ({ title: "16px", summary: tile.summary ? "14px" : "", height: tile.summary ? 64 : 56 })), at);
    // The icon and the summary are the item's decoration and description: each link's name is its title alone.
    const signInMethods = page.getByRole("link", { name: "Sign-in methods", exact: true });
    await expect(signInMethods, at).toBeVisible();
    await expect(signInMethods, at).toHaveAccessibleDescription("Password and linked accounts");
    await finish(api);
  }
});

// The open section's icon is on-secondary-container on its row's secondary-container pill: at least 3:1 against it, as
// a graphic object needs, for material-web's default seed and another, in light and dark.
test("the open section's icon stands out of its row's active indicator for any seed, in light and dark", options, async ({ browser, vite }) => {
  for (const seed of ["", "#006A6A"]) {
    for (const theme of ["light", "dark"]) {
      const at = `${seed || "default seed"}, ${theme}`;
      const api = await openApp({ browser, vite }, {
        routes: { "GET /api/settings": document(settings({ preferences: { ...settings().preferences, theme } })) }
      });
      const { page } = api;
      await page.goto(seed ? `/account?seed=${encodeURIComponent(seed)}` : "/account");
      // The account's saved theme preference decides the scheme.
      await expect(page.locator(`.v-application.v-theme--${theme}`), at).toHaveCount(1);
      const open = page.locator(".settings-section-list__item.v-list-item--active");
      await expect(open, at).toHaveAccessibleName("Profile");
      const measure = () => open.evaluate((item) => {
        const role = (name) => {
          const probe = item.appendChild(document.createElement("span"));
          probe.style.color = `rgb(var(--v-theme-${name}))`;
          const color = getComputedStyle(probe).color;
          probe.remove();
          return color;
        };
        // WCAG's relative luminance and contrast ratio of two opaque colours.
        const luminance = (color) => {
          const [red, green, blue] = color.match(/[\d.]+/gu).slice(0, 3).map((channel) => {
            const value = Number(channel) / 255;
            return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
        };
        const contrast = (one, two) => {
          const [light, dark] = [luminance(one), luminance(two)].sort((a, b) => b - a);
          return (light + 0.05) / (dark + 0.05);
        };
        const pill = getComputedStyle(item).backgroundColor;
        const icon = getComputedStyle(item.querySelector(".v-list-item__prepend .v-icon")).color;
        const iconOnPill = contrast(icon, pill);
        return {
          pill: pill === role("secondary-container"),
          icon: icon === role("on-secondary-container"),
          // WCAG's 3:1 for a meaningful graphic.
          iconStandsOut: iconOnPill >= 3,
          // The ratio itself, which a failure shows.
          ratios: `icon ${iconOnPill.toFixed(2)}:1 on its pill`
        };
      });
      // Read until the scheme has settled (a colour moves with the theme), then judge.
      await expect.poll(measure, { message: at }).toMatchObject({
        pill: true,
        icon: true,
        iconStandsOut: true
      });
      await diagnostic(`${at}: ${(await measure()).ratios}`);
      await finish(api);
    }
  }
});

// The page says whose account it is: the list is headed by the account's avatar, in a container colour, its name and
// its email, with no line of copy above it. The profile section's avatar takes the same colour, its fields their
// leading icons, and the email, which the sign-in account manages, is a detail row to read; no developer caption shows.
test("the section list is headed by the account, and the profile section's avatar and fields carry their colour and icons", options, async ({ browser, vite }) => {
  const symbolPath = (alias) => materialSymbols[alias].slice("svg:".length);
  for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 900 }]) {
    const at = `${viewport.width}px`;
    const api = await openApp({ browser, vite }, { viewport });
    const { page } = api;
    await page.goto("/account");
    const account = page.getByTestId("account-settings-account");
    await expect(account, at).toContainText("Ada");
    await expect(account, at).toContainText("ada@example.com");
    // On a phone the avatar sits on the 16dp margin; wider, `lined` (its centre over the rows' icons) holds its place.
    const narrow = viewport.width < 600;
    const header = await account.evaluate((element, narrow) => {
      const role = (name) => {
        const probe = element.appendChild(document.createElement("span"));
        probe.style.color = `rgb(var(--v-theme-${name}))`;
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      };
      const list = document.querySelector(".settings-section-list").getBoundingClientRect();
      const icon = document.querySelector(".settings-section-list__item .v-list-item__prepend .v-icon").getBoundingClientRect();
      const rowTitle = document.querySelector(".settings-section-list__item .v-list-item-title").getBoundingClientRect();
      const avatar = element.querySelector(".v-avatar").getBoundingClientRect();
      return {
        avatar: getComputedStyle(element.querySelector(".v-avatar")).backgroundColor === role("primary-container"),
        initials: element.querySelector(".v-avatar").textContent.trim(),
        above: element.getBoundingClientRect().bottom <= list.top + 1,
        nameSize: getComputedStyle(element.querySelector(".settings-account__name")).fontSize,
        // The rows' icons sit under the avatar's centre, and the name and email start where the rows' titles do.
        avatarSize: Math.round(avatar.width),
        lined: Math.round(avatar.left + avatar.width / 2) === Math.round(icon.left + icon.width / 2),
        textLined: Math.round(element.querySelector(".settings-account__name").getBoundingClientRect().left) === Math.round(rowTitle.left),
        ...(narrow ? { avatarLeft: Math.round(avatar.left) } : {})
      };
    }, narrow);
    assert.deepEqual(header, {
      avatar: true,
      initials: "A",
      above: true,
      nameSize: "16px",
      avatarSize: 40,
      lined: true,
      textLined: true,
      ...(narrow ? { avatarLeft: 16 } : {})
    }, at);
    await expect(page.getByText("Global profile, preferences, notifications, and account controls."), at).toHaveCount(0);
    await finish(api);
  }

  for (const viewport of [{ width: 390, height: 844 }, { width: 768, height: 1024 }, { width: 1280, height: 900 }]) {
    const at = `${viewport.width}px`;
    const api = await openApp({ browser, vite }, { viewport });
    const { page } = api;
    await page.goto("/account/profile");
    await expect(page.getByLabel("Display name", { exact: true }), at).toHaveValue("Ada");
    const detail = page.locator(".settings-section-detail");
    // One pane (a phone or a tablet): the bar's title says where the person is, "Profile", with Up to the list, and
    // the section adds no heading of its own. Beside the list, the bar says "Account settings" and the open section is
    // headed by its icon and title.
    const twoPane = viewport.width >= 840;
    await expect(page.getByRole("heading", { level: 1 }), at).toHaveText(twoPane ? "Account settings" : "Profile");
    await expect(detail.getByRole("heading", { level: 2, name: "Profile" }), at).toHaveCount(twoPane ? 1 : 0);
    const profile = await detail.evaluate((section, twoPane) => {
      const role = (name) => {
        const probe = section.appendChild(document.createElement("span"));
        probe.style.color = `rgb(var(--v-theme-${name}))`;
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      };
      const heading = section.querySelector("[data-testid='account-settings-section-heading']");
      const field = [...section.querySelectorAll(".v-input")]
        .find((input) => input.querySelector("label")?.textContent.trim() === "Display name");
      const email = section.querySelector("[data-testid='account-email']");
      const avatarButton = [...section.querySelectorAll("button")].find((button) => button.textContent.trim() === "Change avatar");
      const fieldBox = field.querySelector(".v-field").getBoundingClientRect();
      const fieldIcon = field.querySelector(".v-field__prepend-inner .v-icon").getBoundingClientRect();
      const input = field.querySelector("input");
      const inputText = input.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(input).paddingInlineStart);
      const lines = [...email.querySelectorAll(".account-email__text > *")];
      const accountAvatar = document.querySelector("[data-testid='account-settings-account'] .v-avatar")?.getBoundingClientRect();
      const listLeft = document.querySelector(".settings-section-list")?.getBoundingClientRect().left;
      return {
        headingIcon: heading ? heading.querySelectorAll(".v-icon").length === 1 && !heading.querySelector(".v-avatar") : null,
        avatar:
          getComputedStyle(section.querySelector(".account-settings-section .v-avatar")).backgroundColor === role("primary-container"),
        avatarButton: Boolean(avatarButton) && getComputedStyle(avatarButton).backgroundColor === role("secondary-container"),
        displayName: field?.querySelector(".v-field__prepend-inner .v-icon path")?.getAttribute("d") || "",
        fieldHeight: Math.round(fieldBox.height),
        email: email?.querySelector(".v-icon path")?.getAttribute("d") || "",
        // A detail row: its value is its title, in body-large; "Email" and who manages it are its quieter lines.
        emailLines: lines.map((line) => [line.textContent.trim(), getComputedStyle(line).fontSize]),
        // The row's icon and text on the field's keylines above it.
        emailLined: [
          Math.round(email.querySelector(".v-icon").getBoundingClientRect().left - fieldIcon.left),
          Math.round(lines[0].getBoundingClientRect().left - inputText)
        ],
        fieldGap: Math.round(email.getBoundingClientRect().top - field.getBoundingClientRect().bottom),
        // One pane: the form starts at the window's margin, no padding of its own on top of it. Beside the list: the
        // open section's top lines up with the account's, its right margin is the list's left one, and its form keeps a
        // readable width.
        start: twoPane ? null : Math.round(fieldBox.left),
        topsLined: heading && accountAvatar
          ? Math.round(heading.getBoundingClientRect().top) === Math.round(document.querySelector("[data-testid='account-settings-account']").getBoundingClientRect().top)
          : null,
        margins: heading ? Math.round(window.innerWidth - section.getBoundingClientRect().right) === Math.round(listLeft) : null,
        formWidth: heading ? Math.round(fieldBox.width) <= 600 : null
      };
    }, twoPane);
    assert.ok(profile.fieldGap >= 0 && profile.fieldGap <= 8, `${at}: only the message line under Display name: ${profile.fieldGap}px`);
    delete profile.fieldGap;
    assert.deepEqual(profile, {
      headingIcon: twoPane ? true : null,
      avatar: true,
      avatarButton: true,
      displayName: symbolPath("person"),
      fieldHeight: 56,
      email: symbolPath("mail"),
      emailLines: [["ada@example.com", "16px"], ["Email", "14px"], ["Managed by your sign-in account", "14px"]],
      emailLined: [0, 0],
      start: twoPane ? null : viewport.width < 600 ? 16 : 24,
      topsLined: twoPane ? true : null,
      margins: twoPane ? true : null,
      formWidth: twoPane ? true : null
    }, at);
    await expect(page.getByRole("textbox", { name: "Email" }), at).toHaveCount(0);
    await expect(page.getByText(/Preview size/u), at).toHaveCount(0);
    await expect(barSave(page, "Save profile"), at).toBeVisible();
    await expect(detail.getByRole("button", { name: /Save/u }), at).toHaveCount(0);
    await finish(api);
  }
});

test("account settings use Material 3 label type, trailing switches and full-width fields", options, async ({ browser, vite }) => {
  const email = "ada.lovelace.analytical.engine@difference-engine.example.com";
  const api = await openApp({ browser, vite }, {
    routes: { "GET /api/settings": document(settings({ profile: { ...settings().profile, email } })) }
  });
  const { page } = api;
  await page.goto("/account");
  const shownEmail = page.getByTestId("account-email").getByText(email);
  await expect(shownEmail).toBeVisible();
  assert.equal(await shownEmail.evaluate((element) => element.scrollWidth <= element.clientWidth), true, "the email shows whole");
  const type = (locator) => locator.evaluate((element) => {
    const style = window.getComputedStyle(element);
    return [style.fontSize, style.fontWeight];
  });
  const label = page.locator(".settings-section-list__item:not(.v-list-item--active) .v-list-item-title").first();
  // A row's title is a list item's body-large (its summary body-medium); the bar's Save is a button's label-large.
  assert.deepEqual(await type(label), ["16px", "400"]);
  assert.deepEqual(await type(barSave(page, "Save profile")), ["14px", "500"]);
  const fields = await page.evaluate(() => {
    const form = document.querySelector(".settings-section-detail form");
    const width = (element) => Math.round(element.getBoundingClientRect().width);
    return [...form.querySelectorAll(".v-text-field")].map((field) => {
      const input = field.querySelector("input");
      return { width: width(field), form: width(form), whole: input.scrollWidth <= input.clientWidth };
    });
  });
  assert.equal(fields.length, 1, "the profile form has one text field, its display name");
  for (const field of fields) {
    assert.ok(field.width >= field.form - 48, `a field has the form's width: ${JSON.stringify(field)}`);
    assert.equal(field.whole, true, `a field shows its value whole: ${JSON.stringify(field)}`);
  }

  await page.goto("/account/notifications");
  const switches = await page.locator(".v-switch").evaluateAll((elements) => elements.map((element) => {
    const label = element.querySelector(".v-label").getBoundingClientRect();
    const control = element.querySelector(".v-selection-control__wrapper").getBoundingClientRect();
    const row = element.getBoundingClientRect();
    return { after: control.left >= label.right, atEnd: Math.abs(row.right - control.right) <= 1, labelAtStart: Math.abs(label.left - row.left) <= 1 };
  }));
  assert.equal(switches.length, 3, "the notifications form has its three switches");
  for (const position of switches) assert.deepEqual(position, { after: true, atEnd: true, labelAtStart: true });
  await finish(api);
});

test("each section stays busy until its save or removal answers", options, async ({ browser, vite }) => {
  const answers = {
    profile: Promise.withResolvers(),
    avatar: Promise.withResolvers(),
    preferences: Promise.withResolvers(),
    notifications: Promise.withResolvers()
  };
  const api = await openApp({ browser, vite }, {
    routes: {
      "PATCH /api/settings/profile": () => answers.profile.promise,
      "DELETE /api/settings/profile/avatar": () => answers.avatar.promise,
      "PATCH /api/settings/preferences": () => answers.preferences.promise,
      "PATCH /api/settings/notifications": () => answers.notifications.promise
    }
  });
  const { page } = api;
  const loading = /v-btn--loading/u;

  await page.goto("/account");
  const name = page.getByLabel("Display name");
  const saveProfile = barSave(page, "Save profile");
  const removeAvatar = page.getByRole("button", { name: "Remove avatar" });
  await expect(name).toHaveValue("Ada");
  await name.fill("Ada L");
  await saveProfile.click();
  await expect(saveProfile).toHaveClass(loading);
  await expect(name).not.toBeEditable();
  await expect(removeAvatar).toBeDisabled();
  answers.profile.resolve(document(settings()));
  await expect(saveProfile).not.toHaveClass(loading);
  await expect(name).toBeEditable();

  // An unsaved name waits for the avatar's removal to save.
  await name.fill("Ada L");
  await removeAvatar.click();
  await expect(removeAvatar).toHaveClass(loading);
  await expect(saveProfile).toBeDisabled();
  answers.avatar.resolve(document(settings()));
  await expect(removeAvatar).not.toHaveClass(loading);
  await expect(saveProfile).toBeEnabled();
  await name.fill("Ada");

  await page.getByRole("link", { name: "Preferences" }).click();
  const savePreferences = barSave(page, "Save preferences");
  const disabledFields = page.locator(".v-input--disabled");
  await choose(page, "Theme", "Light");
  await savePreferences.click();
  await expect(savePreferences).toHaveClass(loading);
  await expect(disabledFields).not.toHaveCount(0);
  answers.preferences.resolve(document(settings()));
  await expect(savePreferences).not.toHaveClass(loading);
  await expect(disabledFields).toHaveCount(0);

  await page.getByRole("link", { name: "Notifications" }).click();
  const saveNotifications = barSave(page, "Save notifications");
  const productUpdates = page.getByLabel("Product updates");
  await page.getByLabel("Account activity alerts").click();
  await saveNotifications.click();
  await expect(saveNotifications).toHaveClass(loading);
  await expect(productUpdates).toBeDisabled();
  answers.notifications.resolve(document(settings()));
  await expect(saveNotifications).not.toHaveClass(loading);
  await expect(productUpdates).toBeEnabled();
  await finish(api);
});

test("the section list follows the address and the placements, and says when there is nothing to show", options, async ({ browser, vite }) => {
  const api = await openApp({ browser, vite });
  const { page } = api;
  // A section no placement names opens none: the list, with the first section beside it on a wide window.
  await page.goto("/account/unknown");
  await expect(page.getByLabel("Display name")).toBeVisible();

  await page.evaluate(() => window.accountFixture.placeSection());
  await page.getByRole("link", { name: "Extra" }).click();
  await page.getByText("Extra section, store subscriptions false, runtime true").waitFor();
  await page.waitForURL("**/account/extra");
  await page.getByRole("link", { name: "Profile" }).click();
  await expect(page.getByLabel("Display name")).toBeVisible();
  await page.waitForURL("**/account/profile");
  await finish(api);

  const empty = await openApp({ browser, vite });
  await empty.page.goto("/account?empty");
  await expect(empty.page.getByText("No account settings sections are registered.")).toBeVisible();
  await finish(empty);
});

test("settings that fail to load offer a retry", options, async ({ browser, vite }) => {
  let reads = 0;
  const api = await openApp({ browser, vite }, {
    routes: {
      "GET /api/settings": () => {
        reads += 1;
        return reads === 1 ? { status: 400, json: { error: "Settings refused." } } : document(settings());
      }
    }
  });
  const { page } = api;
  await page.goto("/account");
  await expect(page.getByText("Unable to load account settings")).toBeVisible();
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByLabel("Display name")).toHaveValue("Ada");
  await finish(api);
});

test("ProfileClientElement presents its options, calls its actions and reports each outcome", options, async ({ browser, vite }) => {
  const api = await openApp({ browser, vite });
  const { page } = api;
  await page.goto("/profile-element");
  const root = page.getByTestId("profile-client-element");
  await expect(root).toHaveClass(
    "profile-client-element profile-client-element--layout-comfortable profile-client-element--surface-carded profile-client-element--density-comfortable profile-client-element--tone-neutral"
  );
  await expect(page.getByRole("heading", { name: "Profile" })).toBeVisible();
  // The avatar shows at the saved size with no developer note of it under it.
  await expect(page.getByText(/Preview size/u)).toHaveCount(0);
  await expect(page.getByText("AD", { exact: true })).toBeVisible();
  await expect(page.getByTestId("form-after")).toHaveText("ada@example.com");

  await page.getByLabel("Display name").fill("  Ada L ");
  await page.getByTestId("profile-submit-button").click();
  const submit = { displayName: "Ada L" };
  await expect.poll(() => page.evaluate(() => window.accountFixture.events.length)).toBe(4);
  assert.deepEqual(await page.evaluate(() => window.accountFixture.events.splice(0)), [
    { name: "profile:submit", payload: submit },
    { name: "interaction", payload: { type: "profile:submit", ...submit } },
    { name: "action:started", payload: { action: "submitProfile", payload: submit } },
    { name: "action:succeeded", payload: { action: "submitProfile", payload: submit } }
  ]);

  await page.getByTestId("profile-avatar-replace-button").click();
  await expect(page.getByText("Selected file: ada.png")).toBeVisible();
  assert.deepEqual(await page.evaluate(() => window.accountFixture.events.splice(0)), [
    { name: "avatar:replace", payload: {} },
    { name: "interaction", payload: { type: "avatar:replace" } },
    { name: "action:started", payload: { action: "openAvatarEditor", payload: {} } },
    { name: "action:succeeded", payload: { action: "openAvatarEditor", payload: {} } }
  ]);

  await page.getByTestId("profile-avatar-remove-button").click();
  await expect.poll(() => page.evaluate(() => window.accountFixture.events.length)).toBe(4);
  await expect.poll(() => api.errors.splice(0)).toEqual(["Avatar service down."]);
  assert.deepEqual((await page.evaluate(() => window.accountFixture.events.splice(0))).at(-1), {
    name: "action:failed",
    payload: { action: "submitAvatarDelete", payload: {}, message: "Avatar service down." }
  });

  await page.evaluate(() => Object.assign(window.accountFixture.profileProps, {
    copy: { saveProfile: "Keep it" },
    variant: { layout: "compact", surface: "plain", density: "compact", tone: "emphasized" },
    features: { header: false, removeAvatar: false },
    ui: { classes: { root: "custom-root", card: "custom-card" }, testIds: { root: "custom-id", submitButton: "custom-submit" } }
  }));
  const custom = page.getByTestId("custom-id");
  await expect(custom).toHaveClass(
    "profile-client-element profile-client-element--layout-compact profile-client-element--surface-plain profile-client-element--density-compact profile-client-element--tone-emphasized custom-root"
  );
  await expect(page.getByTestId("profile-client-card")).toHaveClass(/custom-card/u);
  await expect(page.getByTestId("custom-submit")).toHaveText(/Keep it/iu);
  await expect(page.getByRole("heading", { name: "Profile" })).toHaveCount(0);
  await expect(page.getByTestId("profile-avatar-remove-button")).toHaveCount(0);
  await finish(api);
});

test("ProfileClientElement shows a refused field", options, async ({ browser, vite }) => {
  const api = await openApp({ browser, vite });
  const { page } = api;
  await page.goto("/profile-element");
  await expect(page.getByLabel("Display name")).toHaveValue("Ada");
  await page.evaluate(() => {
    window.accountFixture.profileState.profileFieldErrors.displayName = "Name is taken.";
  });
  await expect(page.getByText("Name is taken.")).toBeVisible();
  await finish(api);
});

// An app whose users.avatars is "gravatar" or "none": the server has no upload routes, and its settings say so.
const PICTURE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
function avatarSettings(mode, gravatarUrl) {
  return settings({
    profile: {
      ...settings().profile,
      avatar: { mode, uploadedUrl: null, gravatarUrl, effectiveUrl: gravatarUrl, hasUploadedAvatar: false, size: 64, version: null }
    }
  });
}

test("without profile picture uploads the profile section offers no avatar upload or removal", options, async ({ browser, vite }) => {
  for (const [mode, gravatarUrl] of [["gravatar", PICTURE], ["none", null]]) {
    const api = await openApp({ browser, vite }, { routes: { "GET /api/settings": document(avatarSettings(mode, gravatarUrl)) } });
    const { page } = api;
    await page.goto("/account/profile");
    await expect(page.getByLabel("Display name"), mode).toHaveValue("Ada");
    for (const name of ["Add avatar", "Change avatar", "Remove avatar"]) {
      await expect(page.getByRole("button", { name }), `${mode}: ${name}`).toHaveCount(0);
    }
    const avatars = page.locator(".account-settings-section .v-avatar");
    if (gravatarUrl) {
      await expect(avatars.locator("img"), mode).toHaveAttribute("src", PICTURE);
    } else {
      // No picture at all: the person's initials, in the section and beside the account's name.
      await expect(avatars.locator("img"), mode).toHaveCount(0);
      await expect(avatars, mode).toHaveText("A");
      await expect(page.getByTestId("account-settings-account").locator(".v-avatar"), mode).toHaveText("A");
    }
    await finish(api);
  }
});

test("ProfileClientElement offers no avatar upload or removal when the account's avatars are not uploaded", options, async ({ browser, vite }) => {
  const api = await openApp({ browser, vite });
  const { page } = api;
  await page.goto("/profile-element");
  await expect(page.getByTestId("profile-avatar-replace-button")).toBeVisible();
  await page.evaluate(() => Object.assign(window.accountFixture.profileState.profileAvatar, { mode: "none", hasUploadedAvatar: false }));
  await expect(page.getByTestId("profile-avatar-replace-button")).toHaveCount(0);
  await expect(page.getByTestId("profile-avatar-remove-button")).toHaveCount(0);
  await expect(page.getByText("AD", { exact: true })).toBeVisible();
  await finish(api);
});

// An app whose users.avatars is "upload-only": people upload a picture and no Gravatar ever stands in for it.
test("with users.avatars \"upload-only\" the profile section and ProfileClientElement offer the avatar upload", options, async ({ browser, vite }) => {
  const uploaded = settings({
    profile: {
      ...settings().profile,
      avatar: { mode: "upload-only", uploadedUrl: PICTURE, gravatarUrl: null, effectiveUrl: PICTURE, hasUploadedAvatar: true, size: 64, version: "1" }
    }
  });
  const api = await openApp({ browser, vite }, { routes: { "GET /api/settings": document(uploaded) } });
  const { page } = api;
  await page.goto("/account/profile");
  await expect(page.getByRole("button", { name: "Change avatar" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove avatar" })).toBeVisible();
  await expect(page.locator(".account-settings-section .v-avatar img")).toHaveAttribute("src", PICTURE);
  await finish(api);

  const element = await openApp({ browser, vite });
  await element.page.goto("/profile-element");
  await element.page.evaluate(() => Object.assign(window.accountFixture.profileState.profileAvatar, { mode: "upload-only" }));
  await expect(element.page.getByTestId("profile-avatar-replace-button")).toBeVisible();
  await expect(element.page.getByTestId("profile-avatar-remove-button")).toBeVisible();
  await finish(element);
});

// A Gravatar is asked for with d=404, so a person without one gets a 404 rather than a stock silhouette: every avatar
// that fails to load its picture shows the person's initials instead of a broken image.
const MISSING_GRAVATAR = "https://www.gravatar.com/avatar/0123456789abcdef?d=404&s=64";
async function withoutGravatar(page) {
  await page.route("https://www.gravatar.com/**", (route) => route.fulfill({ status: 404, contentType: "text/plain", body: "" }));
}

test("an avatar whose picture fails to load shows the initials, in the profile section and beside the account's name", options, async ({ browser, vite }) => {
  const api = await openApp({ browser, vite }, { routes: { "GET /api/settings": document(avatarSettings("upload", MISSING_GRAVATAR)) } });
  const { page } = api;
  await withoutGravatar(page);
  const refused = page.waitForResponse(MISSING_GRAVATAR);
  await page.goto("/account/profile");
  await expect(page.getByLabel("Display name")).toHaveValue("Ada");
  await refused;
  const section = page.locator(".account-settings-section .v-avatar");
  await expect(section).toHaveText("A");
  await expect(section.locator("img")).toHaveCount(0);
  const account = page.getByTestId("account-settings-account").locator(".v-avatar");
  await expect(account).toHaveText("A");
  await expect(account.locator("img")).toHaveCount(0);
  await finish(api);
});

test("ProfileClientElement shows the initials when the avatar's picture fails to load", options, async ({ browser, vite }) => {
  const api = await openApp({ browser, vite });
  const { page } = api;
  await withoutGravatar(page);
  await page.goto("/profile-element");
  await expect(page.getByTestId("profile-avatar-replace-button")).toBeVisible();
  // The initials show before the picture is set, so the check waits for the picture's refusal first.
  const refused = page.waitForResponse(MISSING_GRAVATAR);
  await page.evaluate((url) => Object.assign(window.accountFixture.profileState.profileAvatar, { effectiveUrl: url, hasUploadedAvatar: false }), MISSING_GRAVATAR);
  await refused;
  const avatar = page.locator(".profile-client-avatar .v-avatar");
  await expect(avatar).toHaveText("AD");
  await expect(avatar.locator("img")).toHaveCount(0);
  await finish(api);
});
