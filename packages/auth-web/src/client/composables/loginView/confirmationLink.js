import { pageLocation, pageWindow } from "../../browser.js";

// The query parameter of the link a registration's confirmation email carries.
const CONFIRMATION_TOKEN_PARAM = "confirmation_token";

/**
 * The code of a whole confirmation link pasted where the emailed code goes; "" for anything else, a typed code
 * included.
 * @param {unknown} input
 */
function confirmationTokenFromInput(input) {
  try {
    return String(new URL(String(input || "").trim()).searchParams.get(CONFIRMATION_TOKEN_PARAM) || "").trim();
  } catch {
    return "";
  }
}

/**
 * Takes the confirmation code out of the page's address, so reloading the page
 * or sharing its address does not send it again; "" when there is none.
 */
function takeConfirmationTokenFromLocation() {
  const location = pageLocation();
  if (!location) {
    return "";
  }
  const url = new URL(location.href);
  const token = String(url.searchParams.get(CONFIRMATION_TOKEN_PARAM) || "").trim();
  if (token) {
    url.searchParams.delete(CONFIRMATION_TOKEN_PARAM);
    pageWindow()?.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
  }
  return token;
}

export { CONFIRMATION_TOKEN_PARAM, confirmationTokenFromInput, takeConfirmationTokenFromLocation };
