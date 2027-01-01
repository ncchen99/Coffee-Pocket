import { supabase } from "./supabase";
import { toQueryPinyinAsync } from "./pinyinLazy";
import { filterKeysToDbAnd, filterKeysToDbOr, dbTagLabel, dbKeysToFilter } from "@/data/tagMapping";

/**
 * 將使用者輸入轉成「無聲調拼音」字串，用來和後端 `cafes.name_pinyin` 做 ILIKE 比對。
 * pinyin-pro 只在查詢含中文時才動態載入，不進入首屏 bundle。
 */
const toQueryPinyin = toQueryPinyinAsync;
import type {
  CafeCard,
  CafeDetail,
  Pocket,
  PocketItem,
  UserStats,
  Contribution,
  UserPreferences,
  TagDetail,
  TagWithConfidence,
  PlatformTagKey,
} from "@/types/cafe";

// ===========================================================================
// Semantic prompt parsing (LLM → filter tags)
// ===========================================================================

export interface ParsedPrompt {
  /** Frontend short keys for hard (AND) filters. */
  tags: string[];
  /** DB tag_keys for hard (AND) filters, as returned by the LLM. */
  db_tags: string[];
  /** Frontend short keys for soft (OR bonus) filters — affect ranking only, never exclude. */
  soft_tags: string[];
  /** DB tag_keys for soft (OR bonus) filters. */
  db_soft_tags: string[];
  rationale: string;
  open_at: string | null;
  distance_km: number | null;
}

export async function parsePrompt(query: string): Promise<ParsedPrompt> {
  const q = query.trim();
  if (!q) return { tags: [], db_tags: [], soft_tags: [], db_soft_tags: [], rationale: "", open_at: null, distance_km: null };

  const { data, error } = await supabase.functions.invoke("parse-prompt", {
    body: {
      query: q,
      current_time: new Date().toISOString()
    },
  });
  if (error) throw error;
  const dbHardTags: string[] = Array.isArray(data?.hard_tags) ? data.hard_tags :
    (Array.isArray(data?.tags) ? data.tags : []); // backward-compat
  const dbSoftTags: string[] = Array.isArray(data?.soft_tags) ? data.soft_tags : [];
  return {
    db_tags: dbHardTags,
    tags: dbKeysToFilter(dbHardTags),
    db_soft_tags: dbSoftTags,
    soft_tags: dbKeysToFilter(dbSoftTags),
    rationale: typeof data?.rationale === "string" ? data.rationale : "",
    open_at: typeof data?.open_at === "string" ? data.open_at : null,
    distance_km: typeof data?.distance_km === "number" ? data.distance_km : null,
  };
}

// ===========================================================================
// Add Cafe — Place search (Supabase Edge Function) + recommendation insert
// ===========================================================================

export interface PlaceSearchResult {
  place_id: string;
  name: string;
  address: string | null;
  lat: number;
  lng: number;
  google_maps_url: string | null;
  /** 後端比對 cafes 表後標記;true = 已經在 DB 裡。 */
  already_exists: boolean;
}

/**
 * 用 `search-places` Edge Function 找店家。原本是打自架 FastAPI,改成 Edge
 * Function 後 VM 就完全不用開。Function 內部會呼叫 Google Places + 查 cafes 表。
 */
export async function searchPlaces(query: string): Promise<PlaceSearchResult[]> {
  const q = query.trim();
  if (!q) return [];
  const { data, error } = await supabase.functions.invoke("search-places", {
    body: { query: q },
  });
  if (error) throw error;
  return (data?.results ?? []) as PlaceSearchResult[];
}

/**
 * 把使用者選到的店家寫進 `cafe_recommendations`。
 *
 * 為什麼不直接觸發 pipeline:
 *   pipeline 跑一次要花幾分鐘 + Playwright + LLM 費用,任何登入使用者都能觸發
 *   會被濫用。改成「使用者只是推薦」,後續由站長跑 `import_recommendations`
 *   腳本批次匯入。
 *
 * 已存在判斷:呼叫端在 `searchPlaces` 已拿到 `already_exists`,不再重打 DB。
 * 重複推薦同店家(同使用者)會踩 unique index,以 `recommend_existed=true` 回傳。
 */
