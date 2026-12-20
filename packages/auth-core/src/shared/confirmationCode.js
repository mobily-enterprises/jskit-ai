// The code a sign-up confirmation email carries: eight characters of Crockford's base32, the digits and the letters
// without I, L, O and U, so no two read alike. Typing it is forgiving: case, spaces and dashes are ignored, and O reads
// as 0, I and L as 1, as Crockford's alphabet reads them.
const CONFIRMATION_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CONFIRMATION_CODE_LENGTH = 8;

/**
 * A typed confirmation code as the code it means, in capitals ("ab1o-xyzw" is "AB10XYZW"); "" when it is not eight
 * characters of the alphabet.
 * @param {unknown} input
 * @returns {string}
 */
function typedConfirmationCode(input) {
  const code = String(input ?? "").replace(/[\s-]+/gu, "").toUpperCase().replace(/O/gu, "0").replace(/[IL]/gu, "1");
  return code.length === CONFIRMATION_CODE_LENGTH && [...code].every((character) => CONFIRMATION_CODE_ALPHABET.includes(character))
    ? code
    : "";
}

export { CONFIRMATION_CODE_ALPHABET, CONFIRMATION_CODE_LENGTH, typedConfirmationCode };
