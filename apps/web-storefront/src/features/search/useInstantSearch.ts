/**
 * F1-002 — Hook reactivo de búsqueda instantánea con debounce, AbortController y fallback local cero-latencia.
 */

import type { FilterGroup } from "@eventos/ui";
import { useEffect, useMemo, useState } from "react";
import type { StorefrontEvent } from "../../data/catalog";
import {
  buildFilterGroupsWithCounts,
  fetchRemoteSearch,
  resolveSearchApiBaseUrl,
  searchStorefrontLocally,
  type RemoteSearchResponse,
  type StorefrontFetchLike,
  type StorefrontSearchEngine,
} from "./client";

export interface UseInstantSearchOptions {
  readonly events: readonly StorefrontEvent[];
  readonly query: string;
  readonly activeFilter: string;
  readonly apiBaseUrl?: string | null | undefined;
  readonly debounceMs?: number | undefined;
  readonly fetchImpl?: StorefrontFetchLike | undefined;
}

export interface UseInstantSearchResult {
  readonly events: readonly StorefrontEvent[];
  readonly filterGroups: readonly FilterGroup[];
  readonly total: number;
  readonly engine: StorefrontSearchEngine;
  readonly degraded: boolean;
  readonly isSearching: boolean;
}

interface RemoteSnapshot {
  readonly key: string;
  readonly response: RemoteSearchResponse;
}

export function useInstantSearch({
  events,
  query,
  activeFilter,
  apiBaseUrl,
  debounceMs = 120,
  fetchImpl,
}: UseInstantSearchOptions): UseInstantSearchResult {
  const resolvedBaseUrl = useMemo(() => resolveSearchApiBaseUrl(apiBaseUrl), [apiBaseUrl]);
  const localIndex = useMemo(() => new Map(events.map((ev) => [ev.id, ev])), [events]);

  const localResult = useMemo(
    () => searchStorefrontLocally(events, query, activeFilter),
    [activeFilter, events, query],
  );

  const searchKey = `${query.trim().toLowerCase()}|${activeFilter}`;
  const isFiltered = query.trim().length > 0 || activeFilter !== "all";
  const [remoteSnapshot, setRemoteSnapshot] = useState<RemoteSnapshot | null>(null);
  const [isSearching, setIsSearching] = useState(false);

  useEffect(() => {
    if (!resolvedBaseUrl || !isFiltered) {
      setIsSearching(false);
      return;
    }

    const controller = new AbortController();
    setIsSearching(true);

    const timer = setTimeout(() => {
      void fetchRemoteSearch(
        { q: query, filterId: activeFilter },
        { apiBaseUrl: resolvedBaseUrl, signal: controller.signal, fetchImpl },
      )
        .then((response) => {
          if (!controller.signal.aborted) {
            setRemoteSnapshot({ key: searchKey, response });
            setIsSearching(false);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setRemoteSnapshot(null);
            setIsSearching(false);
          }
        });
    }, debounceMs);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [activeFilter, debounceMs, fetchImpl, isFiltered, query, resolvedBaseUrl, searchKey]);

  const activeRemote =
    remoteSnapshot && remoteSnapshot.key === searchKey ? remoteSnapshot.response : null;

  const resolvedEvents = useMemo(() => {
    if (!activeRemote) return localResult.hits;
    const mapped: StorefrontEvent[] = [];
    for (const hitId of activeRemote.hitIds) {
      const existing = localIndex.get(hitId);
      if (existing) mapped.push(existing);
    }
    return mapped.length > 0 || activeRemote.total === 0 ? mapped : localResult.hits;
  }, [activeRemote, localIndex, localResult.hits]);

  const filterGroups = useMemo(
    () =>
      buildFilterGroupsWithCounts(
        localResult.queryMatchedEvents,
        activeRemote?.facets,
      ),
    [activeRemote, localResult.queryMatchedEvents],
  );

  return {
    events: resolvedEvents,
    filterGroups,
    total: activeRemote ? activeRemote.total : resolvedEvents.length,
    engine: activeRemote ? activeRemote.engine : "local_fallback",
    degraded: activeRemote ? activeRemote.degraded : true,
    isSearching,
  };
}
