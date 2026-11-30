import assert from "node:assert/strict";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { sharedBrowserFixture } from "../../../tooling/testUtils/browserFixture.mjs";

// An app gives a shell piece a class and styles that class in its own scoped styles, as public Vibe64's layout and
// project page do with the page title. Vue gives a component's root the scope of each template that renders it, so
// such a rule reaches the root; ShellPageTitle gives its attributes to its h1, which stopped being its root when the
// title's row came round it (shell-web 0.2.64), and a menu link gives them to its link, which a list item came to hold.
// Each must give that element the scope Vue gives its root, or the app's rules never reach it: public's phone title lost
// its inset that way.
const SKIP = process.env.JSKIT_SHELL_WEB_BROWSER_INTEGRATION === "1"
  ? false
  : "set JSKIT_SHELL_WEB_BROWSER_INTEGRATION=1 to check an app's own styles on the shell's pieces";
const FIXTURE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/adaptive-shell");
const open = sharedBrowserFixture({ fixtureRoot: FIXTURE_ROOT, configFile: "vite.config.mjs" });

test("an app's scoped rules for a class it gives the page title or a menu link reach the title's h1 and the link", {
  skip: SKIP,
  timeout: 90_000
}, async (t) => {
  const { vite, browser } = await open(t);
  const page = await browser.newPage({ baseURL: vite.baseURL, viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  // The fixture's /styled page (StyledPiecesPage.vue) draws its own bar with the app's title component
  // (StyledTitle.vue, whose root is ShellPageTitle) and a list holding a ShellMenuLinkItem, each given a class.
  await page.goto("/styled");
  await page.getByTestId("jskit-shell-page-title").waitFor();
  await page.locator(".fixture-styled-pieces__link").waitFor();

  const styles = await page.evaluate(() => {
    const read = (element) => {
      const style = getComputedStyle(element);
      return { paddingInlineStart: style.paddingInlineStart, fontStyle: style.fontStyle };
    };
    const title = document.querySelector("[data-testid=jskit-shell-page-title]");
    const link = document.querySelector(".fixture-styled-pieces__link");
    return {
      title: { tag: title.tagName, text: title.textContent.trim(), ...read(title) },
      titleRow: read(title.parentElement),
      link: { fontStyle: read(link).fontStyle, role: link.parentElement.getAttribute("role") },
      listItem: { fontStyle: read(link.parentElement).fontStyle }
    };
  });

  assert.deepEqual(errors, [], "the page threw");
  assert.deepEqual(styles, {
    // The app's title component's rule (its 16dp inset), and the page's rule through that component (italic).
    title: { tag: "H1", text: "Styled pieces", paddingInlineStart: "16px", fontStyle: "italic" },
    // The rules reach the element given the class, not the title's row around it.
    titleRow: { paddingInlineStart: "0px", fontStyle: "normal" },
    // The page's rule reaches the link inside the list item that holds it, and not that list item.
    link: { fontStyle: "italic", role: "listitem" },
    listItem: { fontStyle: "normal" }
  });
});