export type RecommendResult =
  | { ok: true; recommend_existed: false }
  | { ok: true; recommend_existed: true };

export async function recommendCafe(place: PlaceSearchResult): Promise<RecommendResult> {
  // getSession() 讀本地 JWT,免去 getUser() 的 /auth/v1/user 網路來回。
  const { data: sessionData } = await supabase.auth.getSession();
  const userId = sessionData.session?.user?.id ?? null;
  if (!userId) throw new Error("請先登入");

  const { error } = await supabase.from("cafe_recommendations").insert({
    google_place_id: place.place_id,
    name: place.name,
    address: place.address,
    lng: place.lng,
    lat: place.lat,
    google_maps_url: place.google_maps_url,
    recommended_by: userId,
  });

  if (error) {
    // 23505 = unique_violation → 已經推薦過(同使用者 + 同店家)。
    if ((error as any).code === "23505") {
      return { ok: true, recommend_existed: true };
    }
    throw error;
  }
  return { ok: true, recommend_existed: false };
}

// ===========================================================================
// Local search corpus
// ===========================================================================

import type { RawCafe } from "./cafeFilter";

/**
 * 拉一次全量咖啡廳給前端做本地搜尋 / 篩選 / 排序。
 * 對應 supabase/migrations/0029_cafes_all_for_local_search.sql。
 * 200 筆 + 必要欄位約 50–80KB，gzip 後 <20KB，比每次條件變動都 RPC 划算太多。
 */
export async function fetchAllCafesForSearch(): Promise<RawCafe[]> {
  // GET 而非 POST → 可被 HTTP / CDN 快取。
  const { data, error } = await supabase.rpc("cafes_all_for_search", {}, { get: true });
  if (error) throw error;
  const rows = (data ?? []) as any[];
  return rows.map((r) => ({
    id: r.id,
    slug: r.slug ?? null,
    name: r.name,
    name_pinyin: r.name_pinyin ?? null,
    address: r.address ?? null,
    cover_image_url: r.cover_image_url ?? null,
    lng: Number(r.lng),
    lat: Number(r.lat),
    google_rating: r.google_rating ?? null,
    business_hours: r.business_hours ?? null,
    top_tags: Array.isArray(r.top_tags) ? r.top_tags : [],
    tag_keys: Array.isArray(r.tag_keys) ? r.tag_keys : [],
  }));
}

// ===========================================================================
// Search
// ===========================================================================

export interface SearchParams {
  tags?: string[]; // frontend short keys (e.g. "socket") — AND
  /** OR-match (任一符合即可)。用於場景組合，例如「聊天聚會」= 適合聊天 OR 適合多人。 */
  tags_or?: string[];
  lng?: number | null;
  lat?: number | null;
  radius_m?: number; // default 5000
  sort?: "distance" | "rating" | "popular";
  limit?: number; // default 50
  offset?: number;
  open_at?: string | null;
  /** 關鍵字搜尋 — 對 cafe name / address 做 ILIKE 匹配。空字串視為未指定。 */
  q?: string | null;
}

export interface SearchResult {
  cafes: CafeCard[];
  total: number;
}

interface CafeSearchRow {
  id: string;
  slug: string | null;
  name: string;
  cover_image_url: string | null;
  top_tags: string[] | null;
  distance_m: number | null;
  open_now: boolean | null;
  closes_at: string | null;
  lng: number;
  lat: number;
  google_rating: number | null;
  total_count: number | null;
  business_hours?: any;
}

