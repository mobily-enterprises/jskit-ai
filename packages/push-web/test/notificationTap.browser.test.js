import { fileURLToPath } from "node:url";
import { expect, test } from "../../../tooling/testUtils/browserTest.mjs";

// push-web's service worker and web device in Chromium: a tapped notification reaches the window already open. The
// tap is the worker's notificationclick, dispatched in the worker as the device dispatches it when the person opens
// the notification (a headless browser shows none to click).
test.use({ fixtureApp: { fixtureRoot: fileURLToPath(new URL("./fixtures/notification-tap", import.meta.url)) } });
const options = { tag: "@push-web-browser" };

/** Opens `path` and reloads it once the worker controls the page, as a returning person's window is. */
async function openUnderWorker(page, path) {
  await page.goto(path);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
}

async function tap(context, url) {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  await worker.evaluate((page) => {
    const notification = { data: { url: page, data: { chat: 7 } }, close: () => {} };
    self.dispatchEvent(Object.assign(new Event("notificationclick"), { notification, action: "", waitUntil: (work) => work }));
  }, url);
}

test("a tap goes to the open window, whose page takes it in place", options, async ({ page, context }) => {
  await openUnderWorker(page, "/chats?framed");
  await page.evaluate(() => { window.sameDocument = true; });
  await tap(context, "/chats/7");
  await expect(page).toHaveURL(/\/chats\/7$/u);
  // The top-level page took it, not the app's frame inside it, and without loading again.
  expect(await page.evaluate(() => [window.taps, window.sameDocument])).toEqual([[{ url: "/chats/7", action: "", input: "", data: { chat: 7 } }], true]);
});

test("a tap still opens its page in the open window when that window's page does not take it", options, async ({ page, context }) => {
  await openUnderWorker(page, "/quiet/settings");
  await tap(context, "/chats/7");
  await expect(page).toHaveURL(/\/chats\/7$/u);
  await expect.poll(() => context.pages().length).toBe(1);
});
