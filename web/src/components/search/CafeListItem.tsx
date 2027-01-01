import { memo, useRef } from "react";
import { Placeholder, TagBadge } from "@/components/primitives";
import type { CafeCard } from "@/types/cafe";
import clsx from "@/lib/clsx";
import { cafeStatusOverride, formatDistance } from "@/lib/format";
import { HugeiconsIcon } from "@hugeicons/react";
import { StarIcon } from "@hugeicons/core-free-icons";

export interface CafeOpenStatus {
  open_now: boolean;
  closes_at?: string;
  opens_at?: string;
}

interface CafeListItemProps {
  cafe: CafeCard;
  active?: boolean;
  size?: "sm" | "md" | "lg";
  /** 主排序欄位 — 影響右上角顯示距離或評分。預設 smart（顯示距離）。 */
  sortKey?: "smart" | "distance" | "rating";
  /** 目標連結(含 query string),由父層計算 —— item 本身不訂閱 router。 */
  href: string;
  /** 營業狀態由父層在 render 時計算後傳入(primitive 欄位,利於 memo 比較)。 */
  openNow: boolean;
  closesAt?: string;
  opensAt?: string;
  /** 穩定 callback:導航到 href。 */
  onNavigate: (href: string) => void;
  /** 穩定 callback:hover / touchstart 預抓詳細資料。 */
  onPrefetch?: (ident: string) => void;
  onHover?: (id: string | null) => void;
}

const DIMS = { sm: "h-14 w-14", md: "h-16 w-16", lg: "h-24 w-24" } as const;
const PX = { sm: 56, md: 64, lg: 96 } as const;

/**
 * 列表項 — 桌面 (lg) / 手機 (sm/md) 共用。
 * React.memo + 只吃 primitive / 穩定 props:不再每項各自 useIsDesktop()(matchMedia)
 * 與 useLocation()(router 訂閱),200 項列表在打字 / 篩選時只重繪真的變了的那幾項。
 */
export const CafeListItem = memo(function CafeListItem({
  cafe,
  active,
  size = "md",
  sortKey = "smart",
  href,
  openNow,
  closesAt,
  opensAt,
  onNavigate,
  onPrefetch,
  onHover,
}: CafeListItemProps) {
  const touchStartRef = useRef<{ x: number; y: number; time: number } | null>(null);
  const ident = cafe.slug ?? cafe.id;

  const handleTouchStart = (e: React.TouchEvent) => {
    const touch = e.touches[0];
    touchStartRef.current = { x: touch.clientX, y: touch.clientY, time: Date.now() };
    onPrefetch?.(ident);
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    if (!touchStartRef.current) return;
    const touch = e.changedTouches[0];
    const dx = touch.clientX - touchStartRef.current.x;
    const dy = touch.clientY - touchStartRef.current.y;
    const dist = Math.sqrt(dx * dx + dy * dy);
    const elapsed = Date.now() - touchStartRef.current.time;
    touchStartRef.current = null;
    // A real tap has very little movement and is quick (within 300ms)
    if (dist < 10 && elapsed < 300) {
      e.preventDefault();
      onNavigate(href);
    }
  };

  const handleClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    // 保留新分頁 / 中鍵等原生行為。
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    onNavigate(href);
  };

  const noHours = !openNow && !opensAt && cafeStatusOverride(cafe);
  const dims = DIMS[size];
  const px = PX[size];

  return (
    <a
      href={href}
      onPointerEnter={(e) => {
        if (e.pointerType === "mouse") onPrefetch?.(ident);
        onHover?.(cafe.id);
      }}
      onPointerLeave={() => onHover?.(null)}
      onTouchStart={handleTouchStart}
      onTouchEnd={handleTouchEnd}
      onClick={handleClick}
      className={clsx(
        "flex gap-3 px-4 py-3 transition-colors hover:bg-base-200",
        active && "bg-base-200",
      )}
    >
      {cafe.cover_url ? (
        <img
          src={cafe.cover_url}
          alt=""
          width={px}
          height={px}
          loading="lazy"
          decoding="async"
          className={clsx(dims, "shrink-0 object-cover bg-base-200")}
          onError={(e) => {
            // 圖片載入失敗 → 換成 placeholder background(保留尺寸避免版面跳動)。
            (e.currentTarget as HTMLImageElement).style.visibility = "hidden";
          }}
        />
      ) : (
        <Placeholder className={clsx(dims, "shrink-0")} ratio="square" label="img" />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          <span className={clsx("truncate font-semibold", size === "lg" ? "text-base" : "text-sm")}>
            {cafe.name}
          </span>
          <span className="font-mono text-xs text-base-content/55 shrink-0 flex items-center gap-0.5">
            {sortKey === "rating"
              ? cafe.google_rating != null ? (
                  <>
                    <HugeiconsIcon icon={StarIcon} size={11} className="text-warning fill-warning" />
                    <span className="font-semibold text-warning">{cafe.google_rating.toFixed(1)}</span>
                  </>
                ) : (
                  "—"
                )
              : formatDistance(cafe.distance_km)}
          </span>
        </div>
        {cafe.top_tags.length > 0 && (
          <div className="mt-1 flex flex-wrap gap-1">
            {cafe.top_tags.map((t) => (
              <TagBadge
                key={t}
                variant="neutral"
                size="sm"
                className="!h-[18px] py-0.5 px-1.5 flex items-center"
              >
                {t}
              </TagBadge>
            ))}
          </div>
        )}
        <div
          className={clsx(
            "mt-1 text-[11px] font-medium",
            openNow
              ? "text-success"
              : opensAt
                ? "text-warning"
                : noHours
                  ? "text-base-content/55"
                  : "text-error",
          )}
        >
          {openNow
            ? closesAt
              ? `營業中 · 至 ${closesAt}`
              : "營業中"
            : opensAt
              ? `尚未營業 · ${opensAt} 開門`
              : noHours
                ? noHours.text
                : "已休息"}
        </div>
      </div>
    </a>
  );
});