async function rpcArgsForSearch(params: SearchParams) {
  const orTags = filterKeysToDbOr(params.tags_or ?? []);
  const q = (params.q ?? "").trim();
  const qNonNull = q.length > 0 ? q : null;
  return {
    p_tags: filterKeysToDbAnd(params.tags ?? []),
    p_lng: params.lng ?? null,
    p_lat: params.lat ?? null,
    p_radius_m: params.radius_m !== undefined ? params.radius_m : null,
    p_sort: params.sort ?? "distance",
    p_limit: params.limit ?? 50,
    p_offset: params.offset ?? 0,
    p_open_at: params.open_at ?? null,
    p_tags_or: orTags.length > 0 ? orTags : null,
    p_q: qNonNull,
    p_q_pinyin: qNonNull ? await toQueryPinyin(qNonNull) : null,
  };
}

export async function searchCafes(params: SearchParams): Promise<SearchResult> {
  const { data, error } = await supabase.rpc("cafes_search", await rpcArgsForSearch(params));
  if (error) throw error;
  const rows = (data ?? []) as CafeSearchRow[];
  const cafes: CafeCard[] = rows.map((row) => {
    // 不在這裡固化 open_now —— React Query 會快取結果,如果在 fetch 時計算,
    // 過了打烊時間後列表仍會顯示「營業中」。把 business_hours 原樣帶下去,
    // 由 CafeListItem 在 render 時即時計算。
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      cover_url: row.cover_image_url,
      top_tags: (row.top_tags ?? []).filter((t: string) => t !== "high_cp_value").map(dbTagLabel),
      distance_km: row.distance_m != null ? row.distance_m / 1000 : 0,
      open_now: row.open_now ?? false,
      lng: row.lng,
      lat: row.lat,
      google_rating: row.google_rating,
      business_hours: row.business_hours ?? null,
    };
  });
  const total = rows[0]?.total_count ?? 0;
  return { cafes, total };
}

export async function searchCafesCount(
  params: Omit<SearchParams, "sort" | "limit" | "offset">,
): Promise<number> {
  const orTags = filterKeysToDbOr(params.tags_or ?? []);
  const q = (params.q ?? "").trim();
  const qNonNull = q.length > 0 ? q : null;
  const { data, error } = await supabase.rpc("cafes_search_count", {
    p_tags: filterKeysToDbAnd(params.tags ?? []),
    p_lng: params.lng ?? null,
    p_lat: params.lat ?? null,
    p_radius_m: params.radius_m !== undefined ? params.radius_m : null,
    p_open_at: params.open_at ?? null,
    p_tags_or: orTags.length > 0 ? orTags : null,
    p_q: qNonNull,
    p_q_pinyin: qNonNull ? await toQueryPinyin(qNonNull) : null,
  });
  if (error) throw error;
  return Number(data ?? 0);
}

// ===========================================================================
// Cafe Detail
// ===========================================================================

import { normalizeDayLabel, formatTimeRange, formatTime, isCafeOpenAt } from "./format";

function isClosedString(t: string): boolean {
  return t === "" || /^(closed|休|公休|休息|off)$/i.test(t.trim());
}

function formatHourSegment(seg: any): string | null {
  if (typeof seg === "string") {
    return isClosedString(seg) ? "公休" : formatTimeRange(seg);
  }
  if (seg && typeof seg === "object" && "open" in seg && "close" in seg) {
    return `${formatTime(String(seg.open))} – ${formatTime(String(seg.close))}`;
  }
  return null;
}

function normalizeHours(business_hours: any): Record<string, string> {
  if (!business_hours || typeof business_hours !== "object") return {};
  const out: Record<string, string> = {};
  for (const [day, val] of Object.entries(business_hours)) {
    const label = normalizeDayLabel(day);
    if (val == null) {
      out[label] = "公休";
      continue;
    }
    if (typeof val === "string") {
      out[label] = isClosedString(val) ? "公休" : formatTimeRange(val);
    } else if (Array.isArray(val)) {
      if (val.length === 0) {
        out[label] = "公休";
        continue;
      }
      const parts = val.map(formatHourSegment).filter((s): s is string => !!s);
      // 若所有段都是「公休」就只顯示一次
      const nonClosed = parts.filter((s) => s !== "公休");
      out[label] = nonClosed.length > 0 ? nonClosed.join(", ") : "公休";
    } else if (typeof val === "object" && "open" in val && "close" in val) {
      out[label] = formatHourSegment(val) ?? "公休";
    }
  }
  return out;
}

