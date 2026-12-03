// search-places — Google Places Text Search for the "推薦咖啡廳" flow, flagging
// results that already exist in `cafes`.
//
// Input:  { query: string }          (1..120 chars after trim)
// Output: { results: PlaceResult[] }
//
// Protection (each call costs Google Places money):
//   - requires a logged-in Supabase user (401 otherwise)
//   - 30 calls / user / hour via public.check_rate_limit (429 otherwise)
//   - warm-isolate LRU cache (200 entries, 5 min) keyed by normalized query
//   - 8s timeout on the upstream call; upstream errors are never echoed
//
// Secrets:
//   - GOOGLE_PLACES_API_KEY
//   - SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (runtime-injected)

import { createClient } from "npm:@supabase/supabase-js@2";
import { jsonResponse, preflightResponse } from "../_shared/cors.ts";
import { TtlLru } from "../_shared/lru.ts";

const TEXT_SEARCH_ENDPOINT = "https://places.googleapis.com/v1/places:searchText";
const FIELD_MASK = [
  "places.id",
  "places.displayName",
  "places.formattedAddress",
  "places.location",
  "places.googleMapsUri",
  "places.businessStatus",
  "places.primaryType",
].join(",");

// 候選清單上限 — 5 個夠選了,太多反而眼花。
const MAX_RESULTS = 5;
const MAX_QUERY_LEN = 120;
const UPSTREAM_TIMEOUT_MS = 8000;
const RATE_LIMIT = 30;
const RATE_WINDOW_SECONDS = 3600;

interface PlaceResult {
  place_id: string;
  name: string;
  address: string | null;
  lat: number;
  lng: number;
  google_maps_url: string | null;
  already_exists: boolean;
}

interface CachedPlace {
  place_id: string;
  name: string;
  address: string | null;
  lat: number;
  lng: number;
  google_maps_url: string | null;
}

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

// Hoisted: one client per isolate, reused across requests.
const serviceClient = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

// Cache only the Google response (the paid part). `already_exists` is always
// recomputed so a freshly imported cafe is flagged immediately.
const placesCache = new TtlLru<CachedPlace[]>(200, 5 * 60 * 1000);

function bearerToken(req: Request): string | null {
  const h = req.headers.get("Authorization") ?? "";
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

function normalizeQuery(q: string): string {
  return q.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

async function fetchPlaces(query: string, apiKey: string): Promise<CachedPlace[] | null> {
  // 偏向台南 — 我們目前只服務這個區域,沒這個 boost 會被 Taipei 連鎖店淹沒。
  const placesBody = {
    textQuery: `${query} 台南`,
    languageCode: "zh-TW",
    regionCode: "TW",
    maxResultCount: MAX_RESULTS,
  };

  let r: Response;
  try {
    r = await fetch(TEXT_SEARCH_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask": FIELD_MASK,
      },
      body: JSON.stringify(placesBody),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (e) {
    console.warn("search-places: Places API fetch failed", (e as Error)?.name ?? e);
    return null;
  }

  if (!r.ok) {
    // Log status + a short body snippet server-side only.
    const text = await r.text().catch(() => "");
    console.warn("search-places: Places API error", r.status, text.slice(0, 300));
    return null;
  }

  let json: { places?: any[] };
  try {
    json = await r.json();
  } catch {
    console.warn("search-places: Places API returned invalid JSON");
    return null;
  }

  const out: CachedPlace[] = [];
  for (const p of json.places ?? []) {
    const lat = p?.location?.latitude;
    const lng = p?.location?.longitude;
    const pid = p?.id;
    if (lat == null || lng == null || typeof pid !== "string" || !pid) continue;
    out.push({
      place_id: pid,
      name: typeof p.displayName?.text === "string" ? p.displayName.text : "(no name)",
      address: typeof p.formattedAddress === "string" ? p.formattedAddress : null,
      lat: Number(lat),
      lng: Number(lng),
      google_maps_url: typeof p.googleMapsUri === "string" ? p.googleMapsUri : null,
    });
  }
  return out;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return preflightResponse(req);
  if (req.method !== "POST") return jsonResponse(req, { error: "method_not_allowed" }, 405);

  try {
    const apiKey = Deno.env.get("GOOGLE_PLACES_API_KEY");
    if (!apiKey || !SUPABASE_URL || !SERVICE_KEY) {
      console.error("search-places: missing required secrets");
      return jsonResponse(req, { error: "server_misconfigured" }, 500);
    }

    // 1. Auth
    const token = bearerToken(req);
    if (!token) return jsonResponse(req, { error: "unauthenticated" }, 401);
    const { data: { user }, error: authErr } = await serviceClient.auth.getUser(token);
    if (authErr || !user) return jsonResponse(req, { error: "unauthenticated" }, 401);

    // 2. Validate input
    let body: { query?: unknown };
    try {
      body = await req.json();
    } catch {
      return jsonResponse(req, { error: "invalid_json" }, 400);
    }
    const query = typeof body?.query === "string" ? body.query.trim() : "";
    if (query.length < 1 || query.length > MAX_QUERY_LEN) {
      return jsonResponse(req, { error: `query must be 1-${MAX_QUERY_LEN} chars` }, 400);
    }

    // 3. Rate limit (fail closed: if the limiter is down we don't spend money)
    const { data: allowed, error: rlErr } = await serviceClient.rpc("check_rate_limit", {
      p_key: `search_places:${user.id}`,
      p_limit: RATE_LIMIT,
      p_window_seconds: RATE_WINDOW_SECONDS,
    });
    if (rlErr) {
      console.error("search-places: check_rate_limit failed", rlErr);
      return jsonResponse(req, { error: "search_failed" }, 503);
    }
    if (allowed !== true) {
      return jsonResponse(req, { error: "rate_limited" }, 429, {
        "Retry-After": String(RATE_WINDOW_SECONDS),
      });
    }

    // 4. Google Places (cached)
    const cacheKey = normalizeQuery(query);
    let places = placesCache.get(cacheKey);
    if (!places) {
      const fetched = await fetchPlaces(query, apiKey);
      if (!fetched) return jsonResponse(req, { error: "places_upstream_failed" }, 502);
      places = fetched;
      placesCache.set(cacheKey, places);
    }

    // 5. Flag rows already in `cafes`
    const existingPids = new Set<string>();
    const pids = places.map((p) => p.place_id);
    if (pids.length > 0) {
      const { data, error } = await serviceClient
        .from("cafes")
        .select("google_place_id")
        .in("google_place_id", pids);
      if (error) {
        // Non-fatal: worst case already_exists=false and the unique index
        // still dedupes on submit.
        console.warn("search-places: cafes lookup failed", error);
      } else {
        for (const row of data ?? []) {
          if (row.google_place_id) existingPids.add(row.google_place_id as string);
        }
      }
    }

    const results: PlaceResult[] = places.map((p) => ({
      ...p,
      already_exists: existingPids.has(p.place_id),
    }));

    return jsonResponse(req, { results });
  } catch (e) {
    console.error("search-places: unexpected error", e);
    return jsonResponse(req, { error: "search_failed" }, 500);
  }
});
