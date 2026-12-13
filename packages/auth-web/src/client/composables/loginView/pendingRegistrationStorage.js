import { pageSessionStorage } from "../../browser.js";

// The registration this tab started and waits on: its email and the handle the register answer gave this browser, so
// a reload keeps waiting. Session storage keeps it to this tab. It never holds the password.
const PENDING_REGISTRATION_KEY = "jskit.auth-web.pending-registration";

/** @param {{ email: string, pendingRegistration: string }} pending */
function rememberPendingRegistration({ email, pendingRegistration }) {
  try {
    pageSessionStorage()?.setItem(PENDING_REGISTRATION_KEY, JSON.stringify({ email, pendingRegistration }));
  } catch {
    // Nothing kept: a reload then shows the sign-in page.
  }
}

/**
 * The registration this tab waits on, or null.
 * @returns {{ email: string, pendingRegistration: string } | null}
 */
function readPendingRegistration() {
  try {
    const stored = JSON.parse(pageSessionStorage()?.getItem(PENDING_REGISTRATION_KEY) || "null");
    if (!stored || typeof stored.email !== "string" || typeof stored.pendingRegistration !== "string") {
      return null;
    }
    return stored.email && stored.pendingRegistration
      ? { email: stored.email, pendingRegistration: stored.pendingRegistration }
      : null;
  } catch {
    return null;
  }
}

function forgetPendingRegistration() {
  try {
    pageSessionStorage()?.removeItem(PENDING_REGISTRATION_KEY);
  } catch {
    // Nothing to forget.
  }
}

export { PENDING_REGISTRATION_KEY, forgetPendingRegistration, readPendingRegistration, rememberPendingRegistration };