function normalizePhotos(photos: any): string[] {
  if (!photos) return [];
  if (Array.isArray(photos)) {
    return photos
      .map((p: any) => {
        if (typeof p === "string") return p;
        if (p && typeof p === "object") return p.url ?? p.src ?? null;
        return null;
      })
      .filter((u): u is string => typeof u === "string" && u.length > 0);
  }
  return [];
}

/**
 * 取得單一咖啡廳詳細資料。
 * @param identifier - 可以是 slug（推薦,SEO-friendly URL 走這條）或 UUID
 *                    （舊書籤相容）。後端 cafe_detail_by_slug 會自動判斷。
 */
export async function fetchCafeDetail(identifier: string): Promise<CafeDetail | null> {
  const { data, error } = await supabase.rpc("cafe_detail_by_slug", { p_slug: identifier });
  if (error) throw error;
  if (!data) return null;
  const d: any = data;
  const tagsDetail: TagDetail[] = Array.isArray(d.tags) ? d.tags : [];

  // top_tag_keys 由 cafe_detail RPC 直接回(confidence 前 3,已排序)。
  // 舊版 RPC 沒這個欄位時 fallback 到 client 端計算,保持相容。
  const topTagKeys: string[] = (Array.isArray(d.top_tag_keys) && d.top_tag_keys.length > 0
    ? d.top_tag_keys
    : [...tagsDetail]
        .sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0))
        .map((t) => t.key)
  ).filter((key: string) => key !== "high_cp_value").slice(0, 3);

  const tags: TagWithConfidence[] = tagsDetail.map((t) => ({
    key: t.key as PlatformTagKey,
    label: dbTagLabel(t.key),
    confidence: t.confidence ?? 0,
    evidence_count: t.evidence_count ?? 0,
  }));

  const twStatus = isCafeOpenAt(d.business_hours, new Date());

  return {
    id: d.id,
    slug: d.slug ?? null,
    name: d.name,
    address: d.address ?? "",
    phone: d.phone ?? undefined,
    website_url: d.website_url ?? undefined,
    google_url: d.google_maps_url ?? undefined,
    cover_url: d.cover_image_url ?? null,
    photos: normalizePhotos(d.photos),
    hours: normalizeHours(d.business_hours),
    ai_summary: d.summary_ai ?? undefined,
    google_rating: d.google_rating ?? null,
    google_review_count: d.google_review_count ?? null,
    price_level: d.price_level ?? null,
    business_status: d.business_status ?? null,
    business_hours: d.business_hours ?? null,
    lng: d.lng,
    lat: d.lat,
    open_now: twStatus.open_now,
    closes_at: twStatus.closes_at ?? undefined,
    opens_at: twStatus.opens_at ?? undefined,
    distance_km: 0,
    top_tags: topTagKeys.map(dbTagLabel),
    tags,
    tags_detail: tagsDetail,
  };
}

/**
 * 用全量 corpus 裡已有的那一列組出「先畫的」CafeDetail,當作 useCafeDetail 的
 * placeholderData —— 點擊後 0ms 就能顯示名稱 / 封面 / 地址 / 評分 / 營業時間,
 * 完整 RPC(相簿、標籤信心度、AI 摘要…)回來後無縫替換。
 */
