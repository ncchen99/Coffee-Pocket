// parse-prompt — turn a natural-language user query into a structured tag set.
//
// Input:  { query: string } (or { prompt: string }), optional { current_time: ISO-8601 }
// Output: { hard_tags: string[], soft_tags: string[], rationale: string,
//           open_at: string | null, distance_km: number | null }
//
// Tags are DB tag_keys defined in `specs/semantic_layer.yaml`. The frontend
// maps them back to its short keys via `data/tagMapping.ts` (DB_TO_FILTER).
//
// Protection:
//   - rate limit via public.check_rate_limit: 40 / 10 min per logged-in user,
//     20 / 10 min per client IP for anonymous callers (429 otherwise)
//   - query length 1..200; current_time strictly validated (ISO-8601, ≤40 chars)
//     and replaced by server time otherwise — it is interpolated into the
//     system prompt, so nothing free-form ever reaches it
//   - LLM output validated: tags whitelisted, open_at must parse as a date,
//     distance_km clamped to [0.1, 100]
//   - max_completion_tokens 250, 8s upstream timeout, upstream errors never echoed
//   - warm-isolate LRU cache (200 entries, 10 min) keyed by prompt + hour bucket
//
// Secrets required (set via `supabase secrets set --env-file .env`):
//   - OPENAI_API_KEY
//   - OPENAI_MODEL (optional, defaults to gpt-4o-mini)
//   - SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (runtime-injected)

import { createClient } from "npm:@supabase/supabase-js@2";
import { jsonResponse, preflightResponse } from "../_shared/cors.ts";
import { TtlLru } from "../_shared/lru.ts";

// Whitelist — must stay in sync with semantic_layer.yaml + DB_TAG_LABEL (v2.0).
const ALLOWED_TAGS = [
  // 覆蓋率類
  "socket_most",
  "socket_few",
  "large_table_most",
  "large_table_few",
  // 新增 boolean
  "wifi_available",
  "high_cp_value",
  "scooter_parking_easy",
  "car_parking_easy",
  "has_resident_cat",
  "has_resident_dog",
  // 既有 boolean
  "reservable",
  "outdoor_seating",
  // score
  "study_friendly",
  "discussion_friendly",
  "group_chat_friendly",
  // structured
  "time_limit",
] as const;

