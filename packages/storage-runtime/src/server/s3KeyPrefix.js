import { AwsClient } from "aws4fetch";

const STORAGE_S3_PREFIX_ENV_KEY = "JSKIT_STORAGE_S3_PREFIX";
// A part a URL resolves away, written plainly or percent-encoded: it would take a key outside the prefix.
const DOT_SEGMENT_PATTERN = /^(?:\.|%2e){1,2}$/iu;
const XML_ENTITIES = Object.freeze({ amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" });

function hasDotSegment(value) {
  return value.split(/[:/\\]/u).some((part) => DOT_SEGMENT_PATTERN.test(part));
}

/**
 * The prefix JSKIT_STORAGE_S3_PREFIX names, as `<prefix>/`: no leading slash and exactly one trailing one; "" when it
 * is unset or only slashes. A "." or ".." part refuses, as it would reach outside the prefix.
 * @param {string | undefined} value
 */
function normalizeS3Prefix(value) {
  const raw = String(value || "").trim();
  const parts = raw.split(/[/\\]+/u).filter(Boolean);
  if (parts.some((part) => DOT_SEGMENT_PATTERN.test(part))) {
    throw new Error(
      `${STORAGE_S3_PREFIX_ENV_KEY} is "${raw}": its parts cannot be "." or "..". Set it to a folder name such as jskit.`
    );
  }
  return parts.length > 0 ? `${parts.join("/")}/` : "";
}

function unescapeXml(value) {
  return value.replace(/&(amp|lt|gt|quot|apos);/gu, (entity, name) => XML_ENTITIES[name]);
}

/**
 * unstorage's s3 driver with every key under `prefix`, for a bucket JSKIT shares with another application. Reads,
 * writes and deletes go to `<prefix><key>`, and a key with a "." or ".." part refuses before any request, since the
 * URL would resolve it outside the prefix. The driver's own listing asks for the whole bucket, so `getKeys` and
 * `clear` list with S3's `prefix` parameter instead, signed with the same credentials, and see only the prefix's
 * objects, with the prefix taken off; like the driver, one listing reads at most 1,000 objects.
 * @param {ReturnType<typeof import("unstorage/drivers/s3").default>} driver
 * @param {{ prefix: string, endpoint: string, bucket: string, region: string, accessKeyId: string, secretAccessKey: string }} options
 */
function prefixS3Driver(driver, { prefix, endpoint, bucket, region, accessKeyId, secretAccessKey }) {
  const client = new AwsClient({ service: "s3", accessKeyId, secretAccessKey, region });
  const bucketUrl = `${endpoint.replace(/\/$/u, "")}/${bucket}`;

  const prefixed = (key) => {
    const value = String(key || "");
    if (hasDotSegment(value)) {
      throw new Error(
        `${STORAGE_S3_PREFIX_ENV_KEY} keeps every key under "${prefix}", and the key "${value}" has a "." or ".." ` +
          "part, which would reach outside it."
      );
    }
    return `${prefix}${value.replace(/[:\\]/gu, "/")}`;
  };

  async function listKeys(base) {
    const url = `${bucketUrl}?prefix=${encodeURIComponent(prefixed(base))}`;
    const response = await client.fetch(url);
    if (!response.ok) {
      throw new Error(`[unstorage] [s3] [GET] ${url}: ${response.status} ${response.statusText} ${await response.text()}`);
    }
    const xml = await response.text();
    return [...xml.matchAll(/<Contents[^>]*>[\s\S]*?<Key>([\s\S]+?)<\/Key>[\s\S]*?<\/Contents>/gu)]
      .map(([, key]) => unescapeXml(key))
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length));
  }

  // unstorage's Driver interface, whose method names these are: setItem and setItemRaw store objects, not slots.
  const prefixedDriver = {
    ...driver,
    options: { ...driver.options, prefix },
    getItem: async (key, options) => driver.getItem(prefixed(key), options),
    getItemRaw: async (key, options) => driver.getItemRaw(prefixed(key), options),
    setItem: async (key, value, options) => driver.setItem(prefixed(key), value, options),
    setItemRaw: async (key, value, options) => driver.setItemRaw(prefixed(key), value, options),
    getMeta: async (key, options) => driver.getMeta(prefixed(key), options),
    hasItem: async (key, options) => driver.hasItem(prefixed(key), options),
    removeItem: async (key, options) => driver.removeItem(prefixed(key), options),
    getKeys: (base) => listKeys(base),
    async clear(base) {
      const keys = await listKeys(base);
      await Promise.all(keys.map((key) => driver.removeItem(prefixed(key))));
    }
  };
  return prefixedDriver;
}

export { STORAGE_S3_PREFIX_ENV_KEY, normalizeS3Prefix, prefixS3Driver };
