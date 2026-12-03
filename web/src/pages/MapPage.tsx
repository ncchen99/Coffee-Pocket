import { lazy, Suspense, useDeferredValue, useEffect, useMemo, useRef, useState, useCallback } from "react";
import { useNavigate, useSearchParams, useMatch, useLocation } from "react-router-dom";
import { Drawer } from "vaul";
import { HugeiconsIcon } from "@hugeicons/react";
import {
  ArrowDown01Icon,
  AlertCircleIcon,
  Settings01Icon,
  Cancel01Icon,
} from "@hugeicons/core-free-icons";
import { useIsDesktop } from "@/components/layout/Responsive";
import { CafeList } from "@/components/search/CafeList";
import { CafeMap } from "@/components/search/CafeMap";
import { SCENARIO_BY_KEY, type Scenario } from "@/components/search/ScenarioGrid";
import { MobileChoiceSheet } from "@/components/primitives";
import { CafeDetailContent } from "@/components/cafe/CafeDetailContent";
import { CafeActionModals } from "@/components/cafe/CafeActionModals";
import { MobileTabBar } from "@/components/layout/MobileTabBar";
import { MapSearchOverlay, type SearchMode } from "@/components/search/MapSearchOverlay";
import { IdleSheetContent } from "@/components/search/IdleSheetContent";
import { SearchingSheetContent } from "@/components/search/SearchingSheetContent";
import { PocketSheetContent } from "@/components/cafe/PocketSheetContent";
import { ProfileSheetContent } from "@/components/cafe/ProfileSheetContent";
import { useSearchSelection } from "@/hooks/useSearchSelection";
import { useAllCafes, useCafeDetail } from "@/hooks/useCafes";
import { useCafeActions } from "@/hooks/useCafeActions";
import { searchCafesLocal, type LocalSortKey } from "@/lib/cafeFilter";
import { parsePrompt } from "@/lib/api";
import { TAG_LABEL_TO_KEY } from "@/data/filterTags";
import { usePocketItems, usePockets, useAllPocketsItems } from "@/hooks/usePockets";
import { useUserLocation } from "@/context/UserLocationContext";
import { haversineKm } from "@/lib/format";
import { usePinyinVersion } from "@/lib/pinyinLazy";

// 全螢幕進階篩選只在 /filter 才需要 → 延遲載入。
const MobileFilterPanel = lazy(() =>
  import("@/components/search/MobileFilterPanel").then((m) => ({ default: m.MobileFilterPanel })),
);

type MobileTab = "home" | "pocket" | "profile";

/**
 * Sheet snap points 依 (tab, isDetail) 組合切換。
 *   - detail: [0.3, 0.5, 0.9]
 *   - home / pocket: [0.3, 0.7]
 *   - profile: [0.55, 0.9]
 *
 * Searching 模式不走 drawer,而是另一個全屏 overlay,所以這裡不列。
 */
// 詳細模式的最高 snap 留一點空間給浮動搜尋框 (~92px ≈ 11% vh),不讓它蓋到 cafe header。
const DETAIL_SNAPS: (number | string)[] = [0.3, 0.5, 0.85];
const HOME_SNAPS: (number | string)[] = [0.3, 0.7];
const POCKET_SNAPS: (number | string)[] = [0.3, 0.5, 0.85];
const PROFILE_SNAPS: (number | string)[] = [0.3, 0.5, 0.85];

const SORT_LABEL: Record<LocalSortKey, string> = {
  smart: "綜合",
  distance: "距離",
  rating: "評分",
};

const SORT_OPTIONS_MOBILE: { value: LocalSortKey; label: string; description: string }[] = [
  { value: "smart", label: "綜合", description: "結合距離與評分的推薦排序" },
  { value: "distance", label: "距離", description: "離你最近的優先" },
  { value: "rating", label: "評分", description: "Google 評分高的優先" },
];

const IDLE_RECOMMEND_LIMIT = 30;

function pathToTab(pathname: string): MobileTab {
  if (pathname.startsWith("/pocket")) return "pocket";
  if (pathname.startsWith("/profile")) return "profile";
  return "home";
}

const getTranslateY = (element: HTMLElement): number => {
  const style = window.getComputedStyle(element);
  const transform = style.transform || style.webkitTransform;
  if (!transform || transform === "none") return 0;
  
  let mat = transform.match(/^matrix3d\((.+)\)$/);
  if (mat) {
    return parseFloat(mat[1].split(', ')[13]);
  }
  
  mat = transform.match(/^matrix\((.+)\)$/);
  return mat ? parseFloat(mat[1].split(', ')[5]) : 0;
};

/**
 * 手機端的單一 shell:Map 永不卸載,MapSearchOverlay 浮動於上(僅 home tab),
 * 底部 vaul Drawer 依 (tab, isDetail) 切換內容,searching 模式則覆蓋一層全屏 overlay。
 * MobileTabBar 永遠在最底層 z-index 之上,可隨時切 home / pocket / profile。
 */
