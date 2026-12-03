import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { useIsDesktop } from "@/components/layout/Responsive";
import { CafeListItem } from "@/components/search/CafeListItem";
import { prefetchCafeDetail } from "@/hooks/useCafes";
import { isCafeOpenAt } from "@/lib/format";
import type { CafeCard } from "@/types/cafe";

const PAGE = 30;

/** 各清單的已展開筆數(跨 unmount 保留,讓 detail 返回時的捲動還原仍有足夠的列)。 */
const visibleMemory = new Map<string, { resetKey: string; count: number }>();

interface CafeListProps {
  cafes: CafeCard[];
  activeId?: string | null;
  sortKey?: "smart" | "distance" | "rating";
  size?: "sm" | "md" | "lg";
  /** 點擊任一項時(導航前)呼叫。 */
  onClickCafe?: () => void;
  /** 清單識別字串 —— 用來在 unmount/remount 之間記住已展開筆數。 */
  listId?: string;
  /** 篩選條件 / 查詢的摘要字串;變動時重設回前 30 筆。 */
  resetKey?: string;
}

/**
 * 漸進式 + memo 化的咖啡廳清單。輸出 <li> 序列,由父層提供 <ul>。
 *
 * - 先畫 30 筆,底部 IntersectionObserver sentinel 進入視窗時再 +30。
 * - useIsDesktop / useLocation / useNavigate 只在這裡訂閱一次(而不是每個 item 各一份)。
 * - 營業狀態在這裡算好、以 primitive props 傳下去,CafeListItem 的 React.memo 才有效。
 */
export function CafeList({
  cafes,
  activeId = null,
  sortKey = "smart",
  size,
  onClickCafe,
  listId,
  resetKey = "",
}: CafeListProps) {
  const isDesktop = useIsDesktop();
  const { search } = useLocation();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const [count, setCount] = useState(() => {
    const mem = listId ? visibleMemory.get(listId) : undefined;
    return mem && mem.resetKey === resetKey ? mem.count : PAGE;
  });
  const prevResetKeyRef = useRef(resetKey);
  useEffect(() => {
    if (prevResetKeyRef.current !== resetKey) {
      prevResetKeyRef.current = resetKey;
      setCount(PAGE);
    }
  }, [resetKey]);
  useEffect(() => {
    if (listId) visibleMemory.set(listId, { resetKey, count });
  }, [listId, resetKey, count]);

  // 穩定 callbacks(以 ref 讀最新值),避免每次 render 讓所有 memo item 失效。
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const onClickCafeRef = useRef(onClickCafe);
  onClickCafeRef.current = onClickCafe;
  const onNavigate = useCallback((href: string) => {
    onClickCafeRef.current?.();
    navigateRef.current(href);
  }, []);
  const onPrefetch = useCallback((ident: string) => prefetchCafeDetail(qc, ident), [qc]);

  const visible = useMemo(
    () => (cafes.length > count ? cafes.slice(0, count) : cafes),
    [cafes, count],
  );
  const hasMore = cafes.length > count;

  // 營業狀態:每分鐘重算一次即可(也讓過了打烊時間的列表自動更新)。
  const [minuteTick, setMinuteTick] = useState(() => Math.floor(Date.now() / 60_000));
  useEffect(() => {
    const t = window.setInterval(() => setMinuteTick(Math.floor(Date.now() / 60_000)), 60_000);
    return () => window.clearInterval(t);
  }, []);
  const statuses = useMemo(() => {
    const now = new Date();
    return visible.map((c) => {
      const s = c.business_hours
        ? isCafeOpenAt(c.business_hours, now)
        : { open_now: c.open_now, closes_at: c.closes_at ?? null, opens_at: c.opens_at ?? null };
      return {
        openNow: s.open_now,
        closesAt: s.closes_at ?? undefined,
        opensAt: s.opens_at ?? undefined,
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, minuteTick]);

  const sentinelRef = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasMore) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setCount((c) => c + PAGE);
      },
      { rootMargin: "400px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, count]);

  return (
    <>
      {visible.map((c, i) => {
        const active = !!activeId && c.id === activeId;
        const path = isDesktop && active ? "/" : `/cafe/${c.slug ?? c.id}`;
        const st = statuses[i];
        return (
          <li key={c.id} data-cafe-id={c.id} data-cafe-slug={c.slug ?? undefined}>
            <CafeListItem
              cafe={c}
              active={active}
              size={size}
              sortKey={sortKey}
              href={`${path}${search}`}
              openNow={st.openNow}
              closesAt={st.closesAt}
              opensAt={st.opensAt}
              onNavigate={onNavigate}
              onPrefetch={onPrefetch}
            />
          </li>
        );
      })}
      {hasMore && <li ref={sentinelRef} aria-hidden className="h-px list-none" />}
    </>
  );
}
