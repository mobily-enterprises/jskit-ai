import { createHash } from "node:crypto";
import { AwsClient } from "aws4fetch";

const STORAGE_S3_PREFIX_ENV_KEY = "JSKIT_STORAGE_S3_PREFIX";
// A part a URL resolves away, written plainly or percent-encoded: it would take a key outside the prefix.
const DOT_SEGMENT_PATTERN = /^(?:\.|%2e){1,2}$/iu;
const XML_ENTITIES = Object.freeze({ amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" });
// The most keys S3 takes in one DeleteObjects request, as many as one listing page holds.
const DELETE_BATCH_SIZE = 1000;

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

function escapeXml(value) {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

function unescapeXml(value) {
  return value.replace(/&(amp|lt|gt|quot|apos);/gu, (entity, name) => XML_ENTITIES[name]);
}

function firstMatch(xml, element) {
  const match = new RegExp(`<${element}>([\\s\\S]*?)</${element}>`, "u").exec(xml);
  return match ? unescapeXml(match[1]) : "";
}

/**
 * Every key in the bucket under `keyPrefix`, read page by page with ListObjectsV2: S3 answers at most 1,000 keys a
 * request, so each next page is asked for with the previous one's `NextContinuationToken` until `IsTruncated` is false.
 * @param {{ fetch: (url: string) => Promise<Response> }} client
 * @param {string} bucketUrl
 * @param {string} keyPrefix
 */
async function listAllKeys(client, bucketUrl, keyPrefix) {
  const keys = [];
  let token = "";
  do {
    const url =
      `${bucketUrl}?list-type=2&prefix=${encodeURIComponent(keyPrefix)}` +
      (token ? `&continuation-token=${encodeURIComponent(token)}` : "");
    const response = await client.fetch(url);
    if (!response.ok) {
      throw new Error(`[unstorage] [s3] [GET] ${url}: ${response.status} ${response.statusText} ${await response.text()}`);
    }
    const xml = await response.text();
    for (const [, key] of xml.matchAll(/<Contents[^>]*>[\s\S]*?<Key>([\s\S]+?)<\/Key>[\s\S]*?<\/Contents>/gu)) {
      keys.push(unescapeXml(key));
    }
    const truncated = firstMatch(xml, "IsTruncated") === "true";
    const next = truncated ? firstMatch(xml, "NextContinuationToken") : "";
    if (truncated && !next) {
      throw new Error(`[unstorage] [s3] [GET] ${url}: the listing is truncated and gives no NextContinuationToken.`);
    }
    token = next;
  } while (token);
  return keys;
}

/**
 * Deletes `keys` (whole object keys, at most 1,000) in one DeleteObjects request, as S3 asks: with the body's SHA-256
 * checksum, and quiet, so the answer lists only the keys S3 could not delete, which it answers, each with S3's code.
 * @param {{ fetch: (url: string, init?: RequestInit) => Promise<Response> }} client
 * @param {string} bucketUrl
 * @param {string[]} keys
 */
async function deleteKeys(client, bucketUrl, keys) {
  const body = `<Delete><Quiet>true</Quiet>${keys.map((key) => `<Object><Key>${escapeXml(key)}</Key></Object>`).join("")}</Delete>`;
  const checksum = createHash("sha256").update(body).digest("base64");
  const url = `${bucketUrl}?delete`;
  const response = await client.fetch(url, { method: "POST", headers: { "x-amz-checksum-sha256": checksum }, body });
  const xml = await response.text();
  if (!response.ok) {
    throw new Error(`[unstorage] [s3] [POST] ${url}: ${response.status} ${response.statusText} ${xml}`);
  }
  return [...xml.matchAll(/<Error>([\s\S]*?)<\/Error>/gu)].map(([, error]) => {
    return `${firstMatch(error, "Key")} (${firstMatch(error, "Code")})`;
  });
}

/**
 * unstorage's s3 driver, with every key under `prefix` when it is set, for a bucket JSKIT shares with another
 * application. With a prefix, reads, writes and deletes go to `<prefix><key>`, and a key with a "." or ".." part
 * refuses before any request, since the URL would resolve it outside the prefix. The driver's own listing reads only
 * the first 1,000 objects of the whole bucket, whatever base is asked for, so `getKeys` and `clear` list here instead,
 * signed with the same credentials: with S3's `prefix` parameter, every page of ListObjectsV2, and with the prefix
 * taken off; `clear` then deletes what it listed, 1,000 keys a DeleteObjects request.
 * @param {ReturnType<typeof import("unstorage/drivers/s3").default>} driver
 * @param {{ prefix?: string, endpoint: string, bucket: string, region: string, accessKeyId: string, secretAccessKey: string }} options
 */
function prefixS3Driver(driver, { prefix = "", endpoint, bucket, region, accessKeyId, secretAccessKey }) {
  const client = new AwsClient({ service: "s3", accessKeyId, secretAccessKey, region });
  const bucketUrl = `${endpoint.replace(/\/$/u, "")}/${bucket}`;

  const prefixed = (key) => {
    const value = String(key || "");
    if (prefix && hasDotSegment(value)) {
      throw new Error(
        `${STORAGE_S3_PREFIX_ENV_KEY} keeps every key under "${prefix}", and the key "${value}" has a "." or ".." ` +
          "part, which would reach outside it."
      );
    }
    return `${prefix}${value.replace(/[:\\]/gu, "/")}`;
  };

  async function listKeys(base) {
    const keys = await listAllKeys(client, bucketUrl, prefixed(base));
    return keys.filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
  }

  const listing = {
    getKeys: (base) => listKeys(base),
    // Every batch is sent, then the keys S3 did not delete refuse together, by name.
    async clear(base) {
      const keys = await listAllKeys(client, bucketUrl, prefixed(base));
      const failed = [];
      for (let start = 0; start < keys.length; start += DELETE_BATCH_SIZE) {
        failed.push(...(await deleteKeys(client, bucketUrl, keys.slice(start, start + DELETE_BATCH_SIZE))));
      }
      if (failed.length > 0) {
        throw new Error(`[unstorage] [s3] [POST] ${bucketUrl}?delete: S3 did not delete ${failed.join(", ")}.`);
      }
    }
  };
  if (!prefix) {
    return { ...driver, ...listing };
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
    ...listing
  };
  return prefixedDriver;
}

export { STORAGE_S3_PREFIX_ENV_KEY, normalizeS3Prefix, prefixS3Driver };
