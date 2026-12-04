import { MAX_MESSAGE_PAGE_SIZE } from "@jskit-ai/assistant-core/shared";

const DEFAULT_RESTORE_MESSAGES_PAGE_SIZE = 200;
const DEFAULT_RESTORE_MESSAGES_MAX_ENTRIES = 2000;
const MAX_RESTORE_MESSAGES_MAX_ENTRIES = 5000;

function normalizeBoundedPositiveInteger(value, fallback, maximum) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return fallback;
  }

  return Math.min(parsed, maximum);
}

function normalizeTotalPages(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 1;
}

/**
 * The page size and entry bound a conversation restore uses, from the application's configuration.
 * @param {{ pageSize?: unknown, maxEntries?: unknown }} [configured]
 */
function resolveConversationRestorePolicy({ pageSize, maxEntries } = {}) {
  return Object.freeze({
    pageSize: normalizeBoundedPositiveInteger(
      pageSize,
      DEFAULT_RESTORE_MESSAGES_PAGE_SIZE,
      MAX_MESSAGE_PAGE_SIZE
    ),
    maxEntries: normalizeBoundedPositiveInteger(
      maxEntries,
      DEFAULT_RESTORE_MESSAGES_MAX_ENTRIES,
      MAX_RESTORE_MESSAGES_MAX_ENTRIES
    )
  });
}

/**
 * Loads the newest transcript pages of a conversation, up to the restore policy's bound.
 * @param {{
 *   fetchPage: (page: number, pageSize: number) => Promise<{ totalPages?: number, entries?: object[] }>,
 *   pageSize?: number,
 *   maxEntries?: number
 * }} options
 */
async function loadConversationTranscript({
  fetchPage,
  pageSize = DEFAULT_RESTORE_MESSAGES_PAGE_SIZE,
  maxEntries = DEFAULT_RESTORE_MESSAGES_MAX_ENTRIES
}) {
  const restorePolicy = resolveConversationRestorePolicy({ pageSize, maxEntries });
  const normalizedPageSize = restorePolicy.pageSize;
  const normalizedMaxEntries = restorePolicy.maxEntries;
  const firstResponse = await fetchPage(1, normalizedPageSize);
  const totalPages = normalizeTotalPages(firstResponse?.totalPages);
  const restoredPageCount = Math.max(1, Math.ceil(normalizedMaxEntries / normalizedPageSize));
  const firstRestoredPage = Math.max(1, totalPages - restoredPageCount + 1);
  const entries = firstRestoredPage === 1 && Array.isArray(firstResponse?.entries)
    ? [...firstResponse.entries]
    : [];

  for (let page = Math.max(2, firstRestoredPage); page <= totalPages; page += 1) {
    const response = await fetchPage(page, normalizedPageSize);
    if (Array.isArray(response?.entries)) {
      entries.push(...response.entries);
    }
  }

  return Object.freeze({
    entries: Object.freeze(entries.slice(-normalizedMaxEntries)),
    firstRestoredPage,
    pageSize: normalizedPageSize,
    totalPages,
    truncated: firstRestoredPage > 1
  });
}

// The messages route answers a page past the last with the last one (transcriptService), so this names the newest.
const NEWEST_PAGE = Number.MAX_SAFE_INTEGER;

/**
 * The entries a browser shows after its open conversation changed, read with one or two pages whatever the
 * conversation holds: the newest page, and the page before it when the newest starts inside a turn (so that turn's
 * first message, which carries its status, is current), replacing what `entries` holds from that point on. Null when
 * more changed than those pages hold, or the browser holds none of them: then read the whole window again
 * (loadConversationTranscript).
 * @param {{
 *   entries: object[],
 *   fetchPage: (page: number, pageSize: number) => Promise<{ page?: number, totalPages?: number, entries?: object[] }>,
 *   pageSize?: number,
 *   maxEntries?: number
 * }} options
 */
async function readNewestTranscriptChanges({ entries, fetchPage, pageSize, maxEntries }) {
  const policy = resolveConversationRestorePolicy({ pageSize, maxEntries });
  const newest = await fetchPage(NEWEST_PAGE, policy.pageSize);
  let read = Array.isArray(newest?.entries) ? newest.entries : [];
  const newestPage = normalizeTotalPages(newest?.page ?? newest?.totalPages);
  if (newestPage > 1 && read[0]?.role !== "user") {
    const before = await fetchPage(newestPage - 1, policy.pageSize);
    read = [...(Array.isArray(before?.entries) ? before.entries : []), ...read];
    if (newestPage === 2) return read.slice(-policy.maxEntries);
  } else if (newestPage === 1) {
    return read.slice(-policy.maxEntries);
  }
  const firstReadId = String(read[0]?.id ?? "");
  const kept = entries.findIndex(entry => String(entry?.id ?? "") === firstReadId);
  if (!firstReadId || kept < 0) return null;
  return [...entries.slice(0, kept), ...read].slice(-policy.maxEntries);
}

export {
  loadConversationTranscript,
  readNewestTranscriptChanges,
  resolveConversationRestorePolicy
};
