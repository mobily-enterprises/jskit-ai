import { computed, unref } from "vue";
import { useInfiniteQuery, useQueryClient } from "@tanstack/vue-query";
import { asPlainObject } from "./support/scopeHelpers.js";
import { resolveEnabledRef } from "./support/refValueHelpers.js";
import { toQueryErrorMessage } from "./support/errorMessageHelpers.js";
import { mergeQueryMeta } from "./support/resourceLoadStateHelpers.js";

function defaultSelectItems(page) {
  return Array.isArray(page?.items) ? page.items : [];
}

function defaultGetNextPageParam(lastPage) {
  return lastPage?.nextCursor ?? null;
}

// The first page has no cursor.
const FIRST_PAGE_PARAM = null;

function normalizeQueryKeyValue(queryKey = null) {
  const resolved = unref(queryKey);
  if (Array.isArray(resolved)) {
    return resolved;
  }
  if (resolved === null || resolved === undefined || resolved === "") {
    return [];
  }

  return [resolved];
}

function trimInfinitePagesToFirst(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return data;
  }

  const sourcePages = Array.isArray(data.pages) ? data.pages : [];
  const sourcePageParams = Array.isArray(data.pageParams) ? data.pageParams : [];
  if (sourcePages.length < 2 && sourcePageParams.length < 2) {
    return data;
  }
  const pages = sourcePages.slice(0, 1);
  const pageParams = sourcePageParams.length > 0
    ? sourcePageParams.slice(0, 1)
    : pages.length > 0
      ? [null]
      : [];

  return {
    ...data,
    pages,
    pageParams
  };
}

/** @param {import("../types.js").PagedCollectionOptions} options */
function usePagedCollection({
  queryKey,
  enabled = true,
  initialPageParam = FIRST_PAGE_PARAM,
  queryFn,
  getNextPageParam = defaultGetNextPageParam,
  selectItems = defaultSelectItems,
  dedupeBy,
  queryOptions = null,
  fallbackLoadError = "jskit.http.list.loadFailed"
}) {
  const queryClient = useQueryClient();
  const queryEnabled = computed(() => resolveEnabledRef(enabled));
  const normalizedQueryKey = computed(() => normalizeQueryKeyValue(queryKey));

  const query = useInfiniteQuery({
    queryKey,
    initialPageParam,
    enabled: queryEnabled,
    queryFn,
    getNextPageParam: (lastPage, allPages, lastPageParam, allPageParams) =>
      getNextPageParam(lastPage, allPages, lastPageParam, allPageParams),
    ...mergeQueryMeta(asPlainObject(queryOptions), {
      jskit: {
        refreshOnPull: true
      }
    })
  });

  const pages = computed(() => {
    const pageList = query.data.value?.pages;
    return Array.isArray(pageList) ? pageList : [];
  });

  const items = computed(() => {
    const result = [];
    const seen = dedupeBy ? new Set() : null;

    for (const page of pages.value) {
      const pageItems = selectItems(page);
      if (!Array.isArray(pageItems)) {
        continue;
      }

      if (!seen) {
        result.push(...pageItems);
        continue;
      }

      for (const item of pageItems) {
        const key = dedupeBy(item);
        const normalizedKey = String(key ?? "").trim();
        if (!normalizedKey) {
          result.push(item);
          continue;
        }
        if (seen.has(normalizedKey)) {
          continue;
        }
        seen.add(normalizedKey);
        result.push(item);
      }
    }

    return result;
  });

  const isInitialLoading = computed(() => Boolean(query.isPending.value));
  const isFetching = computed(() => Boolean(query.isFetching.value));
  const isRefetching = computed(() => Boolean(isFetching.value && !isInitialLoading.value));
  const isLoading = computed(() => Boolean(isInitialLoading.value || isFetching.value));
  const isLoadingMore = computed(() => Boolean(query.isFetchingNextPage.value));
  const hasMore = computed(() => Boolean(query.hasNextPage.value));
  const loadError = computed(() => toQueryErrorMessage(query.error.value, fallbackLoadError, "jskit.http.list.loadFailed"));

  /**
   * A reload reads again every page shown. With `firstPageOnly` (a poll's), it reads only the first: the later pages
   * are dropped and `loadMore()` reads them again, because they follow cursors that a changed first page would leave
   * with records missing or repeated. A click handler's event, given as the options, reads every page.
   * @param {{ firstPageOnly?: boolean } | null} [options]
   */
  async function reload(options = null) {
    if (options?.firstPageOnly === true) {
      trimToFirstPage();
    }
    return query.refetch();
  }

  async function loadMore() {
    if (!hasMore.value || isLoadingMore.value) {
      return null;
    }

    return query.fetchNextPage();
  }

  function trimToFirstPage() {
    const key = normalizedQueryKey.value;
    if (key.length < 1) {
      return;
    }

    queryClient.setQueryData(key, (data) => trimInfinitePagesToFirst(data));
  }

  return {
    query,
    pages,
    items,
    isInitialLoading,
    isFetching,
    isRefetching,
    isLoading,
    isLoadingMore,
    hasMore,
    loadError,
    reload,
    loadMore,
    trimToFirstPage
  };
}

export {
  usePagedCollection,
  trimInfinitePagesToFirst
};
