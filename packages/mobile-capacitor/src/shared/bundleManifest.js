// A live bundle's manifest: what `jskit build --mobile` writes beside the zip of the app's screens, signed with the
// app's bundle key, and what the server and the phone check before either takes the zip. The build, the server and the
// device share this one definition, so the bytes signed are the bytes checked.
//
// The signature is ECDSA P-256 over SHA-256 of the canonical form (the fields below, in this order, as JSON), in
// WebCrypto's raw r||s form, base64. The public key is SPKI DER, base64 (one line, for an environment variable or the
// app's config).

const VERSION_PATTERN = /^\d+(?:\.\d+){0,3}$/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const SIGNING = Object.freeze({ name: "ECDSA", namedCurve: "P-256" });
const SIGNATURE = Object.freeze({ name: "ECDSA", hash: "SHA-256" });
// Each part of a version, zero-padded, so versions sort as text the way they compare as numbers.
const VERSION_PART_WIDTH = 9;

/**
 * Compares two dotted version numbers ("2.10" is newer than "2.9"; a missing part is 0).
 * @param {string} left
 * @param {string} right
 * @returns {number} Below 0 when left is older, 0 when equal, above 0 when newer.
 */
function compareVersions(left, right) {
  const leftParts = left.split(".").map(Number);
  const rightParts = right.split(".").map(Number);
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const difference = (leftParts[index] || 0) - (rightParts[index] || 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
}

/** Whether a value is a dotted version of one to four numbers, such as 2.4.0 or 2.4.0.37. */
function isVersion(value) {
  return typeof value === "string" && VERSION_PATTERN.test(value);
}

/**
 * A version as text that sorts like the version: "2.10" is "000000002.000000010.000000000.000000000".
 * @param {string} version
 */
function versionKey(version) {
  const parts = version.split(".");
  return Array.from({ length: 4 }, (_, index) => String(Number(parts[index] || 0)).padStart(VERSION_PART_WIDTH, "0")).join(".");
}

/**
 * @typedef {object} BundleManifest
 * @property {string} version The bundle's version: the app's version and its build number, such as 2.4.0.37.
 * @property {string} sha256 The zip's SHA-256, lowercase hex.
 * @property {number} size The zip's size in bytes.
 * @property {string} minNativeVersion The oldest native app version the bundle runs on.
 * @property {string} maxNativeVersion The newest it runs on; "" for no upper bound.
 * @property {string} nativeFingerprint The native code the bundle expects: its Capacitor plugins and their versions.
 * @property {string} builtAt When it was built, ISO 8601.
 */

/**
 * The manifest with exactly its fields, checked; a missing or malformed field throws a TypeError naming it.
 * @param {unknown} value
 * @returns {Readonly<BundleManifest>}
 */
function readBundleManifest(value) {
  const source = value && typeof value === "object" ? /** @type {Record<string, unknown>} */ (value) : {};
  const field = (name, valid, description) => {
    if (!valid(source[name])) {
      throw new TypeError(`The bundle manifest's ${name} must be ${description}.`);
    }
    return source[name];
  };
  const maxNativeVersion = field("maxNativeVersion", (entry) => entry === undefined || entry === "" || isVersion(entry), "a dotted version or empty");
  return Object.freeze({
    version: String(field("version", isVersion, "a dotted version such as 2.4.0.37")),
    sha256: String(field("sha256", (entry) => typeof entry === "string" && SHA256_PATTERN.test(entry), "the zip's SHA-256 as lowercase hex")),
    size: Number(field("size", (entry) => Number.isSafeInteger(entry) && Number(entry) > 0, "the zip's size in bytes")),
    minNativeVersion: String(field("minNativeVersion", isVersion, "a dotted version")),
    maxNativeVersion: String(maxNativeVersion || ""),
    nativeFingerprint: String(field("nativeFingerprint", (entry) => typeof entry === "string" && entry.length <= 4000, "text of at most 4000 characters")),
    builtAt: String(field("builtAt", (entry) => typeof entry === "string" && !Number.isNaN(Date.parse(String(entry))), "an ISO 8601 time"))
  });
}

/**
 * The bytes a manifest's signature covers: its fields, in their fixed order, as JSON.
 * @param {BundleManifest} manifest
 */
function canonicalManifest(manifest) {
  const checked = readBundleManifest(manifest);
  return new TextEncoder().encode(JSON.stringify([
    checked.version,
    checked.sha256,
    checked.size,
    checked.minNativeVersion,
    checked.maxNativeVersion,
    checked.nativeFingerprint,
    checked.builtAt
  ]));
}

/** @param {string} text */
function base64Bytes(text) {
  const binary = atob(text);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

/**
 * Whether `signature` is the bundle key's signature of the manifest, checked with WebCrypto (the browser's, the phone
 * page's or Node's). A malformed manifest, key or signature is not a valid signature.
 * @param {{ manifest: BundleManifest, signature: string, publicKey: string, subtle?: SubtleCrypto }} options
 * @returns {Promise<boolean>}
 */
async function verifyBundleSignature({ manifest, signature, publicKey, subtle = globalThis.crypto.subtle }) {
  try {
    const key = await subtle.importKey("spki", base64Bytes(publicKey), SIGNING, false, ["verify"]);
    return await subtle.verify(SIGNATURE, key, base64Bytes(signature), canonicalManifest(manifest));
  } catch {
    return false;
  }
}

export { canonicalManifest, compareVersions, isVersion, readBundleManifest, verifyBundleSignature, versionKey };
