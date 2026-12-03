import { useQuery, type QueryClient } from "@tanstack/react-query";
import {
  searchCafes,
  fetchCafeDetail,
  searchCafesCount,
  fetchAllCafesForSearch,
  cafeDetailPlaceholder,
  type SearchParams,
} from "@/lib/api";
import { indexCafes, type IndexedCafe, type RawCafe } from "@/lib/cafeFilter";
import type { CafeDetail } from "@/types/cafe";

const ALL_CAFES_CACHE_KEY = "cp:all_cafes:v1";
/** Corpus is considered fresh for 30 min; older cache is still painted instantly, then revalidated. */
const ALL_CAFES_STALE_MS = 1000 * 60 * 30;
export const ALL_CAFES_QUERY_KEY = ["cafes", "all-for-search"] as const;

// ---------------------------------------------------------------------------
// Module-level memo: localStorage is parsed ONCE per page load, and the index is
// built ONCE per data array reference — no matter how many components call
// useAllCafes().
// ---------------------------------------------------------------------------
type CorpusCache = { savedAt: number; data: RawCafe[] };
let corpusCacheRead = false;
let corpusCache: CorpusCache | null = null;

function readLocalCorpusCache(): CorpusCache | null {
  if (corpusCacheRead) return corpusCache;
  corpusCacheRead = true;
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(ALL_CAFES_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CorpusCache;
    if (!parsed || typeof parsed.savedAt !== "number" || !Array.isArray(parsed.data)) return null;
    // Stale-while-revalidate: never discard old cache — paint it, refetch in background.
    corpusCache = parsed;
    return corpusCache;
  } catch {
    return null;
  }
}

function writeLocalCorpusCache(data: RawCafe[]) {
  if (typeof window === "undefined") return;
  try {
    const entry = { savedAt: Date.now(), data };
    window.localStorage.setItem(ALL_CAFES_CACHE_KEY, JSON.stringify(entry));
    corpusCache = entry;
  } catch {
    // 配額滿就略過，不影響搜尋功能
  }
}

let indexedFor: RawCafe[] | null = null;
let indexedData: IndexedCafe[] = [];
const EMPTY: IndexedCafe[] = [];

function getIndexed(rows: RawCafe[] | undefined): IndexedCafe[] {
  if (!rows) return EMPTY;
  if (rows !== indexedFor) {
    indexedFor = rows;
    indexedData = indexCafes(rows);
  }
  return indexedData;
}

/** slug / id → corpus row, rebuilt only when the corpus array changes. */
let lookupFor: RawCafe[] | null = null;
let lookup = new Map<string, RawCafe>();
function findCorpusRow(rows: RawCafe[] | undefined, ident: string): RawCafe | undefined {
  if (!rows) return undefined;
  if (rows !== lookupFor) {
    lookupFor = rows;
    lookup = new Map();
    for (const r of rows) {
      lookup.set(r.id, r);
      if (r.slug) lookup.set(r.slug, r);
    }
  }
  return lookup.get(ident);
}

async function fetchCorpus(): Promise<RawCafe[]> {
  const rows = await fetchAllCafesForSearch();
  writeLocalCorpusCache(rows);
  return rows;
}

/**
 * 取得全量咖啡廳資料 + 預先索引化（normalize 後的字串）給本地搜尋用。
 * 一律先用 localStorage 當 initialData（不論多舊）→ 列表零延遲渲染；
 * initialDataUpdatedAt = savedAt 讓 TanStack Query 判斷是否需要背景重抓。
 */
export function useAllCafes(): {
  data: IndexedCafe[];
  isLoading: boolean;
  isError: boolean;
} {
  const cached = readLocalCorpusCache();

  const query = useQuery({
    queryKey: ALL_CAFES_QUERY_KEY,
    queryFn: fetchCorpus,
    staleTime: ALL_CAFES_STALE_MS,
    initialData: cached?.data,
    initialDataUpdatedAt: cached?.savedAt,
  });

  const indexed = getIndexed(query.data);

  return {
    data: indexed,
    isLoading: query.isLoading && indexed.length === 0,
    isError: query.isError && indexed.length === 0,
  };
}

export function useCafeSearch(params: SearchParams) {
  return useQuery({
    queryKey: ["cafes", "search", params],
    queryFn: () => searchCafes(params),
    staleTime: 60_000,
  });
}

const CAFE_DETAIL_STALE_MS = 5 * 60 * 1000;

function cafeDetailQueryOptions(ident: string) {
  return {
    queryKey: ["cafe", ident] as const,
    queryFn: () => fetchCafeDetail(ident),
    staleTime: CAFE_DETAIL_STALE_MS,
  };
}

/** Warm the detail cache on hover / touchstart so the click usually hits cache. */
export function prefetchCafeDetail(qc: QueryClient, ident: string | null | undefined) {
  if (!ident) return;
  void qc.prefetchQuery(cafeDetailQueryOptions(ident));
}

export function useCafeDetail(id: string | null | undefined) {
  return useQuery<CafeDetail | null>({
    ...cafeDetailQueryOptions(id ?? ""),
    enabled: !!id,
    // 0ms paint: 用 corpus 裡已有的那一列先畫,完整 RPC 回來再替換。
    // 不用 keepPreviousData —— 切到另一間店時不能顯示上一間的內容。
    placeholderData: () => {
      if (!id) return undefined;
      const row = findCorpusRow(readCorpusFromMemory(), id);
      return row ? cafeDetailPlaceholder(row) : undefined;
    },
  });
}

/** Latest corpus rows known to this module (from network or localStorage). */
function readCorpusFromMemory(): RawCafe[] | undefined {
  return indexedFor ?? corpusCache?.data ?? readLocalCorpusCache()?.data;
}

export function useCafeSearchCount(params: {
  tags?: string[];
  tags_or?: string[];
  lng?: number | null;
  lat?: number | null;
  radius_m?: number;
  open_at?: string | null;
  q?: string | null;
}) {
  return useQuery({
    queryKey: ["cafes", "count", params],
    queryFn: () => searchCafesCount(params),
    staleTime: 30_000,
  });
}