export default function MapPage() {
  const isDesktop = useIsDesktop();
  const navigate = useNavigate();
  const routerLocation = useLocation();
  const [params] = useSearchParams();
  const cafeMatch = useMatch("/cafe/:slug");
  const detailSlug = cafeMatch?.params.slug ?? null;
  const isDetailMode = !!detailSlug;
  const filterMatch = useMatch("/filter");
  const isFilterPage = !!filterMatch;
  const tab: MobileTab = useMemo(() => {
    const fromParam = params.get("from");
    if (fromParam === "pocket") return "pocket";
    if (fromParam === "profile") return "profile";
    return pathToTab(routerLocation.pathname);
  }, [routerLocation.pathname, params]);

  // ─── 資料 (提早宣告以供 useEffect 使用) ────────────────
  const { location: userLocation } = useUserLocation();
  const allCafes = useAllCafes();
  const detailCafeFromAll = useMemo(() => {
    if (!detailSlug || !allCafes.data) return null;
    return allCafes.data.find((c) => c.slug === detailSlug || c.id === detailSlug) ?? null;
  }, [detailSlug, allCafes.data]);


  // URL 初始化(保留分享 / 書籤)
  const initialTags = useMemo(() => params.getAll("tag"), [params]);
  const initialOpenAt = params.get("open_at");
  const initialKeyword = params.get("q");
  const initialScenario = params.get("scenario");
  const initialD = params.get("d");
  const initialRadiusM = initialD != null ? Number(initialD) * 1000 : null;
  const pocketIdFromUrl = params.get("pocket");

  const {
    selected,
    orSelected,
    toggle,
    setAll,
    setOrSelected,
    query,
    setQuery,
    scenario,
    setScenario,
    pickScenario,
    openAt,
    setOpenAt,
    radiusM,
    setRadiusM,
    keyword,
    setKeyword,
    submittedPrompt,
    setSubmittedPrompt,
  } = useSearchSelection(initialTags, initialRadiusM, initialKeyword);
  const [searchLoading, setSearchLoading] = useState(false);
  /** AI 解析後仍找不到任何標籤 — 停留在 searching 模式並顯示「找不到符合的咖啡廳」。 */
  const [searchExhausted, setSearchExhausted] = useState(false);

  // searchMode 衍生
  const hasActiveSearch =
    selected.size > 0 ||
    orSelected.length > 0 ||
    !!keyword ||
    !!query.trim() ||
    !!scenario ||
    !!openAt ||
    radiusM != null;
  const [isSearching, setIsSearching] = useState(false);
  const searchMode: SearchMode = isSearching
    ? "searching"
    : hasActiveSearch
    ? "results"
    : "idle";

  // 切到 detail 或非 home tab 時關掉 searching
  useEffect(() => {
    if (isDetailMode || tab !== "home") setIsSearching(false);
  }, [isDetailMode, tab]);

  // ─── Sheet snap (vaul) ──────────────────────────
  const snapPoints = useMemo(() => {
    if (isDetailMode) return DETAIL_SNAPS;
    if (tab === "pocket") return POCKET_SNAPS;
    if (tab === "profile") return PROFILE_SNAPS;
    return HOME_SNAPS;
  }, [isDetailMode, tab]);
  const [snap, setSnap] = useState<number | string | null>(() => {
    const initialTab = pathToTab(window.location.pathname);
    if (initialTab === "pocket" || initialTab === "profile") return 0.5;
    return 0.3;
  });

  // 切換 mode → 重設 snap 到該模式預設位置
  const prevSlugRef = useRef<string | null>(null);
  const prevTabRef = useRef<MobileTab>(tab);
  const sheetScrollRef = useRef<HTMLDivElement>(null);
  // 進入 detail 前的 sheet 高度 —— 關閉 detail 時要還原,避免使用者本來把面板拉到
  // 70% 在瀏覽清單,回來卻被重設成 30% 預設值。
  const savedSnapRef = useRef<number | string | null>(null);
  // 搜尋結果 / 推薦清單的捲動進度 —— 進入 detail 時 ul 會卸載,回到清單時要還原到剛剛
  // 瀏覽的捲動位置(像素級)。用 onScroll 持續寫進 ref;ul 重新 mount 時透過 callback ref
  // 在 rAF 中還原,避開 vaul Drawer 在 snap 切換時的 scrollTop 重設。
  const searchScrollTopRef = useRef(0);
  const idleScrollTopRef = useRef(0);
  const pocketScrollTopRef = useRef(0);
  const [isDetailScrolled, setIsDetailScrolled] = useState(false);
  // 把當前 snap 持續寫入 ref,避免 setActiveSnapPoint 拖曳時的更新沒有同步進 effect。
  const snapValueRef = useRef<number | string | null>(snap);
  useEffect(() => {
    snapValueRef.current = snap;
  }, [snap]);
  useEffect(() => {
    if (detailSlug && detailSlug !== prevSlugRef.current) {
      // 第一次進入 detail(從非 detail 切過去)時記下原本的 snap;
      // detail 內切換另一家(prevSlugRef 也是非 null)時不要覆蓋,保留最初的值。
      if (!prevSlugRef.current) {
        savedSnapRef.current = snapValueRef.current;
      }
      setSnap(0.5);
      sheetScrollRef.current?.scrollTo({ top: 0 });
      setIsDetailScrolled(false);
      setActiveMarkerId(detailCafeFromAll?.id ?? detailSlug);
    } else if (!detailSlug && prevSlugRef.current) {
      // 離開 detail → 還原進 detail 前的 snap(沒記到就 fallback 預設),
      // 並清掉 active marker,讓 CafeMap 偵測到 activeId 由有變無、把鏡頭還原。
      setSnap(savedSnapRef.current ?? snapPoints[0]);
      savedSnapRef.current = null;
      setActiveMarkerId(null);
    }
    prevSlugRef.current = detailSlug;
  }, [detailSlug, snapPoints, detailCafeFromAll]);
  useEffect(() => {
    if (tab !== prevTabRef.current) {
      if (tab === "pocket" || tab === "profile") {
        setSnap(0.5);
      } else {
        setSnap(snapPoints[0]);
      }
      prevTabRef.current = tab;
    }
  }, [tab, snapPoints]);

  const [vh, setVh] = useState(() =>
    typeof window === "undefined" ? 0 : window.innerHeight,
  );
  useEffect(() => {
    const onResize = () => setVh(window.innerHeight);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // 啟動時根據 URL ?scenario= 還原(僅一次)
  useEffect(() => {
    if (initialScenario && SCENARIO_BY_KEY[initialScenario]) {
      pickScenario(SCENARIO_BY_KEY[initialScenario]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (initialOpenAt) setOpenAt(initialOpenAt);
  }, [initialOpenAt, setOpenAt]);

  // 解決 Vaul 非模態下強制設定 aria-hidden 的 Bug
  useEffect(() => {
    const rootEl = document.getElementById("root");
    if (!rootEl) return;
    const cleanup = () => {
      if (rootEl.hasAttribute("aria-hidden")) {
        rootEl.removeAttribute("aria-hidden");
      }
      if (rootEl.hasAttribute("data-aria-hidden")) {
        rootEl.removeAttribute("data-aria-hidden");
      }
    };
    cleanup();
    const observer = new MutationObserver(cleanup);
    observer.observe(rootEl, {
      attributes: true,
      attributeFilter: ["aria-hidden", "data-aria-hidden"],
    });
    return () => observer.disconnect();
  }, []);

  const currentRatio = typeof snap === "number" ? snap : 0.3;
  // searching 時 overlay 蓋全屏,但 Map 仍要保留可視中心(flyTo padding 太大會跑出畫面)。
  // 鎖在 0.55 上限,符合 detail expanded 行為。
  const sheetPaddingPx = Math.round(
    vh * Math.min(isSearching ? 0.55 : currentRatio, 0.55),
  );

  // ─── Sheet 內捲動與拖曳的協作 ──────────────────────
  // 非最低 snap 時,把 sheet 內所有可滾動容器標上 data-vaul-no-drag,
  // 讓 vaul 不要在使用者單純捲動內容時搶手勢(原本會造成 sheet 抖動)。
  // 同時自行在 touch 事件裡監聽:「scrollTop=0 + 繼續往下拉」→ 收 sheet 到下一段 snap。
  const maxSnapPoint = snapPoints[snapPoints.length - 1];
  const isAtMaxSnap = typeof snap === "number" && snap === (maxSnapPoint as number);
  useEffect(() => {
    const root = document.querySelector("[data-vaul-drawer]");
    if (!root) return;
    const apply = () => {
      root.querySelectorAll<HTMLElement>(".overflow-y-auto").forEach((el) => {
        if (!isAtMaxSnap) {
          el.removeAttribute("data-vaul-no-drag");
          el.scrollTop = 0; // 強制重置滾動位置，防止亞像素慣性殘留鎖死 Vaul 原生拖曳
        } else {
          el.setAttribute("data-vaul-no-drag", "");
        }
      });
    };
    apply();
    // 切 tab / 進出 detail 時 sheet 內容會換成新的 DOM 節點,observer 持續補上屬性。
    const mo = new MutationObserver(apply);
    mo.observe(root, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, [isAtMaxSnap]);

  const touchDragYRef = useRef<number | null>(null);
  const touchDragScrollerRef = useRef<HTMLElement | null>(null);
  const touchDragDeltaYRef = useRef<number>(0);
  const touchDragInitialYRef = useRef<number>(0);
  const isDraggingRef = useRef<boolean>(false);

  const handleSheetTouchStart = (e: React.TouchEvent) => {
    const target = e.target as HTMLElement;
    touchDragScrollerRef.current = target.closest<HTMLElement>(".overflow-y-auto");
    touchDragYRef.current = e.touches[0].clientY;
    touchDragDeltaYRef.current = 0;
    isDraggingRef.current = false;

    // 紀錄手勢開始時，面板的初始 translateY 位移（避免拖曳瞬間發生跳躍）
    const sheetEl = e.currentTarget as HTMLElement;
    touchDragInitialYRef.current = getTranslateY(sheetEl);
  };
  const handleSheetTouchMove = (e: React.TouchEvent) => {
    const startY = touchDragYRef.current;
    const scroller = touchDragScrollerRef.current;
    if (startY == null) return;
    const dy = e.touches[0].clientY - startY;

    if (Math.abs(dy) > 5) {
      isDraggingRef.current = true;
    }

    // 如果沒有 scroller（例如觸碰 Header/Handle），視同已在最頂端 scrollTop = 0
    const isAtTop = !scroller || scroller.scrollTop <= 0;

    if (isAtMaxSnap && isAtTop && dy > 0) {
      touchDragDeltaYRef.current = dy;
      const sheetEl = e.currentTarget as HTMLElement;
      // 以初始位移為基準，疊加手指下拉的位移 (dy)，實現完美的無縫跟手物理拖曳感
      const newY = touchDragInitialYRef.current + dy;
      sheetEl.style.transform = `translate3d(0px, ${newY}px, 0px)`;
      sheetEl.style.transition = "none";
    }
  };
  const handleSheetTouchEnd = (e: React.TouchEvent) => {
    const dy = touchDragDeltaYRef.current;
    const sheetEl = e.currentTarget as HTMLElement;
    const scroller = touchDragScrollerRef.current;

    if (isAtMaxSnap && dy > 0) {
      // 復原手勢的 CSS 樣式覆蓋，交還給 Vaul 內建動畫引擎
      sheetEl.style.transition = "";
      sheetEl.style.transform = "";

      // 如果下拉位移超過 80px，計算與之最接近的 snap point，允許一路拖曳到最低點
      if (dy > 80) {
        const finalY = touchDragInitialYRef.current + dy;
        let closestSnap = snapPoints[0];
        let minDistance = Infinity;

        snapPoints.forEach((point) => {
          let numericPoint = 0;
          if (typeof point === "number") {
            numericPoint = point;
          } else if (typeof point === "string") {
            if (point.endsWith("%")) {
              numericPoint = parseFloat(point) / 100;
            } else {
              const px = parseFloat(point);
              if (!isNaN(px) && vh > 0) {
                numericPoint = px / vh;
              }
            }
          }

          if (numericPoint > 0) {
            const offset = vh * (1 - numericPoint);
            const distance = Math.abs(finalY - offset);
            if (distance < minDistance) {
              minDistance = distance;
              closestSnap = point;
            }
          }
        });

        // 確保計算出的 snap point 不是最高點（即確認有向下拖拽），然後設定 snap
        if (closestSnap !== snapPoints[snapPoints.length - 1]) {
          setSnap(closestSnap);
          if (scroller) {
            scroller.scrollTop = 0; // 強置重置，防止亞像素殘留
          }
        }
      }
    }

    touchDragYRef.current = null;
    touchDragScrollerRef.current = null;
    touchDragDeltaYRef.current = 0;
    touchDragInitialYRef.current = 0;
  };

  // ─── 資料 ────────────────────────────────────────
  const tagsArr = Array.from(selected);
  const tagsKey = tagsArr.join(",");
  const orKey = orSelected.join(",");
  const [sortKey, setSortKey] = useState<LocalSortKey>("smart");
  const [isSortOpen, setIsSortOpen] = useState(false);

  // home tab 的搜尋結果 —— 用 deferred query,打字時輸入框不會被 200 筆掃描卡住。
  const deferredQuery = useDeferredValue(query);
  const liveQ = keyword || deferredQuery.trim() || null;
  const pinyinVersion = usePinyinVersion(liveQ);
  const searchResult = useMemo(() => {
    const tagsWithoutNow = tagsArr.filter((t) => t !== "now");
    const effectiveOpenAt = selected.has("now") ? new Date().toISOString() : openAt;

    const cafes = searchCafesLocal(allCafes.data, {
      tags: tagsWithoutNow,
      tagsOr: orSelected,
      userLng: userLocation?.lng ?? null,
      userLat: userLocation?.lat ?? null,
      radiusM,
      openAt: effectiveOpenAt,
      q: liveQ,
      sort: sortKey,
    });

    return { cafes, total: cafes.length };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    allCafes.data,
    tagsKey,
    orKey,
    userLocation?.lng,
    userLocation?.lat,
    radiusM,
    openAt,
    liveQ,
    sortKey,
    pinyinVersion,
  ]);

  // Idle 推薦
  const idleRecommendations = useMemo(() => {
    if (!allCafes.data) return [];
    return searchCafesLocal(allCafes.data, {
      userLng: userLocation?.lng ?? null,
      userLat: userLocation?.lat ?? null,
      sort: "smart",
    }).slice(0, IDLE_RECOMMEND_LIMIT);
  }, [allCafes.data, userLocation?.lng, userLocation?.lat]);

  // Pocket items — pocket/profile tab 都顯示
  const { data: pockets } = usePockets();
  const [activePocketId, setActivePocketId] = useState<string | null>(pocketIdFromUrl);
  useEffect(() => {
    if (pocketIdFromUrl) setActivePocketId(pocketIdFromUrl);
  }, [pocketIdFromUrl]);
  useEffect(() => {
    if (!activePocketId && pockets && pockets.length > 0) {
      setActivePocketId(pockets[0].id);
    }
  }, [pockets, activePocketId]);
  const pocketIds = useMemo(() => pockets?.map((p) => p.id), [pockets]);
  const allPocketItemsQuery = useAllPocketsItems(pocketIds, tab === "profile");
  const pocketItemsQuery = usePocketItems(tab === "pocket" ? activePocketId : null);

  const pocketCafes = useMemo(() => {
    let items: any[] = [];
    if (tab === "pocket") {
      items = pocketItemsQuery.data ?? [];
    } else if (tab === "profile") {
      // Deduplicate cafes by ID
      const seen = new Set<string>();
      const allItems = allPocketItemsQuery.data ?? [];
      for (const item of allItems) {
        if (item.cafe && !seen.has(item.cafe.id)) {
          seen.add(item.cafe.id);
          items.push(item);
        }
      }
    }

    return items
      .map((item) => item.cafe)
      .filter((c): c is NonNullable<typeof c> => !!c)
      .map((c) =>
        userLocation
          ? { ...c, distance_km: haversineKm(userLocation, { lng: c.lng, lat: c.lat }) }
          : c,
      )
      .sort((a, b) => (userLocation ? a.distance_km - b.distance_km : 0));
  }, [tab, pocketItemsQuery.data, allPocketItemsQuery.data, userLocation]);
  const detailSourceSearch = useMemo(() => {
    if (tab === "home") return "";
    const search = new URLSearchParams();
    search.set("from", tab);
    if (activePocketId) search.set("pocket", activePocketId);
    return `?${search.toString()}`;
  }, [tab, activePocketId]);

  // 地圖 marker:home → search 結果(idle 沒 filter 也算搜尋,只是回傳全量,
  //                         所以這裡 idle 也用搜尋結果但只取推薦清單作 marker)
  //              pocket/profile → pocket items
  const homeMapCafes = searchMode === "idle" ? idleRecommendations : searchResult.cafes;
  const baseMapCafes = tab === "home" ? homeMapCafes : pocketCafes;

  // Detail 補 marker
  const detailQuery = useCafeDetail(detailSlug);
  const detailCafe = detailQuery.data ?? null;
  const actions = useCafeActions(detailCafe?.id ?? null);
  const mapCafes = useMemo(() => {
    if (!detailCafe || baseMapCafes.some((c) => c.id === detailCafe.id)) return baseMapCafes;
    return [
      ...baseMapCafes,
      userLocation
        ? { ...detailCafe, distance_km: haversineKm(userLocation, { lng: detailCafe.lng, lat: detailCafe.lat }) }
        : detailCafe,
    ];
  }, [baseMapCafes, detailCafe, userLocation]);

  // ─── 捲動位置記錄與還原 ──────────────────────────
  const searchListRefCallback = useCallback((el: HTMLUListElement | null) => {
    if (!el) return;
    requestAnimationFrame(() => {
      if (el) {
        el.scrollTop = searchScrollTopRef.current;
        requestAnimationFrame(() => {
          if (el) {
            el.scrollTop = searchScrollTopRef.current;
          }
        });
      }
    });
  }, []);

  const idleListRefCallback = useCallback((el: HTMLUListElement | null) => {
    if (!el) return;
    requestAnimationFrame(() => {
      if (el) {
        el.scrollTop = idleScrollTopRef.current;
        requestAnimationFrame(() => {
          if (el) {
            el.scrollTop = idleScrollTopRef.current;
          }
        });
      }
    });
  }, []);

  const pocketListRefCallback = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    requestAnimationFrame(() => {
      if (el) {
        el.scrollTop = pocketScrollTopRef.current;
        requestAnimationFrame(() => {
          if (el) {
            el.scrollTop = pocketScrollTopRef.current;
          }
        });
      }
    });
  }, []);

  const handleSearchListScroll = useCallback((e: React.UIEvent<HTMLUListElement>) => {
    searchScrollTopRef.current = e.currentTarget.scrollTop;
  }, []);

  const handleIdleListScroll = useCallback((e: React.UIEvent<HTMLUListElement>) => {
    idleScrollTopRef.current = e.currentTarget.scrollTop;
  }, []);

  const handlePocketListScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    pocketScrollTopRef.current = e.currentTarget.scrollTop;
  }, []);

  // 搜尋條件變動 → 搜尋結果集換了，重設搜尋清單的捲動位置
  useEffect(() => {
    searchScrollTopRef.current = 0;
  }, [tagsKey, orKey, keyword, query, sortKey, openAt, radiusM]);

  // 切換口袋時，重設捲動位置
  useEffect(() => {
    pocketScrollTopRef.current = 0;
  }, [activePocketId]);

  // ─── 操作 handlers ───────────────────────────────
  const [activeMarkerId, setActiveMarkerId] = useState<string | null>(null);
  const effectiveActiveId = isDetailMode
    ? (detailCafeFromAll?.id ?? detailSlug)
    : activeMarkerId;

  const mapCafesRef = useRef(mapCafes);
  mapCafesRef.current = mapCafes;
  const handleMarkerClick = (id: string) => {
    const c = mapCafesRef.current.find((x) => x.id === id);
    if (!c) return;
    if (isDetailMode) {
      navigate(`/cafe/${c.slug ?? c.id}${detailSourceSearch}`, { replace: true });
    } else {
      setActiveMarkerId(id);
      setSnap(0.3);
      navigate(`/cafe/${c.slug ?? c.id}${detailSourceSearch}`);
    }
  };

  const handleMapClick = useCallback(() => {
    setSnap(0.3);
  }, []);

  // 搜尋提交 (AI 解析 / keyword / tag label)
  const handleSubmitSearch = (
    parsedTags: string[],
    softTags: string[],
    parsedOpenAt: string | null,
    _distanceKm: number | null,
    submittedKeyword: string | null,
  ) => {
    if (submittedKeyword) {
      setAll([]);
      setOpenAt(null);
      setKeyword(submittedKeyword);
    } else {
      setAll(parsedTags);
      setOrSelected(softTags);
      setOpenAt(parsedOpenAt);
      setQuery("");
    }
    setIsSearching(false);
    // 從 detail + searching 路徑送出搜尋時,需要先離開 detail 才看得到搜尋結果。
    if (isDetailMode) {
      navigate("/", { replace: true });
    }
  };

  // 觸發搜尋:Enter 鍵 / "使用情境搜尋" CTA 都會走這條路徑。
  // 流程:tag label 直接命中 → 本地關鍵字命中 → 最後才送 AI 解析(loading)。
  const runSearchSubmit = useCallback(async () => {
    const q = query.trim();
    if (!q) {
      handleSubmitSearch(Array.from(selected), [], null, null, null);
      return;
    }
    const trimmed = q.replace(/\s+/g, "");
    let labelKey: string | null = TAG_LABEL_TO_KEY[trimmed] ?? null;
    if (!labelKey) {
      const lower = trimmed.toLowerCase();
      for (const [label, key] of Object.entries(TAG_LABEL_TO_KEY)) {
        if (label.toLowerCase() === lower) {
          labelKey = key;
          break;
        }
      }
    }
    if (labelKey) {
      setSubmittedPrompt(null);
      handleSubmitSearch([labelKey], [], null, null, null);
      return;
    }
    const localMatch = searchCafesLocal(allCafes.data, {
      userLng: userLocation?.lng ?? null,
      userLat: userLocation?.lat ?? null,
      q,
    }).length;
    if (localMatch > 0) {
      setSubmittedPrompt(null);
      handleSubmitSearch([], [], null, null, q);
      return;
    }
    setSearchLoading(true);
    setSearchExhausted(false);
    try {
      const parsed = await parsePrompt(q);
      const hasAnyFilter =
        parsed.tags.length > 0 ||
        parsed.soft_tags.length > 0 ||
        parsed.open_at !== null ||
        parsed.distance_km !== null;
      if (!hasAnyFilter) {
        // LLM 也找不到符合的標籤、時間或距離條件 — 停在 searching 模式顯示「找不到」訊息
        setSearchExhausted(true);
        return;
      }
      setSubmittedPrompt(q);
      handleSubmitSearch(parsed.tags, parsed.soft_tags, parsed.open_at, parsed.distance_km, null);
    } catch (_e) {
      setSearchExhausted(true);
    } finally {
      setSearchLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, selected, allCafes.data, userLocation?.lng, userLocation?.lat]);

  const handleOverlayBack = () => {
    if (isSearching) {
      setIsSearching(false);
      return;
    }
    // results 模式按 ← :清空回 idle
    handleOverlayClear();
  };
  const handleOverlayClear = () => {
    setAll([]);
    setOpenAt(null);
    setRadiusM(null);
    setKeyword(null);
    setQuery("");
    setSubmittedPrompt(null);
    setSearchLoading(false);
    setSearchExhausted(false);
    setIsSearching(false);
    if (isDetailMode) {
      handleDetailBack();
    }
  };

  const handleDetailBack = () => {
    if (routerLocation.key !== "default") navigate(-1);
    else {
      const pocketSearch = activePocketId ? `?pocket=${encodeURIComponent(activePocketId)}` : "";
      navigate(tab === "home" ? "/" : `/${tab}${pocketSearch}`, { replace: true });
    }
  };

  // ─── 桌面 redirect ───────────────────────────────
  if (isDesktop) {
    const p = new URLSearchParams();
    initialTags.forEach((t) => p.append("tag", t));
    if (initialOpenAt) p.set("open_at", initialOpenAt);
    if (isDetailMode && detailSlug) {
      navigate(`/cafe/${detailSlug}?${p.toString()}`, { replace: true });
    } else if (tab === "home") {
      navigate(`/?${p.toString()}`, { replace: true });
    }
    return null;
  }

  // ─── Sheet 內容 dispatch ─────────────────────────
  // 詳細模式下也保留搜尋框 — 使用者可以從 detail 直接觸發新的搜尋,
  // 不需要先按返回。Pocket / Profile tab 仍然不顯示。
  const showMapSearchOverlay = tab === "home";

  // Tab bar 只在「首頁推薦 / 口袋 / 個人」這三個頁面顯示；
  // 進入搜尋、結果列表、詳細資訊時都隱藏,避免擋到 sheet 操作。
  const showTabBar =
    !isDetailMode &&
    !isSearching &&
    (tab === "pocket" || tab === "profile" || (tab === "home" && searchMode === "idle"));
  const drawerBottomPad = showTabBar ? "pb-[48px]" : "pb-0";

  const renderDrawerContent = () => {
    if (isDetailMode) {
      return (
        <div className="flex flex-col flex-1 overflow-hidden">
          {detailCafe && (
            <header className="px-5 pt-2 pb-2.5 flex items-center justify-between gap-3 shrink-0">
              <h2 className="text-2xl font-bold tracking-tight truncate flex-1">{detailCafe.name}</h2>
              <button
                type="button"
                onClick={handleDetailBack}
                aria-label="關閉"
                className="btn btn-ghost btn-sm btn-square -mt-1 -mr-2 text-base-content/65 hover:text-base-content shrink-0"
              >
                <HugeiconsIcon icon={Cancel01Icon} size={18} strokeWidth={1.5} />
              </button>
            </header>
          )}
          {detailCafe && (
            <div
              className={`border-b border-base-content/10 transition-opacity duration-200 shrink-0 ${
                isDetailScrolled ? "opacity-100" : "opacity-0"
              }`}
            />
          )}
          <div
            ref={sheetScrollRef}
            onScroll={(e) => setIsDetailScrolled(e.currentTarget.scrollTop > 0)}
            className="flex-1 overflow-y-auto overscroll-none pb-[max(20vh,140px)]"
          >
            {detailQuery.isLoading ? (
              <div className="space-y-3 p-5">
                <div className="h-6 w-1/2 animate-pulse rounded bg-base-200" />
                <div className="h-4 w-3/4 animate-pulse rounded bg-base-200" />
                <div className="h-24 animate-pulse rounded bg-base-200" />
                <div className="h-40 animate-pulse rounded bg-base-200" />
              </div>
            ) : detailCafe ? (
              <CafeDetailContent
                cafe={detailCafe}
                isDesktop={false}
                actions={actions}
                coverPlacement="mid"
                onClose={handleDetailBack}
                isSheetExpanded={isAtMaxSnap}
              />
            ) : (
              <div className="flex h-full items-center justify-center p-6">
                <div role="alert" className="alert alert-warning max-w-sm">
                  <HugeiconsIcon icon={AlertCircleIcon} size={18} strokeWidth={1.5} />
                  <span>{detailQuery.isError ? "載入失敗，請稍後再試" : "找不到這間店"}</span>
                </div>
              </div>
            )}
          </div>
        </div>
      );
    }
    if (tab === "pocket") {
      return (
        <PocketSheetContent
          activePocketId={activePocketId}
          onActivePocketIdChange={setActivePocketId}
          listRef={pocketListRefCallback}
          onScroll={handlePocketListScroll}
          detailSearch={detailSourceSearch}
        />
      );
    }
    if (tab === "profile") {
      return <ProfileSheetContent />;
    }
    // home tab
    if (searchMode === "results") {
      const isListLoading = allCafes.isLoading;
      const isListError = allCafes.isError;
      const total = searchResult.total;
      const activeScenario = scenario ? SCENARIO_BY_KEY[scenario] : null;
      const heading = isListLoading
        ? "載入中…"
        : activeScenario
        ? `${total} 間${activeScenario.title}`
        : `${total} 間 · 臺南`;
      return (
        <>
          <header className="flex items-center justify-between px-5 pt-1 pb-2">
            <h2 className="text-[15px] font-semibold">{heading}</h2>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setIsSearching(true)}
                className="flex items-center gap-1 px-1 py-0.5 text-xs text-base-content/65 hover:text-base-content"
                aria-label="進階篩選"
              >
                <HugeiconsIcon icon={Settings01Icon} size={13} strokeWidth={1.5} />
              </button>
              <button
                type="button"
                onClick={() => setIsSortOpen(true)}
                className="flex items-center gap-1 px-1 py-0.5 text-xs text-base-content/65 hover:text-base-content"
                aria-haspopup="dialog"
              >
                {SORT_LABEL[sortKey]}
                <HugeiconsIcon icon={ArrowDown01Icon} size={12} strokeWidth={1.5} />
              </button>
            </div>
          </header>
          <div className="h-[1px] bg-base-content/10 w-full shrink-0" />
          {isListError ? (
            <p className="px-5 py-6 text-center text-sm text-base-content/55">
              載入失敗，請稍後再試
            </p>
          ) : isListLoading ? (
            <ul className="flex-1 divide-y divide-base-content/10 overflow-y-auto">
              {Array.from({ length: 4 }).map((_, i) => (
                <li key={i} className="px-5 py-3">
                  <div className="h-14 animate-pulse rounded bg-base-200" />
                </li>
              ))}
            </ul>
          ) : searchResult.cafes.length === 0 ? (
            <p className="px-5 py-6 text-center text-sm text-base-content/55">
              找不到符合條件的咖啡店
            </p>
          ) : (
            <ul
              ref={searchListRefCallback}
              onScroll={handleSearchListScroll}
              className="flex-1 divide-y divide-base-content/10 overflow-y-auto overscroll-none pb-[30vh]"
            >
              <CafeList
                cafes={searchResult.cafes}
                activeId={activeMarkerId}
                sortKey={sortKey}
                listId="mobile-results"
                resetKey={`${tagsKey}|${orKey}|${liveQ ?? ""}|${sortKey}|${openAt ?? ""}|${radiusM ?? ""}`}
              />
            </ul>
          )}
        </>
      );
    }
    // idle (home + 無 filter)
    return (
      <IdleSheetContent
        cafes={idleRecommendations}
        isLoading={allCafes.isLoading}
        isError={allCafes.isError}
        listRef={idleListRefCallback}
        onScroll={handleIdleListScroll}
      />
    );
  };

  const drawerTitle = isDetailMode
    ? `${detailCafe?.name ?? "咖啡店"}詳細資訊`
    : tab === "pocket"
    ? "口袋名單"
    : tab === "profile"
    ? "個人"
    : searchMode === "results"
    ? "搜尋結果"
    : "附近推薦";

  return (
    <div className="flex h-full flex-col bg-base-100">
      <div className="relative flex-1 overflow-hidden">
        <div className="absolute inset-0">
          <CafeMap
            cafes={mapCafes}
            activeId={effectiveActiveId}
            userLocation={userLocation}
            paddingBottom={sheetPaddingPx}
            fitToCafesKey={
              tab === "pocket"
                ? `pocket:${activePocketId ?? ""}`
                : tab === "profile"
                ? `profile:${pocketCafes.length}`
                : null
            }
            onMarkerClick={handleMarkerClick}
            onMapClick={handleMapClick}
            hideZoomButtons
            hideLocateButton={currentRatio > 0.3 || isSearching}
          />
        </div>

        {/* 浮動搜尋層 — 僅 home tab 非 detail 時顯示 */}
        {showMapSearchOverlay && (
          <MapSearchOverlay
            mode={searchMode}
            query={query}
            onQueryChange={(q) => {
              setQuery(q);
              if (searchExhausted) setSearchExhausted(false);
              // 當使用者開始編輯/變動搜尋文字時，清除舊的過濾狀態，避免舊條件干擾即時搜尋與顯示
              if (keyword) setKeyword(null);
              if (submittedPrompt) setSubmittedPrompt(null);
              if (scenario) setScenario(null);
              if (selected.size > 0) setAll([]);
              if (openAt) setOpenAt(null);
            }}
            selected={selected}
            onToggleTag={toggle}
            onFocusSearch={() => {
              // 進入 searching 時不主動 navigate 離開 detail — 搜尋層 (z-30) 會直接
              // 覆蓋 detail sheet (z-20),延後到使用者真正送出搜尋或選 scenario 時
              // 再切回 "/"。同步觸發 navigate 會在 iOS Safari 喚起鍵盤前丟出大量
              // 重渲染,造成 input 失焦、鍵盤打不開。
              if (keyword) {
                setQuery(keyword);
              } else if (submittedPrompt) {
                setQuery(submittedPrompt);
              } else if (scenario && SCENARIO_BY_KEY[scenario]) {
                setQuery(SCENARIO_BY_KEY[scenario].title);
              }
              setIsSearching(true);
            }}
            onBack={handleOverlayBack}
            onClearAll={handleOverlayClear}
            onSearchSubmit={runSearchSubmit}
            loading={searchLoading}
            keyword={keyword}
            scenario={scenario}
            submittedPrompt={submittedPrompt}
          />
        )}

        {/* Vaul Drawer — 底部 sheet。home/pocket/profile/detail 都用它。
            modal=false 保留地圖互動;dismissible=false 避免使用者誤拉到底。 */}
        <Drawer.Root
          open={true}
          modal={false}
          dismissible={false}
          shouldScaleBackground={false}
          repositionInputs={false}
          snapPoints={snapPoints}
          activeSnapPoint={snap}
          setActiveSnapPoint={setSnap}
        >
          <Drawer.Portal>
            <Drawer.Content
              data-sheet-at-bottom={!isAtMaxSnap ? "true" : "false"}
              onTouchStart={handleSheetTouchStart}
              onTouchMove={handleSheetTouchMove}
              onTouchEnd={handleSheetTouchEnd}
              onTouchCancel={handleSheetTouchEnd}
              onClick={(e) => {
                if (isDraggingRef.current) {
                  isDraggingRef.current = false;
                  return;
                }
                const target = e.target as HTMLElement;
                if (target.closest("button, a, input, select, textarea, [role='button'], [data-no-sheet-expand]")) {
                  return;
                }
                const maxSnap = snapPoints[snapPoints.length - 1];
                if (snap !== maxSnap) {
                  setSnap(maxSnap);
                }
              }}
              className={`fixed inset-x-0 bottom-0 z-20 flex h-full flex-col rounded-t-xl border-t border-base-content/10 bg-base-100 ${drawerBottomPad} shadow-2xl outline-none`}
            >
              <Drawer.Title className="sr-only">{drawerTitle}</Drawer.Title>
              <Drawer.Description className="sr-only">
                {isDetailMode ? "向下拖曳可關閉,或點右上角的關閉按鈕" : "可上下拖曳調整面板高度"}
              </Drawer.Description>
              <Drawer.Handle className="!mt-1.5 !mb-0 !h-1 !w-9 !bg-base-content/30" />

              {renderDrawerContent()}
            </Drawer.Content>
          </Drawer.Portal>
        </Drawer.Root>

        {/* Searching 全屏 overlay — 蓋住 drawer,只露浮動搜尋框。
            點 scenarios / 套用後關閉。z 介於 search overlay (z-40) 與 drawer (z-20) 之間,
            但需要遮住 drawer,所以用 z-30,並從搜尋框下方開始(top padding ≈ search 高度)。 */}
        {isSearching && tab === "home" && (
          <div className="absolute inset-0 z-30 flex flex-col bg-base-100 pt-[100px]">
            <SearchingSheetContent
              selected={selected}
              scenarioKey={scenario}
              onPickScenario={(s: Scenario) => {
                pickScenario(s);
                setSearchExhausted(false);
                setIsSearching(false);
                if (isDetailMode) navigate("/", { replace: true });
              }}
              onApply={() => {
                setIsSearching(false);
                if (isDetailMode) navigate("/", { replace: true });
              }}
              onClickCafe={() => {
                setIsSearching(false);
              }}
              onPromptSearch={runSearchSubmit}
              loading={searchLoading}
              exhausted={searchExhausted}
              query={query}
              cafes={searchResult.cafes}
              sortKey={sortKey}
            />
          </div>
        )}

        {/* Mobile 進階篩選全屏獨立頁面 */}
        {isFilterPage && (
          <Suspense fallback={<div className="absolute inset-0 z-40 bg-base-100" />}>
          <MobileFilterPanel
            selected={selected}
            onToggle={toggle}
            onReset={() => {
              setAll([]);
              setOpenAt(null);
              setRadiusM(null);
            }}
            onApply={() => {
              setIsSearching(false);
              navigate("/");
            }}
            onClose={() => {
              if (routerLocation.key !== "default") navigate(-1);
              else navigate("/", { replace: true });
            }}
            openAt={openAt}
            onOpenAtChange={setOpenAt}
            radiusM={radiusM}
            onRadiusMChange={setRadiusM}
          />
          </Suspense>
        )}
      </div>

      {showTabBar && <MobileTabBar />}

      <MobileChoiceSheet
        isOpen={isSortOpen}
        onClose={() => setIsSortOpen(false)}
        title="選擇排序方式"
        value={sortKey}
        options={SORT_OPTIONS_MOBILE}
        onChange={setSortKey}
      />

      {isDetailMode && <CafeActionModals actions={actions} />}
    </div>
  );
}
