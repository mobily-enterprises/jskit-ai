// The leading icon of each field the Default auth views draw, as Material Symbols aliases: an email address is the mail
// glyph, a password the lock and a code the key. The views draw these unless the app's `fieldIcons` names its own.
const AUTH_FIELD_ICONS = Object.freeze({
  email: "$mail",
  password: "$lock",
  confirmPassword: "$lock",
  otpCode: "$key",
  confirmationCode: "$key",
  setupCode: "$key"
});

/**
 * Whether `icons` names only fields the auth views draw (the views' `fieldIcons` validator).
 * @param {Record<string, unknown>} icons
 */
function namesAuthFields(icons) {
  return Object.keys(icons).every((field) => Object.hasOwn(AUTH_FIELD_ICONS, field));
}

/**
 * Each field's icon: the app's where it named one ("" draws none), JSKIT's for the others.
 * @param {import("../types.js").AuthFieldIcons} icons
 * @returns {Required<import("../types.js").AuthFieldIcons>}
 */
function resolveAuthFieldIcons(icons) {
  return { ...AUTH_FIELD_ICONS, ...icons };
}

export { namesAuthFields, resolveAuthFieldIcons };
