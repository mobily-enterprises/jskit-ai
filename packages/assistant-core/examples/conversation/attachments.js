import { randomUUID } from "node:crypto";

// Single-user, in-memory example. Hosted applications authorize the owner on
// upload, resolution, download and deletion, and retain accepted files.
const files = new Map();
export const maxFileBytes = 2_000_000;
const imageMediaTypes = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const acceptedMediaTypes = new Set(["text/plain", "text/markdown", "text/csv", "application/json", ...imageMediaTypes]);
export async function upload(request) {
  const fileName = decodeURIComponent(request.headers["x-file-name"] || "attachment");
  const mediaType = String(request.headers["x-file-type"] || "text/plain").toLowerCase();
  // The client names the type, so only types that cannot run as a page or a script are accepted.
  if (!acceptedMediaTypes.has(mediaType)) {
    throw new Error("This example accepts plain text, Markdown, CSV, JSON, PNG, JPEG, WebP and GIF files.");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxFileBytes) throw new Error("Files must be at most 2 MB.");
    chunks.push(chunk);
  }
  const attachmentId = randomUUID();
  const receipt = { attachmentId, fileName: fileName.slice(0, 200), size };
  files.set(attachmentId, { receipt, mediaType, data: Buffer.concat(chunks), accepted: false });
  return receipt;
}
export function resolveFiles(ids = []) {
  if (!Array.isArray(ids) || ids.length > 10) throw new Error("Invalid attachments.");
  return ids.map(id => {
    const file = files.get(id);
    if (!file) throw new Error("An attached file is unavailable. Please attach it again.");
    return file;
  });
}
export function contentFor(file) {
  return file.mediaType.startsWith("image/")
    ? { type: "image", image: file.data, mediaType: file.mediaType }
    : { type: "text", text: `File: ${file.receipt.fileName}\n${file.data.toString("utf8")}` };
}
export function acceptFiles(selected) { for (const file of selected) file.accepted = true; }
export function removeFile(id) { if (!files.get(id)?.accepted) files.delete(id); }
export function download(response, id) {
  const [file] = resolveFiles([id]);
  // Every file that is not an image is served as plain text, so the app's origin never renders uploaded bytes as a page.
  const contentType = imageMediaTypes.has(file.mediaType) ? file.mediaType : "text/plain; charset=utf-8";
  response.writeHead(200, { "Content-Type": contentType, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(file.receipt.fileName)}` });
  response.end(file.data);
}
