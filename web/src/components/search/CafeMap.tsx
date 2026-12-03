import { lazy, Suspense } from "react";
import { hasMapboxToken } from "@/lib/mapbox";
import type { CafeCard } from "@/types/cafe";

export interface CafeMapProps {
  cafes: CafeCard[];
  activeId?: string | null;
  userLocation?: { lng: number; lat: number } | null;
  onMarkerClick?: (id: string) => void;
  /** 點空白地圖(非 marker)時觸發。供手機 bottom sheet 在詳細模式下縮成 mini。 */
  onMapClick?: () => void;
  /** 隱藏 +/- 縮放按鈕(手機改成全靠手指縮放,避免覆蓋 sheet 區域)。 */
  hideZoomButtons?: boolean;
  /** 隱藏定位按鈕(用於手機 sheet > 50% 時,避免按鈕被 sheet 蓋住)。 */
  hideLocateButton?: boolean;
  /**
   * 視覺上會被其他面板遮蓋的邊距(px)。flyTo 會把這些邊距視為「不可見區域」,
   * 把選中咖啡廳定位在剩餘可見區域的中心。
   * - 桌面:詳細欄是 absolute overlay 蓋在地圖左側 → 傳入 overlay 寬度作為 paddingLeft。
   * - 手機:bottom sheet 蓋住下半部 → 傳入 sheet 的高度作為 paddingBottom。
   */
  paddingBottom?: number;
  paddingLeft?: number;
  className?: string;
  /**
   * 當這個 key 變化(且 cafes 非空)時,觸發一次 fitBounds —— 把目前所有 cafes
   * 收進可視範圍。設成 null / undefined 代表不要 auto-fit。
   */
  fitToCafesKey?: string | null;
}

// mapbox-gl (+ CSS) 只在這個 lazy chunk 裡 —— 列表 / sheet 不必等 ~1.6 MB 的地圖程式碼。
const CafeMapImpl = lazy(() => import("./CafeMapImpl"));

/** 共用的 Mapbox 容器。地圖程式碼延遲載入,載入前顯示 bg-base-200 佔位。 */
export function CafeMap(props: CafeMapProps) {
  if (!hasMapboxToken) {
    return (
      <div
        className={`flex h-full w-full items-center justify-center bg-base-200 p-6 text-center text-sm text-base-content/55 ${props.className ?? ""}`}
      >
        <div>
          <p className="font-mono text-xs uppercase tracking-widest">no mapbox token</p>
          <p className="mt-2">把 VITE_MAPBOX_TOKEN 填到 .env 後即可看到地圖。</p>
        </div>
      </div>
    );
  }
  return (
    <Suspense fallback={<div aria-hidden className={`h-full w-full bg-base-200 ${props.className ?? ""}`} />}>
      <CafeMapImpl {...props} />
    </Suspense>
  );
}
