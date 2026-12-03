/**
 * Lazy `pinyin-pro` loader.
 *
 * Cafe pinyin (`name_pinyin`) is computed server-side, so the browser only needs
 * pinyin-pro (+ its ~300 kB dictionary) to convert a *CJK search query* into pinyin
 * for homophone matching. We therefore import it on demand the first time a query
 * contains CJK characters, cache the function in a module variable, and notify
 * subscribers so memoized searches can re-run with pinyin matching enabled.
 */
import { useEffect, useSyncExternalStore } from "react";

type PinyinFn = typeof import("pinyin-pro").pinyin;

let pinyinFn: PinyinFn | null = null;
let loading: Promise<void> | null = null;
let version = 0;
const listeners = new Set<() => void>();

const CJK_RE = /[㐀-鿿豈-﫿]/;

export function hasCJK(s: string | null | undefined): boolean {
  return !!s && CJK_RE.test(s);
}

export function ensurePinyin(): Promise<void> {
  if (pinyinFn) return Promise.resolve();
  if (!loading) {
    loading = import("pinyin-pro")
      .then((m) => {
        pinyinFn = m.pinyin;
        version++;
        listeners.forEach((l) => l());
      })
      .catch((err) => {
        loading = null; // allow retry
        console.warn("pinyin-pro failed to load", err);
      });
  }
  return loading;
}

/**
 * Query → space-separated tone-less pinyin. ASCII-only queries pass through unchanged
 * (that's what pinyin-pro returns for them anyway). CJK queries return "" until
 * pinyin-pro has loaded — the original-character name match still works meanwhile.
 */
export function toQueryPinyinSync(q: string): string {
  const s = q.trim();
  if (!s) return "";
  if (!hasCJK(s)) return s.toLowerCase().split(/\s+/).filter(Boolean).join(" ");
  if (!pinyinFn) {
    void ensurePinyin();
    return "";
  }
  const syllables = pinyinFn(s, { toneType: "none", type: "array", nonZh: "consecutive" });
  return syllables.map((x) => x.trim().toLowerCase()).filter(Boolean).join(" ");
}

/** Async variant for server RPC args — waits for pinyin-pro when needed. */
export async function toQueryPinyinAsync(q: string): Promise<string | null> {
  if (hasCJK(q)) await ensurePinyin();
  return toQueryPinyinSync(q) || null;
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}
const getVersion = () => version;

/**
 * Returns a number that bumps when pinyin-pro finishes loading. Include it in the
 * deps of any useMemo that calls searchCafesLocal so results refresh once loaded.
 * Also kicks off the load as soon as `q` contains CJK.
 */
export function usePinyinVersion(q: string | null | undefined): number {
  const needs = hasCJK(q);
  useEffect(() => {
    if (needs) void ensurePinyin();
  }, [needs]);
  return useSyncExternalStore(subscribe, getVersion, getVersion);
}