export function cafeDetailPlaceholder(r: RawCafe): CafeDetail {
  const status = isCafeOpenAt(r.business_hours, new Date());
  const topKeys = r.top_tags.filter((t) => t !== "high_cp_value");
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    address: r.address ?? "",
    cover_url: r.cover_image_url,
    photos: [],
    hours: normalizeHours(r.business_hours),
    google_rating: r.google_rating,
    lng: r.lng,
    lat: r.lat,
    open_now: status.open_now,
    closes_at: status.closes_at ?? undefined,
    opens_at: status.opens_at ?? undefined,
    distance_km: 0,
    top_tags: topKeys.slice(0, 3).map(dbTagLabel),
    tags: [],
    business_hours: r.business_hours,
  };
}

// ===========================================================================
// Auth helpers
// ===========================================================================

async function requireUserId(): Promise<string> {
  // 用 getSession() 從本地 storage 讀 JWT,避免 getUser() 多打一次 /auth/v1/user。
  const { data } = await supabase.auth.getSession();
  const id = data.session?.user?.id;
  if (!id) throw new Error("Not authenticated");
  return id;
}

// ===========================================================================
// Pockets
// ===========================================================================

export async function fetchPockets(): Promise<Pocket[]> {
  // 單一 RPC,server 端一次 group by 算出 item_count,
  // 取代 PostgREST embed count(口袋多時每個都另開子查詢)。
  const { data, error } = await supabase.rpc("user_pockets");
  if (error) throw error;
  return ((data ?? []) as any[]).map((row) => ({
    id: row.id,
    user_id: row.user_id,
    name: row.name,
    emoji: row.emoji ?? null,
    sort_order: row.sort_order ?? 0,
    is_public: row.is_public ?? false,
    created_at: row.created_at,
    item_count: Number(row.item_count ?? 0),
  }));
}

export async function fetchPocketItems(pocketId: string): Promise<PocketItem[]> {
  // 單一 RPC:pocket items + cafe base + top_tags 一次拿齊。
  // top_tags 由 SQL 端 LATERAL join cafe_tags 取出(confidence 前 3)。
  const { data, error } = await supabase.rpc("pocket_cafes", {
    p_pocket_id: pocketId,
  });
  if (error) throw error;
  return withBusinessStatus(mapPocketCafeRows(data));
}

/** 目前登入者「所有口袋」的 items —— 1 個 RPC 取代 N 個 pocket_cafes 平行呼叫。 */
export async function fetchAllUserPocketItems(): Promise<PocketItem[]> {
  const { data, error } = await supabase.rpc("user_pocket_cafes");
  if (error) throw error;
  return withBusinessStatus(mapPocketCafeRows(data));
}

/**
 * 口袋 RPC 沒有回傳 business_status,另外查一次,讓收藏的店歇業後仍留在口袋並標示出來。
 * 查詢失敗時照常顯示口袋,只是少了歇業標示。
 */
async function withBusinessStatus(items: PocketItem[]): Promise<PocketItem[]> {
  const ids = [...new Set(items.map((i) => i.cafe_id))];
  if (ids.length === 0) return items;
  const { data, error } = await supabase.from("cafes").select("id,business_status").in("id", ids);
  if (error) return items;
  const byId = new Map((data ?? []).map((r) => [r.id as string, r.business_status as string | null]));
  return items.map((i) =>
    i.cafe ? { ...i, cafe: { ...i.cafe, business_status: byId.get(i.cafe_id) ?? null } } : i,
  );
}

