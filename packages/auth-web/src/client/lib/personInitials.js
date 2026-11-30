/**
 * The initials an avatar shows for a person without a picture: the first letter of a one-word name, the first letters
 * of the first and last words of a longer one, upper-cased; "" for no name, so the caller shows its own fallback. The
 * account control and users-web's account settings both draw a person's initials with it.
 * @param {unknown} name
 * @returns {string}
 */
function personInitials(name) {
  const words = String(name ?? "").trim().split(/\s+/u).filter(Boolean);
  if (words.length < 1) {
    return "";
  }
  const first = (word) => Array.from(word)[0];
  const letters = words.length > 1 ? first(words[0]) + first(words.at(-1)) : first(words[0]);
  return letters.toUpperCase();
}

export { personInitials };
