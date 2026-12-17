import assert from "node:assert/strict";
import test from "node:test";
import { useJskitText } from "../src/client/i18n.js";
import { resolveNavigationBadge } from "../src/client/support/navigationBadge.js";

const { t, text } = useJskitText();
const resolve = (badge, context, label = "Inbox") => resolveNavigationBadge({ badge, context, label, t, text });

test("a navigation badge shows the count the placement context holds under its contextKey, and its accessible name", () => {
  const badge = { contextKey: "inboxUrgent", label: "urgent" };
  assert.deepEqual({ ...resolve(badge, { inboxUrgent: 12 }) }, { content: "12", color: "error", name: "Inbox, 12 urgent" });
  // Without wording, the name is the label and the count; a colour role replaces Material 3's error.
  assert.deepEqual({ ...resolve({ contextKey: "inboxUrgent", color: "primary" }, { inboxUrgent: 3 }) },
    { content: "3", color: "primary", name: "Inbox, 3" });
  // The wording takes a message key or { key, fallback }, as a label does.
  assert.equal(resolve({ contextKey: "n", label: { key: "fixture.missing", fallback: "unread" } }, { n: 4 }).name, "Inbox, 4 unread");
});

test("a navigation badge caps what it shows at 99+, while its name keeps the whole count", () => {
  const badge = { contextKey: "n", label: "urgent" };
  assert.equal(resolve(badge, { n: 99 }).content, "99");
  assert.deepEqual({ ...resolve(badge, { n: 100 }) }, { content: "99+", color: "error", name: "Inbox, 100 urgent" });
});

test("a navigation badge shows nothing at 0, while the count is unknown, or without a badge", () => {
  for (const value of [0, -1, undefined, null, "", "12", Number.NaN, 2.5, Infinity]) {
    assert.equal(resolve({ contextKey: "n" }, { n: value }), null, String(value));
  }
  assert.equal(resolve({ contextKey: "n" }, {}), null);
  assert.equal(resolve({ contextKey: "n" }, null), null);
  assert.equal(resolve(null, { n: 3 }), null);
});