function mapPocketCafeRows(data: unknown): PocketItem[] {
  const rows = (data ?? []) as Array<{
    id: string;
    pocket_id: string;
    cafe_id: string;
    personal_note: string | null;
    added_at: string;
    cafe_slug: string | null;
    cafe_name: string;
    cafe_address: string | null;
    cover_image_url: string | null;
    google_rating: number | null;
    google_review_count: number | null;
    price_level: string | null;
    business_hours: any;
    lng: number | null;
    lat: number | null;
    top_tags: string[] | null;
  }>;

  return rows.map((row) => {
    const cafe: CafeCard = {
      id: row.cafe_id,
      slug: row.cafe_slug ?? null,
      name: row.cafe_name,
      cover_url: row.cover_image_url ?? null,
      top_tags: (row.top_tags ?? []).filter((t: string) => t !== "high_cp_value").map(dbTagLabel),
      distance_km: 0,
      open_now: false,
      lng: row.lng ?? 0,
      lat: row.lat ?? 0,
      google_rating: row.google_rating ?? null,
      google_review_count: row.google_review_count ?? null,
      price_level: row.price_level ?? null,
      address: row.cafe_address ?? null,
      business_hours: row.business_hours ?? null,
    };
    return {
      id: row.id,
      pocket_id: row.pocket_id,
      cafe_id: row.cafe_id,
      personal_note: row.personal_note ?? null,
      added_at: row.added_at,
      cafe,
    };
  });
}


export async function createPocket(input: { name: string; emoji?: string | null }): Promise<Pocket> {
  const userId = await requireUserId();
  const { data, error } = await supabase
    .from("pockets")
    .insert({ user_id: userId, name: input.name, emoji: input.emoji ?? null })
    .select("*")
    .single();
  if (error) throw error;
  return {
    id: data.id,
    user_id: data.user_id,
    name: data.name,
    emoji: data.emoji ?? null,
    sort_order: data.sort_order ?? 0,
    is_public: data.is_public ?? false,
    created_at: data.created_at,
    item_count: 0,
  };
}

export async function updatePocket(
  id: string,
  patch: Partial<Pick<Pocket, "name" | "emoji" | "sort_order" | "is_public">>,
): Promise<void> {
  const { error } = await supabase.from("pockets").update(patch).eq("id", id);
  if (error) throw error;
}

export async function deletePocket(id: string): Promise<void> {
  const { error } = await supabase.from("pockets").delete().eq("id", id);
  if (error) throw error;
}

export async function addToPocket(
  pocketId: string,
  cafeId: string,
  note?: string,
): Promise<void> {
  const { error } = await supabase
    .from("pocket_items")
    .insert({ pocket_id: pocketId, cafe_id: cafeId, personal_note: note ?? null });
  if (error) throw error;
}

export async function removeFromPocket(pocketId: string, cafeId: string): Promise<void> {
  const { error } = await supabase
    .from("pocket_items")
    .delete()
    .eq("pocket_id", pocketId)
    .eq("cafe_id", cafeId);
  if (error) throw error;
}

export async function isCafeInAnyPocket(
  cafeId: string,
): Promise<{ pocketId: string; pocketName: string } | null> {
  const userId = await requireUserId();
  const { data, error } = await supabase
    .from("pocket_items")
    .select("pocket_id, pocket:pockets!inner(id, name, user_id)")
    .eq("cafe_id", cafeId)
    .eq("pocket.user_id", userId)
    .limit(1);
  if (error) throw error;
  const row: any = (data ?? [])[0];
  if (!row) return null;
  const pocket = Array.isArray(row.pocket) ? row.pocket[0] : row.pocket;
  if (!pocket) return null;
  return { pocketId: pocket.id, pocketName: pocket.name };
}

// ===========================================================================
// Pocket export
// ===========================================================================

/**
 * 匯出目前登入者所有 pockets + items 為 JSON，並觸發瀏覽器下載。
 *
 * 為什麼放前端：兩條 RLS-protected 查詢就能拿到所有資料(RLS 已限制只能看到
 * 自己的 pockets / pocket_items)，不需要 Edge Function 中轉，省一次冷啟動。
 */