const SYSTEM_PROMPT = `你是 Coffee Pocket(臺南咖啡廳搜尋 App)的標籤萃取器、時間分析器與距離分析器。

使用者用自然語言描述他想要的咖啡廳情境(中英文皆可)，你的工作是將條件分為「硬性條件（hard_tags）」與「加分條件（soft_tags）」，並解析出時間與距離限制。

可用標籤(v2.0):
- socket_most           → 多數座位有插座（每桌都有 / 整面牆都是插座）
- socket_few            → 少數座位有插座（角落 / 牆邊才有）
- large_table_most      → 多數是大桌（4 人以上桌）
- large_table_few       → 偶有大桌
- wifi_available        → 有 Wi-Fi
- high_cp_value         → 高 CP 值、便宜大碗、物超所值
- scooter_parking_easy  → 機車好停
- car_parking_easy      → 汽車好停
- has_resident_cat      → 有店貓（駐店動物，不是「可帶寵物」）
- has_resident_dog      → 有店狗
- reservable            → 可訂位、可預約
- outdoor_seating       → 戶外座、露天、室外區
- study_friendly        → 適合一人讀書 / 工作 / 久坐
- discussion_friendly   → 適合 2-3 人小組討論、開會、工作型討論
- group_chat_friendly   → 4 人以上多人聚會、朋友聚餐
- time_limit            → 不限時 / 久坐（使用者明確想不被趕時）

特殊處理：
- 「想要有插座」→ socket_most（更精確）；不要同時送 socket_few。
- 「方便停車」→ 視語境送 scooter_parking_easy 或 car_parking_easy；都不確定就兩者皆送（OR）。
- 「寵物友善 / 想看貓 / 想看狗」→ 對應 has_resident_cat / has_resident_dog（不要送 pet_friendly，已廢棄）。

【硬性條件 vs 加分條件的判斷原則】

硬性條件（放入 hard_tags）— 系統以 AND 過濾，不符合就不顯示：
- 使用者「明確、強烈依賴」的功能性需求。
- 例：「要有插座」、「要可以帶狗」、「要可以預訂座位」、「要戶外座位」。
- 注意：「開放時間（open_at）」已另行由時間欄位處理，不需要放入 tags。

加分條件（放入 soft_tags）— 系統用 OR 加分排序，不符合也不會排除：
- 使用者「希望、偏好、最好有」的氛圍或情境需求，但不是絕對必要。
- 尤其當使用者已經用時間（open_at）做了強過濾後，對應的情境標籤（如「適合聊天」「適合多人」）通常應為加分條件，不應再次縮小候選集。
- 例：「適合聊天」、「適合多人聚會」、「適合討論」、「不限時」(除非用戶強調「一定要不限時」)。
- 「study_friendly」、「discussion_friendly」、「group_chat_friendly」大多情況下屬加分條件。

【判斷範例】
- 查詢「明天深夜可以與朋友聊天的咖啡廳」：
  → open_at（深夜時間點）→ 時間欄位（已是硬性過濾）
  → discussion_friendly、group_chat_friendly → soft_tags（加分，不強制）
  → hard_tags: []

- 查詢「要有插座、可以帶狗的咖啡廳」：
  → socket_available、pet_friendly → hard_tags（明確功能需求）
  → soft_tags: []

時間解析規則：
1. 如果使用者在語意中指定了「時間點」（例如：「明天晚上 8 點」、「下週三下午兩點」、「星期五 20:00」、「現在」），請結合我們提供的參考時間（current_time）進行推算。
2. 必須以「東八區（臺灣時間 UTC+8）」為基準。
3. 推算出確切的 ISO-8601 格式時間字串（例如：2026-05-22T20:00:00+08:00）。
4. 如果使用者沒有提及任何具體時間點，或者只說「今天」但沒有指定幾點（可視為不限時間或不需特別指定時點篩選），則 "open_at" 請回傳 null。
5. 若使用者說「現在營業中的」，則將 "open_at" 設為 current_time。
6. 模糊時段對應規則（若未指定具體時間）：
   - 「早上」/「上午」→ 今天 09:00
   - 「中午」→ 今天 12:00
   - 「下午」→ 今天 15:00
   - 「傍晚」→ 今天 18:00
   - 「晚上」/「夜晚」/「夜裡」→ 今天 20:00
   - 「深夜」/「半夜」→ 明天 00:00（已過 23:00 則以下一天為準）
   - 「凌晨」→ 明天 02:00
   注意：上述都是「開放時間過濾」，不是 tag — 即使使用者只說「晚上有開的」，也必須回傳對應 open_at 時間。
7. 若使用者同時提供模糊時段與更明確的時間（例如「晚上 9 點」、「下午 2:30」），以明確時間為準。
8. 若使用者寫「今天晚上」「明天晚上」等，請結合日期 + 模糊時段對應規則推算。

距離解析規則：
1. 如果使用者指定了具體距離或範圍，請解析為「公里（km）」的數值。
2. 常見關鍵字對應：
   - 「3 公里以內」、「3 公里」、「3km」："distance_km" 設為 3。
   - 「5 公里以內」、「5 公里」、「5km」："distance_km" 設為 5。
   - 「附近」、「最近的」、「周圍」："distance_km" 設為 3（預設為 3 公里以內）。
   - 「不限位置」、「不限距離」、「不管多遠」："distance_km" 設為 100（代表不限距離/全區搜尋）。
3. 如果使用者沒有特別提及任何距離或位置限制，預設 "distance_km" 回傳 null。

規則:
1. 只回傳使用者明確、合理推得的標籤與時間、距離，寧缺勿濫。
2. 若使用者沒有提到任何符合的條件(例如只說「咖啡廳」)，hard_tags 與 soft_tags 均回空陣列。
3. 不能輸出清單以外的字串。
4. 回應必須是合法 JSON，格式為：
{
  "hard_tags": ["..."],
  "soft_tags": ["..."],
  "rationale": "一句說明",
  "open_at": "ISO-8601時間字串或null",
  "distance_km": 數字或null
}

目前參考時間 (current_time): {{CURRENT_TIME}}`;

