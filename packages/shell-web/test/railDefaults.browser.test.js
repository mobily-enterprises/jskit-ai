import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "../../../tooling/testUtils/browserTest.mjs";

const FIXTURE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/adaptive-shell");
test.use({ fixtureApp: { fixtureRoot: FIXTURE_ROOT } });
const options = { tag: "@shell-web-browser-integration" };
const STORAGE_KEY = "jskit.shell-web.drawer-default-open";

// Issue #519: an app that wants the page's full width starts wider windows on the rail, with the drawer one click away,
// and the person's own stored choice still wins.
test("an app's drawerDefaultOpen false starts an expanded window on the rail, and the person's choice wins", options, async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  // A person who has chosen nothing: the app's default.
  await page.goto("/home");
  await page.evaluate((key) => localStorage.removeItem(key), STORAGE_KEY);
  await page.goto("/home?drawerDefault=rail");
  const drawer = page.getByTestId("jskit-shell-drawer");
  await expect(drawer).toHaveAttribute("data-presentation", "rail");
  // A person who chose the open drawer keeps it, whatever the app's default.
  await page.evaluate((key) => localStorage.setItem(key, "true"), STORAGE_KEY);
  await page.goto("/home?drawerDefault=rail");
  await expect(drawer).toHaveAttribute("data-presentation", "drawer");
});

// The rail is what a person reads once it is the default: a destination's shortLabel there, whole, and its full label
// for assistive technology and as a tooltip; the drawer keeps the full label.
test("the rail shows a destination's shortLabel, with its full label as its name and tooltip", options, async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await page.goto("/home?railLabel=short");
  const rail = page.getByTestId("jskit-shell-rail");
  const contacts = rail.getByRole("link", { name: "Customer contact directory", exact: true });
  await expect(contacts.locator(".shell-menu-link-item__rail-label")).toHaveText("Contacts");
  await expect(contacts.locator(".shell-menu-link-item__rail-label")).toHaveAttribute("title", "Customer contact directory");
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(page.getByTestId("jskit-shell-drawer").getByRole("link", { name: "Customer contact directory", exact: true }))
    .toContainText("Customer contact directory");
});
