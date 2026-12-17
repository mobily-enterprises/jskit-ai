import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "../../../tooling/testUtils/browserTest.mjs";

const FIXTURE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/adaptive-shell");
test.use({ fixtureApp: { fixtureRoot: FIXTURE_ROOT } });
const options = { tag: "@shell-web-browser-integration" };

// Contacts reads its count from the placement context (`?badge=12`, `badge: { contextKey, label: "urgent" }`): the phone's
// navigation bar and the rail draw it as a badge on the icon, the drawer as a trailing count, and the destination's
// accessible name carries it in each.
const PRESENTATIONS = [
  { name: "navigation bar", width: 390, height: 844, nav: "jskit-shell-bottom-nav", count: ".shell-navigation-badge .v-badge__badge" },
  { name: "rail", width: 768, height: 1024, nav: "jskit-shell-rail", count: ".shell-navigation-badge .v-badge__badge" },
  { name: "drawer", width: 1280, height: 900, nav: "jskit-shell-drawer", presentation: "drawer", count: ".shell-navigation-badge-text" }
];

test("a destination shows its live count as a badge in the bar and the rail and a trailing count in the drawer", options, async ({ page }) => {
  await page.goto("/home?badge=12");
  for (const presentation of PRESENTATIONS) {
    await page.setViewportSize({ width: presentation.width, height: presentation.height });
    const nav = page.getByTestId(presentation.nav);
    if (presentation.presentation) await expect(nav).toHaveAttribute("data-presentation", presentation.presentation);
    const contacts = nav.getByRole("link", { name: "Contacts, 12 urgent", exact: true });
    await expect(contacts, presentation.name).toBeVisible();
    await expect(contacts.locator(presentation.count), presentation.name).toHaveText("12");
    // The whole count shows: nothing around it (the bar's button, the rail) cuts its edges off. Measured again until it
    // holds, as the drawer slides in after a resize: on CI the first look caught it mid-slide, its right edge alone in
    // place. A count that is cut off never shows all four edges.
    const count = contacts.locator(presentation.count);
    await expect.poll(() => count.evaluate((element) => {
      // Each edge's middle, 2px in: hit testing follows a badge's rounded corners, so its corners never hit it.
      const box = element.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      return [[box.left + 2, y], [box.right - 2, y], [x, box.top + 2], [x, box.bottom - 2]]
        .map(([pointX, pointY]) => element.contains(document.elementFromPoint(pointX, pointY)));
    }), { message: `${presentation.name}: the count is cut off` }).toEqual([true, true, true, true]);

    // The count follows the context while the page is open, shown as 99+ past 99, and is gone at 0.
    await page.evaluate(() => window.__shellFixtureSetContext({ fixtureUrgentContacts: 130 }));
    const capped = nav.getByRole("link", { name: "Contacts, 130 urgent", exact: true });
    await expect(capped.locator(presentation.count), presentation.name).toHaveText("99+");
    await page.evaluate(() => window.__shellFixtureSetContext({ fixtureUrgentContacts: 0 }));
    const plain = nav.getByRole("link", { name: "Contacts", exact: true });
    await expect(plain, presentation.name).toBeVisible();
    await expect(plain.locator(".shell-navigation-badge, .shell-navigation-badge-text"), presentation.name).toHaveCount(0);
    await page.evaluate(() => window.__shellFixtureSetContext({ fixtureUrgentContacts: 12 }));
  }
});
