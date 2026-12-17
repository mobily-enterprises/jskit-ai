// Material 3's badge on a navigation destination: a count the placement context holds under the badge's `contextKey`,
// which the app keeps up to date while the page is open. The bar and the rail draw it on the icon, the drawer as a
// trailing count; it reaches assistive technology in the destination's name ("Inbox, 12 urgent").

// Material 3 caps a large badge at four characters: past 99 it shows "99+".
const BADGE_MAXIMUM = 99;

/**
 * What a destination's badge shows, or null when it shows nothing: no badge, or a count that is not a whole number
 * above 0 (0, or not known yet, as while it loads).
 * @param {{
 *   badge: { contextKey: string, label?: string | { key: string, fallback?: string }, color?: string } | null | undefined,
 *   context: Record<string, unknown> | null | undefined,
 *   label: string,
 *   t: (key: string, params?: Record<string, unknown>) => string,
 *   text: (value: unknown) => string
 * }} options
 * @returns {{ content: string, color: string, name: string } | null}
 */
function resolveNavigationBadge({ badge, context, label, t, text }) {
  const count = badge?.contextKey ? context?.[badge.contextKey] : undefined;
  if (!Number.isSafeInteger(count) || count < 1) {
    return null;
  }
  const wording = text(badge.label || "");
  return Object.freeze({
    content: count > BADGE_MAXIMUM ? t("jskit.shell.navigation.badgeOverflow", { maximum: BADGE_MAXIMUM }) : String(count),
    color: String(badge.color || "error"),
    name: wording
      ? t("jskit.shell.navigation.badgeName", { label, count, wording })
      : t("jskit.shell.navigation.badgeCount", { label, count })
  });
}

export { resolveNavigationBadge };
