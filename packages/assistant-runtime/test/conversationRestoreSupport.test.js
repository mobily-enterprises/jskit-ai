import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient } from "@tanstack/vue-query";

import { assistantConversationMessagesQueryKey } from "@jskit-ai/assistant-core/shared";
import {
  loadConversationTranscript,
  readNewestTranscriptChanges,
  resolveConversationRestorePolicy
} from "../src/client/support/conversationRestoreSupport.js";

test("conversation restore includes completed replies beyond the first transcript page", async () => {
  const requests = [];
  const pages = new Map([
    [1, {
      total: 201,
      totalPages: 2,
      entries: [
        { id: "199", role: "assistant", kind: "tool_result" },
        { id: "200", role: "user", kind: "chat", contentText: "What is happening today?" }
      ]
    }],
    [2, {
      total: 201,
      totalPages: 2,
      entries: [
        { id: "201", role: "assistant", kind: "chat", contentText: "There are 17 bookings today." }
      ]
    }]
  ]);

  const transcript = await loadConversationTranscript({
    async fetchPage(page, pageSize) {
      requests.push({ page, pageSize });
      return pages.get(page);
    }
  });

  assert.deepEqual(requests, [
    { page: 1, pageSize: 200 },
    { page: 2, pageSize: 200 }
  ]);
  assert.deepEqual(transcript.entries.map((entry) => entry.id), ["199", "200", "201"]);
  assert.equal(transcript.entries.at(-1).contentText, "There are 17 bookings today.");
  assert.equal(transcript.truncated, false);
});

test("conversation restore keeps the newest bounded transcript pages", async () => {
  const requests = [];
  const pages = new Map([
    [1, { total: 12, totalPages: 6, entries: [{ id: "1" }, { id: "2" }] }],
    [5, { total: 12, totalPages: 6, entries: [{ id: "9" }, { id: "10" }] }],
    [6, { total: 12, totalPages: 6, entries: [{ id: "11" }, { id: "12" }] }]
  ]);

  const transcript = await loadConversationTranscript({
    pageSize: 2,
    maxEntries: 4,
    async fetchPage(page) {
      requests.push(page);
      return pages.get(page);
    }
  });

  assert.deepEqual(requests, [1, 5, 6]);
  assert.deepEqual(transcript.entries.map((entry) => entry.id), ["9", "10", "11", "12"]);
  assert.equal(transcript.firstRestoredPage, 5);
  assert.equal(transcript.truncated, true);
});

test("conversation restore reuses every cached transcript page after remount", async () => {
  const backendRequests = [];
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: 60_000
      }
    }
  });
  const scope = { targetSurfaceId: "admin", workspaceId: "7" };
  const pages = new Map([
    [1, { total: 201, totalPages: 2, entries: [{ id: "200" }] }],
    [2, { total: 201, totalPages: 2, entries: [{ id: "201" }] }]
  ]);
  const fetchPage = (page, pageSize) => queryClient.fetchQuery({
    queryKey: assistantConversationMessagesQueryKey(scope, "41", { page, pageSize }),
    queryFn: async () => {
      backendRequests.push(page);
      return pages.get(page);
    },
    staleTime: 60_000
  });

  const firstRestore = await loadConversationTranscript({ fetchPage });
  const warmRestore = await loadConversationTranscript({ fetchPage });

  assert.deepEqual(firstRestore.entries.map((entry) => entry.id), ["200", "201"]);
  assert.deepEqual(warmRestore.entries.map((entry) => entry.id), ["200", "201"]);
  assert.deepEqual(backendRequests, [1, 2]);
});

test("conversation restore policy caps page and transcript sizes", () => {
  assert.deepEqual(resolveConversationRestorePolicy({
    pageSize: 100_000,
    maxEntries: 100_000
  }), {
    pageSize: 500,
    maxEntries: 5000
  });
});

// A server's messages route over `count` stored entries: it answers a page past the last with the last page, as
// transcriptService does, and records each page read.
function messagesRoute(count, { role = index => (index % 2 ? "assistant" : "user") } = {}) {
  const entries = Array.from({ length: count }, (_, index) => ({ id: String(index + 1), role: role(index), kind: "chat" }));
  const reads = [];
  return { entries, reads, async fetchPage(page, pageSize) {
    const totalPages = Math.max(1, Math.ceil(entries.length / pageSize));
    const served = Math.min(page, totalPages);
    reads.push(served);
    return { page: served, totalPages, entries: entries.slice((served - 1) * pageSize, served * pageSize) };
  } };
}

test("a change to an open conversation reads its newest page, the same at 3 entries and at 5,000", async () => {
  for (const size of [3, 5000]) {
    const route = messagesRoute(size);
    const shown = route.entries.slice(0, -2);
    route.entries.length = size; // two entries arrived after the browser last read
    const merged = await readNewestTranscriptChanges({ entries: shown, fetchPage: route.fetchPage, pageSize: 200, maxEntries: 2000 });
    assert.equal(route.reads.length, 1, `${size} entries: one page read`);
    assert.deepEqual(merged.map(entry => entry.id), route.entries.slice(-Math.min(size, 2000)).map(entry => entry.id));
  }
});

test("a newest page that starts inside a turn also reads the page before it, so that turn's first message is current", async () => {
  // 401 entries: the newest page holds entry 401 alone, an answer whose turn began on the page before.
  const route = messagesRoute(401, { role: index => (index === 399 ? "user" : index === 400 ? "assistant" : "assistant") });
  const merged = await readNewestTranscriptChanges({ entries: route.entries.slice(0, 399), fetchPage: route.fetchPage, pageSize: 200,
    maxEntries: 2000 });
  assert.deepEqual(route.reads, [3, 2]);
  assert.deepEqual(merged.map(entry => entry.id), route.entries.map(entry => entry.id));
});

test("when more changed than the pages read hold, it asks for the whole window instead of guessing", async () => {
  const route = messagesRoute(1000);
  assert.equal(await readNewestTranscriptChanges({ entries: route.entries.slice(0, 100), fetchPage: route.fetchPage, pageSize: 200,
    maxEntries: 2000 }), null);
});