export async function exportPocketsJSON(): Promise<void> {
  const userId = await requireUserId();

  const { data: pockets, error: pErr } = await supabase
    .from("pockets")
    .select("id, name, emoji, created_at")
    .order("created_at", { ascending: true });
  if (pErr) throw pErr;

  const pocketIds = (pockets ?? []).map((p: any) => p.id);
  const itemsByPocket: Record<string, any[]> = {};
  if (pocketIds.length > 0) {
    const { data: items, error: iErr } = await supabase
      .from("pocket_items")
      .select(
        "pocket_id, cafe_id, personal_note, added_at, cafes(name, address, google_maps_url)",
      )
      .in("pocket_id", pocketIds);
    if (iErr) throw iErr;
    for (const it of items ?? []) {
      const row = it as any;
      const cafe = Array.isArray(row.cafes) ? row.cafes[0] : row.cafes;
      const arr = itemsByPocket[row.pocket_id] ?? [];
      arr.push({
        cafe_id: row.cafe_id,
        cafe_name: cafe?.name ?? null,
        address: cafe?.address ?? null,
        google_maps_url: cafe?.google_maps_url ?? null,
        personal_note: row.personal_note,
        added_at: row.added_at,
      });
      itemsByPocket[row.pocket_id] = arr;
    }
  }

  const payload = {
    exported_at: new Date().toISOString(),
    user_id: userId,
    pockets: (pockets ?? []).map((p: any) => ({
      id: p.id,
      name: p.name,
      emoji: p.emoji,
      created_at: p.created_at,
      items: itemsByPocket[p.id] ?? [],
    })),
  };

  const date = new Date().toISOString().slice(0, 10);
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `coffee-pocket-export-${date}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// ===========================================================================
// Tag votes
// ===========================================================================

export async function voteTag(cafeId: string, tagKey: string, vote: 1 | -1): Promise<void> {
  const userId = await requireUserId();
  const { error } = await supabase
    .from("tag_votes")
    .upsert(
      { cafe_id: cafeId, tag_key: tagKey, user_id: userId, vote },
      { onConflict: "cafe_id,tag_key,user_id" },
    );
  if (error) throw error;
}

export async function clearVote(cafeId: string, tagKey: string): Promise<void> {
  const userId = await requireUserId();
  const { error } = await supabase
    .from("tag_votes")
    .delete()
    .eq("cafe_id", cafeId)
    .eq("tag_key", tagKey)
    .eq("user_id", userId);
  if (error) throw error;
}

export async function addCafeTag(cafeId: string, tagKey: string): Promise<void> {
  // 一次 RPC 同時 upsert cafe_tags + tag_votes,免去三趟 round-trip。
  const { error } = await supabase.rpc("add_cafe_tag", {
    p_cafe_id: cafeId,
    p_tag_key: tagKey,
  });
  if (error) throw error;
}

export async function deleteCafeTag(cafeId: string, tagKey: string): Promise<void> {
  // 由 RPC 在伺服端原子完成「清票 + (若無證據且無他人附議)刪 cafe_tags 列」。
  // 純前端 supabase.from('cafe_tags').delete() 走不通,因為 0015 撤銷了 DELETE policy。
  const { error } = await supabase.rpc("remove_cafe_tag", {
    p_cafe_id: cafeId,
    p_tag_key: tagKey,
  });
  if (error) throw error;
}

export async function fetchUserVotes(cafeId: string): Promise<Record<string, 1 | -1>> {
  const { data: sessionData } = await supabase.auth.getSession();
  const userId = sessionData.session?.user?.id;
  if (!userId) return {};
  const { data, error } = await supabase
    .from("tag_votes")
    .select("tag_key, vote")
    .eq("cafe_id", cafeId)
    .eq("user_id", userId);
  if (error) throw error;
  const out: Record<string, 1 | -1> = {};
  for (const row of data ?? []) {
    out[(row as any).tag_key] = (row as any).vote;
  }
  return out;
}

// ===========================================================================
// Reports & Edits
// ===========================================================================

export async function submitReport(input: {
  cafe_id: string;
  type: "closed" | "duplicate" | "wrong" | "other";
  note?: string;
}): Promise<void> {
  const userId = await requireUserId();
  const { error } = await supabase.from("reports").insert({
    cafe_id: input.cafe_id,
    reporter_id: userId,
    type: input.type,
    note: input.note ?? null,
  });
  if (error) throw error;
}

export async function submitEdit(input: {
  cafe_id: string;
  target: string;
  before_value?: any;
  after_value: any;
  note?: string;
  source_url?: string;
}): Promise<void> {
  const userId = await requireUserId();
  const { error } = await supabase.from("edits").insert({
    cafe_id: input.cafe_id,
    user_id: userId,
    target: input.target,
    before_value: input.before_value ?? null,
    after_value: input.after_value,
    note: input.note ?? null,
    source_url: input.source_url ?? null,
  });
  if (error) throw error;
}

// ===========================================================================
// Profile
// ===========================================================================

export async function fetchUserStats(userId: string): Promise<UserStats> {
  // 4 個 count 合成一個 RPC,省下 4 條連線 / 4 次 RLS 檢查。
  const { data, error } = await supabase
    .rpc("user_stats", { p_user_id: userId })
    .single();
  if (error) throw error;
  const row = (data ?? {}) as any;
  return {
    pocket_count: Number(row.pocket_count ?? 0),
    pocket_items_count: Number(row.pocket_items_count ?? 0),
    edits_count: Number(row.edits_count ?? 0),
    votes_count: Number(row.votes_count ?? 0),
  };
}

export async function fetchContributions(
  userId: string,
  limit: number = 20,
): Promise<Contribution[]> {
  // UNION ALL 一次取 edits + votes,server 端全域排序截斷;
  // 避免「各取 limit 後合併再切」可能漏掉舊紀錄的問題。
  const { data, error } = await supabase.rpc("user_contributions", {
    p_user_id: userId,
    p_limit: limit,
  });
  if (error) throw error;

  return ((data ?? []) as any[]).map((r) => {
    if (r.kind === "edit") {
      return {
        id: `edit-${r.ref_id}`,
        type: "edit" as const,
        cafe_id: r.cafe_id,
        cafe_name: r.cafe_name ?? "",
        detail: `編輯了 ${r.target}`,
        created_at: r.created_at,
        status: r.status ?? undefined,
      };
    }
    return {
      id: `vote-${r.ref_id}`,
      type: "vote" as const,
      cafe_id: r.cafe_id,
      cafe_name: r.cafe_name ?? "",
      detail: `${(r.vote ?? 0) > 0 ? "讚同" : "反對"} ${dbTagLabel(r.target)}`,
      created_at: r.created_at,
    };
  });
}

export async function fetchUserPreferences(userId: string): Promise<UserPreferences> {
  const { data, error } = await supabase
    .from("users")
    .select("preferences")
    .eq("id", userId)
    .maybeSingle();
  if (error) throw error;
  return ((data?.preferences ?? {}) as UserPreferences) || {};
}

export async function updateUserPreferences(
  _userId: string,
  prefs: Partial<UserPreferences>,
): Promise<void> {
  // server-side jsonb merge,免去「先讀再寫」兩趟 round-trip。
  // userId 由 RPC 內的 auth.uid() 取,參數保留是為了相容呼叫端簽名。
  const { error } = await supabase.rpc("merge_user_preferences", {
    p_patch: prefs as any,
  });
  if (error) throw error;
}

// ===========================================================================
// Global progress observer for adding cafes in the background
// ===========================================================================

export interface ProgressState {
  progress: string | null;
  success: string | null;
  error: string | null;
}

type ProgressListener = (state: ProgressState) => void;

class GlobalProgressManager {
  private listener: ProgressListener | null = null;
  private currentState: ProgressState = { progress: null, success: null, error: null };

  subscribe(l: ProgressListener) {
    this.listener = l;
    l(this.currentState);
  }

  unsubscribe() {
    this.listener = null;
  }

  update(state: Partial<ProgressState>) {
    this.currentState = { ...this.currentState, ...state };
    if (this.listener) {
      this.listener(this.currentState);
    }
  }

  getState() {
    return this.currentState;
  }
}

export const globalProgress = new GlobalProgressManager();
