import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { expect, test } from "../../../tooling/testUtils/browserTest.mjs";

// An element's text colour, the theme values it should come from, and its WCAG contrast over what is painted under
// it: each translucent background is laid over the next one out, down to the first opaque one (white when none is).
// Runs in the page.
function readText(element) {
  const channels = (value) => {
    const [red, green, blue, alpha = 1] = value.match(/[\d.]+/gu).map(Number);
    return { red, green, blue, alpha };
  };
  const over = (top, under) => ({
    red: top.red * top.alpha + under.red * (1 - top.alpha),
    green: top.green * top.alpha + under.green * (1 - top.alpha),
    blue: top.blue * top.alpha + under.blue * (1 - top.alpha),
    alpha: 1
  });
  const luminance = ({ red, green, blue }) => {
    const [r, g, b] = [red, green, blue].map((channel) => {
      const value = channel / 255;
      return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const layers = [];
  for (let node = element; node; node = node.parentElement) {
    const background = channels(getComputedStyle(node).backgroundColor);
    if (background.alpha > 0) layers.push(background);
    if (background.alpha === 1) break;
  }
  const backdrop = layers.reverse().reduce((under, layer) => over(layer, under), { red: 255, green: 255, blue: 255, alpha: 1 });
  const style = getComputedStyle(element);
  const color = channels(style.color);
  const [lighter, darker] = [luminance(over(color, backdrop)), luminance(backdrop)].sort((a, b) => b - a);
  return {
    color: [color.red, color.green, color.blue, color.alpha],
    onSurface: style.getPropertyValue("--v-theme-on-surface").split(",").map(Number),
    onSurfaceVariant: style.getPropertyValue("--v-theme-on-surface-variant").split(",").map(Number),
    contrast: (lighter + 0.05) / (darker + 0.05)
  };
}

test.use({ fixtureApp: { fixtureRoot: fileURLToPath(new URL("../fixtures/responsive-assistant", import.meta.url)) } });
const options = { tag: "@assistant-core-browser-integration" };

test("the task transcript's user bubble, header time and footer follow the light and dark themes", options, async ({ browser, vite }) => {
  test.setTimeout(90_000);
  for (const theme of ["light", "dark"]) {
    const page = await browser.newPage({ viewport: { width: 800, height: 900 } });
    await page.goto(`${vite.baseURL}/?delivery=1&recovery=1&task=1${theme === "dark" ? "&dark=1" : ""}`);
    await expect(page.locator(".v-application")).toHaveClass(new RegExp(`v-theme--${theme}`, "u"));
    const bubble = page.locator(".assistant-transcript--task .assistant-transcript__message--user").filter({ hasText: "Question one" });
    await expect(bubble).toBeVisible();
    // The task bubble is the theme's tertiary role at 16%, in each theme.
    assert.deepEqual(await bubble.evaluate((element) => {
      const style = getComputedStyle(element);
      return [style.backgroundColor, `rgba(${style.getPropertyValue("--v-theme-tertiary").split(",").map(Number).join(", ")}, 0.16)`];
    }).then(([shown, tertiary]) => shown === tertiary), true);
    // The transcript's own headers carry no time, so the check places one where an application's header would.
    const header = page.locator(".assistant-transcript__turn .assistant-transcript__message-header").first();
    await header.evaluate((element) => {
      const time = document.createElement("time");
      for (const { name } of element.attributes) {
        if (name.startsWith("data-v-")) time.setAttribute(name, "");
      }
      time.textContent = "06:02";
      element.append(time);
    });
    const samples = {
      "user bubble": [bubble.locator(".assistant-transcript__user-content"), "on-surface"],
      "user footer": [bubble.locator(".assistant-transcript__message-footer time"), "on-surface-variant"],
      "assistant footer": [page.locator(".assistant-transcript__message-footer--assistant time").first(), "on-surface-variant"],
      "header time": [header.locator("time"), "on-surface-variant"]
    };
    // Material 3 secondary text is the solid on-surface-variant role, not on-surface at a lower opacity.
    for (const [name, [locator, role]] of Object.entries(samples)) {
      const text = await locator.evaluate(readText);
      const expected = role === "on-surface" ? text.onSurface : text.onSurfaceVariant;
      assert.deepEqual(text.color.slice(0, 3), expected, `${theme} ${name}: the colour is the theme's ${role}`);
      assert.equal(text.color[3], 1, `${theme} ${name}: the opacity`);
      assert.ok(text.contrast >= 4.5, `${theme} ${name}: contrast ${text.contrast.toFixed(2)}:1 is under 4.5:1`);
    }
    await page.close();
  }
});

test("a withdrawn draft's line opens, is readable in light and dark at phone and desktop widths, and folds again on reload", options, async ({ browser, vite }) => {
  test.setTimeout(90_000);
  const draft = "I've booked Friday at ten";
  for (const theme of ["light", "dark"]) {
    for (const width of [360, 800]) {
      const page = await browser.newPage({ viewport: { width, height: 800 } });
      try {
        await page.goto(`${vite.baseURL}/?withdrawn=1${theme === "dark" ? "&dark=1" : ""}`);
        await expect(page.locator(".v-application")).toHaveClass(new RegExp(`v-theme--${theme}`, "u"));
        const toggle = page.getByRole("button", { name: "Withdrawn draft" });
        const reason = page.locator(".assistant-transcript__withdrawn-reason");
        await expect(toggle).toHaveAttribute("aria-expanded", "false");
        await expect(page.getByText(draft)).toHaveCount(0);
        await expect(reason).toHaveText("Rewritten after checking: the first version said things Assistant hadn't looked up.");
        await toggle.click();
        await expect(toggle).toHaveAttribute("aria-expanded", "true");
        const opened = page.locator(".assistant-transcript__withdrawn-draft");
        await expect(opened).toContainText(draft);
        for (const [name, locator, role] of [["line", toggle, null], ["reason", reason, "on-surface-variant"],
          ["draft", opened.locator("p").first(), "on-surface-variant"]]) {
          const text = await locator.evaluate(readText);
          if (role) assert.deepEqual(text.color.slice(0, 3), text.onSurfaceVariant, `${theme} ${width}px ${name}: the colour is the theme's ${role}`);
          assert.equal(text.color[3], 1, `${theme} ${width}px ${name}: the opacity`);
          assert.ok(text.contrast >= 4.5, `${theme} ${width}px ${name}: contrast ${text.contrast.toFixed(2)}:1 is under 4.5:1`);
        }
        const fits = await page.locator(".assistant-transcript__withdrawn").evaluate((element) => {
          const bubble = element.closest(".assistant-transcript__message").getBoundingClientRect();
          const box = element.getBoundingClientRect();
          const body = element.closest(".assistant-transcript__body");
          return box.left >= bubble.left && box.right <= bubble.right + 0.5 && body.scrollWidth <= body.clientWidth;
        });
        assert.equal(fits, true, `${theme} ${width}px: the open draft stays inside its message, with no sideways scrolling`);
        // An earlier action can leave the line at the transcript's edge: a click Playwright retries scrolls the line into
        // view at the end of its scroller (its first retry's block: "end"), and a line partly out of view is scrolled only
        // until it shows. The transcript clips the line's touch target at that edge. The test leaves it there itself.
        await toggle.evaluate((element) => element.scrollIntoView({ block: "end" }));
        // Hit-testing reads the page as drawn: the line is first centred in the transcript, so its whole touch target is
        // inside it wherever the line was left, and every motion (the draft opening, the transcript's scroll) has ended,
        // so a point that is clipped, off screen or mid-animation is never tested.
        const target = await toggle.evaluate(async (element) => {
          element.scrollIntoView({ block: "center" });
          await Promise.all(document.getAnimations().map((motion) => motion.finished.catch(() => null)));
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const box = element.getBoundingClientRect();
          const middle = box.top + box.height / 2;
          return [middle - 23, middle + 23].every((y) => document.elementFromPoint(box.left + box.width / 2, y)?.closest(".v-btn") === element);
        });
        assert.equal(target, true, `${theme} ${width}px: the line answers a press anywhere in its 48px touch target`);
        await page.reload();
        const folded = page.getByRole("button", { name: "Withdrawn draft" });
        await expect(folded).toHaveAttribute("aria-expanded", "false");
        await expect(page.getByText(draft)).toHaveCount(0);
        await expect(page.locator(".assistant-transcript__withdrawn-reason")).toBeVisible();
        // The keyboard opens and folds it, and a screen reader hears each: the focused button says whether it is
        // expanded and names the region it opens, which is labelled by it.
        await folded.focus();
        await page.keyboard.press("Enter");
        await expect(folded).toHaveAttribute("aria-expanded", "true");
        const region = page.getByRole("region", { name: "Withdrawn draft" });
        await expect(region).toContainText(draft);
        assert.equal(await folded.getAttribute("aria-controls"), await region.getAttribute("id"),
          `${theme} ${width}px: the line names the region it opens`);
        await expect(folded).toBeFocused();
        await page.keyboard.press("Space");
        await expect(folded).toHaveAttribute("aria-expanded", "false");
        await expect(page.getByText(draft)).toHaveCount(0);
        await expect(folded).toBeFocused();
      } finally {
        await page.close();
      }
    }
  }
});

test("a question's answer fields turn the browser's autofill off and carry a name nothing has saved", options, async ({ browser, vite }) => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(`${vite.baseURL}/?questions=1`);
  // Without them the select is an ordinary <input> Chrome offers its saved form values on, over the answer list.
  const fields = page.locator(".assistant-questions__question-field input:not([type=hidden])");
  await expect(fields).toHaveCount(2);
  // Chrome keys saved values on the input's name, else its id: Vuetify's select names only its hidden input, so the
  // visible one goes by its id.
  const attributes = await fields.evaluateAll((inputs) => inputs.map((input) =>
    [input.getAttribute("autocomplete"), input.getAttribute("name") || input.id]));
  assert.deepEqual(attributes.map(([autocomplete]) => autocomplete), ["off", "off"]);
  for (const [, name] of attributes) assert.match(String(name), /^assistant-answer-/u);
  assert.notEqual(attributes[0][1], attributes[1][1]);
  await page.close();
});