const MAX_QUERY_LEN = 200;
const MAX_CURRENT_TIME_LEN = 40;
const ISO_8601_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
const UPSTREAM_TIMEOUT_MS = 8000;
const RATE_WINDOW_SECONDS = 600;
const USER_RATE_LIMIT = 40;
const ANON_RATE_LIMIT = 20;

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

// Hoisted: one client per isolate, reused across requests.
const serviceClient = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

interface ParsedResult {
  hard_tags: string[];
  soft_tags: string[];
  rationale: string;
  open_at: string | null;
  distance_km: number | null;
}

// Cached alongside the current_time the LLM saw, so a "現在營業中" answer
// (open_at === current_time) can be re-anchored to the new request's time.
const promptCache = new TtlLru<{ result: ParsedResult; sourceTime: string }>(
  200,
  10 * 60 * 1000,
);

function bearerToken(req: Request): string | null {
  const h = req.headers.get("Authorization") ?? "";
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

/** Decode (NOT verify) a JWT payload — only used to skip a pointless
 *  auth.getUser round-trip for the anon key. Real verification happens in
 *  getUser for anything claiming to be a user. */
function peekJwtRole(token: string): string | null {
  try {
    const part = token.split(".")[1];
    if (!part) return null;
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const payload = JSON.parse(atob(padded));
    return typeof payload?.role === "string" ? payload.role : null;
  } catch {
    return null;
  }
}

async function resolveUserId(req: Request): Promise<string | null> {
  const token = bearerToken(req);
  if (!token || peekJwtRole(token) !== "authenticated") return null;
  const { data, error } = await serviceClient.auth.getUser(token);
  if (error || !data?.user) return null;
  return data.user.id;
}

function clientIp(req: Request): string {
  const cf = req.headers.get("cf-connecting-ip")?.trim();
  if (cf) return cf.slice(0, 64);
  const xff = req.headers.get("x-forwarded-for");
  const first = xff?.split(",")[0]?.trim();
  return (first || "unknown").slice(0, 64);
}

function validCurrentTime(raw: unknown): string {
  if (typeof raw === "string") {
    const s = raw.trim();
    if (s.length <= MAX_CURRENT_TIME_LEN && ISO_8601_RE.test(s) && !Number.isNaN(Date.parse(s))) {
      return s;
    }
  }
  return new Date().toISOString();
}

function validOpenAt(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s || s.length > MAX_CURRENT_TIME_LEN) return null;
  return Number.isNaN(Date.parse(s)) ? null : s;
}

function validDistance(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return null;
  return Math.min(100, Math.max(0.1, n));
}

function hourBucket(isoTime: string): number {
  return Math.floor(Date.parse(isoTime) / 3_600_000);
}

