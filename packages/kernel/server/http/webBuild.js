import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";

/** @typedef {import("fastify").FastifyReply} FastifyReply */

// Vite names each built file under assets/ after its content (`index-BxY3kz9a.js`), so a browser may keep one for good:
// a new build references new names. Every other file of the build, and the page shell, is revalidated on each load.
const HASHED_ASSET = /^assets\/(?:.+\/)?[^/]+-[\w-]{8}\.[a-z0-9]+$/u;
const KEPT_FOR_GOOD = Object.freeze({ maxAge: 365 * 24 * 60 * 60 * 1000, immutable: true });
const KEPT_FOR_GOOD_HEADER = "public, max-age=31536000, immutable";
const PAGE_CACHE_CONTROL = "no-cache";
// The built files a compressor shrinks, by extension, with the type each is sent as; images, fonts and media are
// compressed already.
const COMPRESSIBLE_TYPES = Object.freeze({
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".xml": "application/xml; charset=utf-8"
});
// Under this size a compressed file saves less than its encoding costs.
const MIN_COMPRESSED_BYTES = 1024;
// Each file is compressed once per process, when it is first asked for, so the first browser waits on it: brotli's
// quality 5 compresses a large bundle in tens of milliseconds, within a few percent of its slowest setting's size.
const COMPRESSORS = Object.freeze({
  br: (content) => promisify(brotliCompress)(content, {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: 5,
      [zlibConstants.BROTLI_PARAM_SIZE_HINT]: content.length
    }
  }),
  gzip: (content) => promisify(gzip)(content, { level: 6 })
});

/**
 * The encoding to send to a browser whose Accept-Encoding is `header`: brotli, else gzip, else none.
 * @param {string | string[] | undefined} header
 * @returns {"br" | "gzip" | ""}
 */
function acceptedEncoding(header) {
  const weights = new Map();
  for (const entry of String(header || "").toLowerCase().split(",")) {
    const [name, ...parameters] = entry.split(";").map((part) => part.trim());
    const quality = parameters.find((parameter) => parameter.startsWith("q="));
    if (name) weights.set(name, quality ? Number(quality.slice(2)) : 1);
  }
  const accepts = (name) => (weights.get(name) ?? weights.get("*") ?? 0) > 0;
  if (accepts("br")) return "br";
  return accepts("gzip") ? "gzip" : "";
}

/**
 * How the server sends its web build, the files Vite left in `distRoot` (the app's dist/, which the app registers
 * @fastify/static on, so reply.sendFile() sends its files), so browsers keep what they may and fetch only what changed:
 * - `sendFile(reply, relativePath)` sends a file of the build. A content-hashed file under assets/ is kept for good
 *   (`Cache-Control: public, max-age=31536000, immutable`), and a hashed script, stylesheet or other text is sent
 *   compressed with brotli or gzip, whichever the browser accepts, each compressed once per process; any other file is
 *   revalidated on each load.
 * - `sendDocument(reply, document)` sends the page shell, dist/index.html's text, with `Cache-Control: no-cache`, so
 *   every load asks whether a new build replaced it.
 * The app checks that `relativePath` is a file of the build first; one outside `distRoot` is never read here.
 * @param {{ distRoot: string }} options
 */
function createWebBuildResponses({ distRoot }) {
  const root = path.resolve(distRoot);
  // Each compressed file by encoding and path, or null for a file sent as it is; a file that could not be read is
  // not kept, so reply.sendFile() answers for it each time.
  const compressedFiles = new Map();

  function compressedFile(relativePath, encoding) {
    const key = `${encoding}:${relativePath}`;
    if (!compressedFiles.has(key)) {
      const compressing = readFile(path.join(root, relativePath)).then(async (content) => {
        if (content.length < MIN_COMPRESSED_BYTES) return null;
        const compressed = await COMPRESSORS[encoding](content);
        return compressed.length < content.length ? compressed : null;
      });
      compressedFiles.set(key, compressing);
      compressing.catch(() => compressedFiles.delete(key));
    }
    return compressedFiles.get(key).catch(() => null);
  }

  /**
   * @param {FastifyReply} reply
   * @param {string} relativePath
   */
  async function sendFile(reply, relativePath) {
    if (!HASHED_ASSET.test(relativePath)) return reply.sendFile(relativePath);
    const type = COMPRESSIBLE_TYPES[path.extname(relativePath)];
    const file = path.resolve(root, relativePath);
    if (!type || !file.startsWith(`${root}${path.sep}`)) return reply.sendFile(relativePath, KEPT_FOR_GOOD);
    // Whether the answer is compressed depends on the browser's Accept-Encoding, which a shared cache must know.
    const vary = reply.getHeader("vary");
    reply.header("vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding");
    const encoding = acceptedEncoding(reply.request.headers["accept-encoding"]);
    const compressed = encoding ? await compressedFile(relativePath, encoding) : null;
    if (!compressed) return reply.sendFile(relativePath, KEPT_FOR_GOOD);
    return reply
      .header("cache-control", KEPT_FOR_GOOD_HEADER)
      .header("content-encoding", encoding)
      .type(type)
      .send(compressed);
  }

  /**
   * @param {FastifyReply} reply
   * @param {string} document
   */
  function sendDocument(reply, document) {
    return reply.header("cache-control", PAGE_CACHE_CONTROL).type("text/html; charset=utf-8").send(document);
  }

  return Object.freeze({
    sendFile,
    sendDocument
  });
}

export { createWebBuildResponses };