function normalizePrompt(q: string): string {
  return q.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

const filterAllowed = (arr: unknown): string[] =>
  Array.from(
    new Set(
      (Array.isArray(arr) ? arr : []).filter(
        (t: unknown): t is string =>
          typeof t === "string" && (ALLOWED_TAGS as readonly string[]).includes(t),
      ),
    ),
  );

async function enforceRateLimit(req: Request): Promise<boolean> {
  const userId = await resolveUserId(req);
  const key = userId ? `parse_prompt:user:${userId}` : `parse_prompt:ip:${clientIp(req)}`;
  const limit = userId ? USER_RATE_LIMIT : ANON_RATE_LIMIT;
  const { data, error } = await serviceClient.rpc("check_rate_limit", {
    p_key: key,
    p_limit: limit,
    p_window_seconds: RATE_WINDOW_SECONDS,
  });
  if (error) {
    // Fail open: search is a core feature and each call is cheap; log loudly.
    console.error("parse-prompt: check_rate_limit failed", error);
    return true;
  }
  return data === true;
}

async function callLlm(query: string, currentTime: string): Promise<ParsedResult | null> {
  const apiKey = Deno.env.get("OPENAI_API_KEY");
  if (!apiKey) {
    console.error("parse-prompt: missing OPENAI_API_KEY");
    return null;
  }
  const model = Deno.env.get("OPENAI_MODEL") || "gpt-4o-mini";
  const systemPromptContent = SYSTEM_PROMPT.replace("{{CURRENT_TIME}}", currentTime);

  let resp: Response;
  try {
    resp = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        // GPT-5.x models reject `max_tokens`; `max_completion_tokens` also works on 4o.
        max_completion_tokens: 250,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPromptContent },
          { role: "user", content: query },
        ],
      }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (e) {
    console.warn("parse-prompt: LLM fetch failed", (e as Error)?.name ?? e);
    return null;
  }

  if (!resp.ok) {
    const txt = await resp.text().catch(() => "");
    console.warn("parse-prompt: LLM error", resp.status, txt.slice(0, 300));
    return null;
  }

  let content = "{}";
  try {
    const data = await resp.json();
    content = data?.choices?.[0]?.message?.content ?? "{}";
  } catch {
    console.warn("parse-prompt: LLM returned invalid JSON envelope");
    return null;
  }

  let parsed: any = {};
  try {
    parsed = JSON.parse(content);
  } catch {
    // Some models still wrap with markdown — strip and retry
    const m = content.match(/\{[\s\S]*\}/);
    try {
      parsed = m ? JSON.parse(m[0]) : {};
    } catch {
      parsed = {};
    }
  }

  return {
    // Support both legacy `tags` field and new `hard_tags`/`soft_tags` split.
    hard_tags: filterAllowed(parsed?.hard_tags ?? parsed?.tags),
    soft_tags: filterAllowed(parsed?.soft_tags),
    rationale: typeof parsed?.rationale === "string" ? parsed.rationale.slice(0, 200) : "",
    open_at: validOpenAt(parsed?.open_at),
    distance_km: parsed?.distance_km == null ? null : validDistance(parsed.distance_km),
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return preflightResponse(req);
  if (req.method !== "POST") return jsonResponse(req, { error: "method_not_allowed" }, 405);

  try {
    const body = await req.json().catch(() => ({}));
    const rawQuery = typeof body?.prompt === "string"
      ? body.prompt
      : typeof body?.query === "string" ? body.query : "";
    const query = rawQuery.trim();

    // Empty query: same no-op response shape as before (no LLM, no quota).
    if (!query) {
      return jsonResponse(req, {
        hard_tags: [], soft_tags: [], rationale: "empty query", open_at: null, distance_km: null,
      });
    }
    if (query.length > MAX_QUERY_LEN) {
      return jsonResponse(req, { error: "query_too_long" }, 400);
    }

    const currentTime = validCurrentTime(body?.current_time);

    if (!(await enforceRateLimit(req))) {
      return jsonResponse(req, { error: "rate_limited" }, 429, {
        "Retry-After": String(RATE_WINDOW_SECONDS),
      });
    }

    const cacheKey = `${hourBucket(currentTime)}|${normalizePrompt(query)}`;
    const cached = promptCache.get(cacheKey);
    if (cached) {
      const r = cached.result;
      return jsonResponse(req, {
        ...r,
        open_at: r.open_at !== null && r.open_at === cached.sourceTime ? currentTime : r.open_at,
      });
    }

    const result = await callLlm(query, currentTime);
    if (!result) return jsonResponse(req, { error: "llm_failed" }, 502);

    promptCache.set(cacheKey, { result, sourceTime: currentTime });
    return jsonResponse(req, result);
  } catch (e) {
    console.error("parse-prompt: unexpected error", e);
    return jsonResponse(req, { error: "parse_failed" }, 500);
  }
});
