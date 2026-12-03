/**
 * Mapbox implementation of <CafeMap>. Lives in its own lazy chunk (together with
 * mapbox-gl + its CSS) so the cafe list paints without waiting for ~1.6 MB of map code.
 *
 * Cafe markers are rendered by WebGL — a single GeoJSON source + circle / symbol
 * layers — instead of ~200 DOM <button> markers. Filtering / typing only calls
 * `source.setData()`; the active cafe is drawn by dedicated filtered layers on top.
 */
import { useEffect, useRef } from "react";
import mapboxgl from "mapbox-gl";
import "mapbox-gl/dist/mapbox-gl.css";
import { HugeiconsIcon } from "@hugeicons/react";
import { Navigation03Icon, Add01Icon, Remove01Icon } from "@hugeicons/core-free-icons";
import { useUserLocation } from "@/context/UserLocationContext";
import { MAPBOX_TOKEN, TAINAN_CENTER, DEFAULT_ZOOM } from "@/lib/mapbox";
import type { CafeCard } from "@/types/cafe";
import type { CafeMapProps } from "./CafeMap";

mapboxgl.accessToken = MAPBOX_TOKEN;

type ThemeName = "coffee-paper" | "coffee-roast";

function readTheme(): ThemeName {
  if (typeof document === "undefined") return "coffee-paper";
  const t = document.documentElement.getAttribute("data-theme");
  return t === "coffee-roast" ? "coffee-roast" : "coffee-paper";
}

// Marker palette — mirrors the old DOM marker CSS (bg = base-content, fg = base-100,
// active = warm amber) for each daisyUI theme in tailwind.config.js.
const PALETTE: Record<ThemeName, { bg: string; fg: string; activeBg: string; halo: string }> = {
  "coffee-paper": { bg: "#3A2F26", fg: "#FFF8EE", activeBg: "#8A5714", halo: "#FFF8EE" },
  "coffee-roast": { bg: "#D9CCB3", fg: "#1B1714", activeBg: "#D9A26B", halo: "#1B1714" },
};

// Mapbox Standard 風格的 config — 深色用 Dusk,淺色用 Dawn。
function configForTheme(theme: ThemeName) {
  return {
    lightPreset: theme === "coffee-roast" ? "dusk" : "dawn",
    theme: "default",
    showPointOfInterestLabels: false,
    showTransitLabels: false,
    // 路名與道路編號(shield)無法分開關,整體關閉以免編號像 marker 一樣搶視覺焦點。
    showRoadLabels: false,
    show3dObjects: false,
  } as const;
}

function applyStandardConfig(map: mapboxgl.Map, theme: ThemeName) {
  const cfg = configForTheme(theme);
  (Object.keys(cfg) as Array<keyof typeof cfg>).forEach((k) => {
    try {
      map.setConfigProperty("basemap", k, cfg[k] as never);
    } catch {
      // Standard style 未載入時忽略,style.load 會重試。
    }
  });
}

// Huge Icons · Coffee02 paths.
const COFFEE_PATHS = `
  <path d="M18.25 10.5H19.64C21.49 10.5 22.04 10.77 22 12.08C21.92 14.27 20.94 16.8 17 17.5"/>
  <path d="M5.95 20.61C2.57 18.02 2.07 14.34 2 10.5C1.97 8.84 2.45 8.5 4.66 8.5H15.34C17.55 8.5 18.03 8.84 18 10.5C17.93 14.34 17.43 18.02 14.05 20.61C13.09 21.35 12.28 21.5 10.92 21.5H9.08C7.72 21.5 6.91 21.35 5.95 20.61Z"/>
  <path d="M11.31 2.5C10.76 2.84 10 4 10 5.5M7.54 4C7.54 4 7 4.5 7 5.5M14 4C13.73 4.17 13.5 5 13.5 5.5"/>`;

const ICON_RATIO = 3;

function loadPinSprite(opts: {
  bg: string;
  fg: string;
  ring: string;
  radius: number;
  ringWidth: number;
  iconSize: number;
  shadowBlur: number;
  shadowOffsetY: number;
}): Promise<ImageData> {
  const { bg, fg, ring, radius, ringWidth, iconSize, shadowBlur, shadowOffsetY } = opts;
  const pad = Math.ceil(ringWidth + shadowBlur + shadowOffsetY + 2);
  const logical = (radius + pad) * 2;
  const px = logical * ICON_RATIO;
  const cx = logical / 2;
  const cy = logical / 2;

  const iconPx = Math.round(iconSize * ICON_RATIO);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="${iconPx}" height="${iconPx}" fill="none" stroke="${fg}" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${COFFEE_PATHS}</svg>`;

  return new Promise((resolve, reject) => {
    const img = new Image(iconPx, iconPx);
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = px;
      canvas.height = px;
      const ctx = canvas.getContext("2d");
      if (!ctx) return reject(new Error("no 2d context"));

      ctx.scale(ICON_RATIO, ICON_RATIO);

      // 1. Circle + drop shadow (atomic with the cup so overlapping pins stack cleanly)
      ctx.save();
      ctx.shadowColor = "rgba(0, 0, 0, 0.30)";
      ctx.shadowBlur = shadowBlur;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = shadowOffsetY;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.fillStyle = bg;
      ctx.fill();
      ctx.restore();

      // 2. Crisp ring separating overlapping circles cleanly
      if (ringWidth > 0) {
        ctx.beginPath();
        ctx.arc(cx, cy, radius - ringWidth / 2, 0, Math.PI * 2);
        ctx.strokeStyle = ring;
        ctx.lineWidth = ringWidth;
        ctx.stroke();
      }

      // 3. Coffee cup centered inside the circle
      ctx.drawImage(img, cx - iconSize / 2, cy - iconSize / 2, iconSize, iconSize);

      resolve(ctx.getImageData(0, 0, px, px));
    };
    img.onerror = reject;
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  });
}

const SOURCE_ID = "cp-cafes";
const L_PIN = "cp-cafe-pin";
const L_LABEL = "cp-cafe-label";
const L_ACTIVE_PIN = "cp-cafe-active-pin";
const L_ACTIVE_LABEL = "cp-cafe-active-label";
const CLICKABLE_LAYERS = [L_ACTIVE_PIN, L_ACTIVE_LABEL, L_PIN, L_LABEL];
const LABEL_FONT = ["DIN Pro Medium", "Arial Unicode MS Regular"];

function pinImageName(theme: ThemeName, active: boolean) {
  return active ? `cp-pin-active-${theme}` : `cp-pin-${theme}`;
}

function toGeoJSON(cafes: CafeCard[]): GeoJSON.FeatureCollection<GeoJSON.Point> {
  return {
    type: "FeatureCollection",
    features: cafes.map((c) => ({
      type: "Feature",
      id: c.id,
      geometry: { type: "Point", coordinates: [c.lng, c.lat] },
      properties: { id: c.id, name: c.name },
    })),
  };
}

const NO_MATCH = "__none__";
function activeFilter(id: string | null): mapboxgl.FilterSpecification {
  return ["==", ["get", "id"], id ?? NO_MATCH];
}
function inactiveFilter(id: string | null): mapboxgl.FilterSpecification {
  return ["!=", ["get", "id"], id ?? NO_MATCH];
}

function addCafeLayers(map: mapboxgl.Map, theme: ThemeName) {
  const p = PALETTE[theme];
  map.addSource(SOURCE_ID, { type: "geojson", data: toGeoJSON([]), promoteId: "id" });
  // `slot: "top"` keeps markers above Standard-style basemap content.
  // `*-emissive-strength: 1` prevents Mapbox Standard's `dusk` (dark mode)
  // 3D lighting from dimming marker pins and labels into muddy brown.
  // Each pin sprite bakes shadow + circle + cup atomically so overlapping
  // markers stack one circle cleanly above another instead of stacking cups.
  map.addLayer({
    id: L_PIN,
    type: "symbol",
    source: SOURCE_ID,
    slot: "top",
    filter: inactiveFilter(null),
    layout: {
      "icon-image": pinImageName(theme, false),
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
    },
    paint: {
      "icon-emissive-strength": 1,
    },
  });
  map.addLayer({
    id: L_LABEL,
    type: "symbol",
    source: SOURCE_ID,
    slot: "top",
    minzoom: 13,
    filter: inactiveFilter(null),
    layout: {
      "text-field": ["get", "name"],
      "text-font": LABEL_FONT,
      "text-size": 13,
      "text-anchor": "top",
      "text-offset": [0, 1.45],
      "text-max-width": 11,
      "text-optional": true,
    },
    paint: {
      "text-color": p.bg,
      "text-halo-color": p.halo,
      "text-halo-width": 1.6,
      "text-emissive-strength": 1,
    },
  });
  // Active cafe — drawn last, larger, always visible.
  map.addLayer({
    id: L_ACTIVE_PIN,
    type: "symbol",
    source: SOURCE_ID,
    slot: "top",
    filter: activeFilter(null),
    layout: {
      "icon-image": pinImageName(theme, true),
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
    },
    paint: {
      "icon-emissive-strength": 1,
    },
  });
  map.addLayer({
    id: L_ACTIVE_LABEL,
    type: "symbol",
    source: SOURCE_ID,
    slot: "top",
    filter: activeFilter(null),
    layout: {
      "text-field": ["get", "name"],
      "text-font": LABEL_FONT,
      "text-size": 14,
      "text-anchor": "top",
      "text-offset": [0, 1.6],
      "text-max-width": 12,
      "text-allow-overlap": true,
      "text-ignore-placement": true,
    },
    paint: {
      "text-color": p.activeBg,
      "text-halo-color": p.halo,
      "text-halo-width": 1.8,
      "text-emissive-strength": 1,
    },
  });
}

function applyLayerTheme(map: mapboxgl.Map, theme: ThemeName) {
  if (!map.getLayer(L_PIN)) return;
  const p = PALETTE[theme];
  const normalImg = pinImageName(theme, false);
  const activeImg = pinImageName(theme, true);
  map.setPaintProperty(L_LABEL, "text-color", p.bg);
  map.setPaintProperty(L_LABEL, "text-halo-color", p.halo);
  map.setPaintProperty(L_ACTIVE_LABEL, "text-color", p.activeBg);
  map.setPaintProperty(L_ACTIVE_LABEL, "text-halo-color", p.halo);
  if (map.hasImage(normalImg)) {
    map.setLayoutProperty(L_PIN, "icon-image", normalImg);
  }
  if (map.hasImage(activeImg)) {
    map.setLayoutProperty(L_ACTIVE_PIN, "icon-image", activeImg);
  }
}

type Padding = { top: number; right: number; bottom: number; left: number };

export default function CafeMapImpl({
  cafes,
  activeId,
  userLocation,
  onMarkerClick,
  onMapClick,
  paddingBottom = 0,
  paddingLeft = 0,
  className,
  fitToCafesKey = null,
  hideZoomButtons = false,
  hideLocateButton = false,
}: CafeMapProps) {
  const { requestLocation, isLoading: isLocationLoading } = useUserLocation();
  const container = useRef<HTMLDivElement>(null);
  const mapRef = useRef<mapboxgl.Map | null>(null);
  const layersReadyRef = useRef(false);
  const userMarkerRef = useRef<mapboxgl.Marker | null>(null);
  const hasFlownToUserRef = useRef(false);
  // 進入 detail 之前的鏡頭 —— 離開 detail 時還原,延續搜尋結果的視野。
  const savedCameraRef = useRef<{ center: [number, number]; zoom: number } | null>(null);
  const prevActiveIdRef = useRef<string | null | undefined>(null);
  /** activeId we've already flown to — prevents camera jumps on unrelated re-renders. */
  const flownActiveRef = useRef<string | null>(null);
  /** fitToCafesKey we've already fitted. */
  const fittedKeyRef = useRef<string | null>(null);
  /** Target of an in-flight programmatic flyTo (re-issued if padding changes mid-flight). */
  const flyTargetRef = useRef<{ center: [number, number]; zoom: number } | null>(null);

  // 手動操作狀態與延遲 padding 套用
  const isDraggingRef = useRef(false);
  const isZoomingRef = useRef(false);
  const isInteractingRef = useRef(false);
  const pendingPaddingRef = useRef<Padding | null>(null);

  // Latest props via refs — camera effects key on ids, never on array identity.
  const cafesRef = useRef(cafes);
  cafesRef.current = cafes;
  const activeIdRef = useRef(activeId ?? null);
  activeIdRef.current = activeId ?? null;
  const paddingRef = useRef<Padding>({ top: 0, right: 0, bottom: paddingBottom, left: paddingLeft });
  paddingRef.current = { top: 0, right: 0, bottom: paddingBottom, left: paddingLeft };
  const onMarkerClickRef = useRef(onMarkerClick);
  onMarkerClickRef.current = onMarkerClick;
  const onMapClickRef = useRef(onMapClick);
  onMapClickRef.current = onMapClick;

  const findCafe = (ident: string | null) =>
    ident ? cafesRef.current.find((c) => c.id === ident || c.slug === ident) ?? null : null;

  const syncActiveFilter = () => {
    const map = mapRef.current;
    if (!map || !layersReadyRef.current) return;
    const id = findCafe(activeIdRef.current)?.id ?? null;
    const active = activeFilter(id);
    const inactive = inactiveFilter(id);
    map.setFilter(L_PIN, inactive);
    map.setFilter(L_LABEL, inactive);
    map.setFilter(L_ACTIVE_PIN, active);
    map.setFilter(L_ACTIVE_LABEL, active);
  };

  const syncData = () => {
    const map = mapRef.current;
    if (!map || !layersReadyRef.current) return;
    const src = map.getSource(SOURCE_ID) as mapboxgl.GeoJSONSource | undefined;
    src?.setData(toGeoJSON(cafesRef.current));
  };

  const handleLocateClick = () => {
    const fly = (lng: number, lat: number) =>
      mapRef.current?.flyTo({ center: [lng, lat], zoom: 14, duration: 800 });
    if (userLocation) fly(userLocation.lng, userLocation.lat);
    else requestLocation((coords) => fly(coords.lng, coords.lat));
  };

  // ─── init ────────────────────────────────────────────
  useEffect(() => {
    if (!container.current || mapRef.current) return;
    const map = new mapboxgl.Map({
      container: container.current,
      style: "mapbox://styles/mapbox/standard",
      center: TAINAN_CENTER,
      zoom: DEFAULT_ZOOM,
      // 鎖定俯視角 —— 不讓使用者拉成傾斜或旋轉。
      pitch: 0,
      maxPitch: 0,
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      attributionControl: false,
      config: { basemap: configForTheme(readTheme()) } as never,
    });
    map.addControl(new mapboxgl.AttributionControl({ compact: true }), "bottom-right");
    map.touchZoomRotate.disableRotation();
    map.setPadding(paddingRef.current);

    map.on("style.load", () => {
      applyStandardConfig(map, readTheme());
      if (!map.getSource(SOURCE_ID)) {
        addCafeLayers(map, readTheme());
        layersReadyRef.current = true;
        syncData();
        syncActiveFilter();
      }
      // Rasterize atomic pin sprites (shadow + circle + ring + cup) for both themes.
      (["coffee-paper", "coffee-roast"] as ThemeName[]).forEach((t) => {
        const p = PALETTE[t];
        const normalName = pinImageName(t, false);
        if (!map.hasImage(normalName)) {
          loadPinSprite({
            bg: p.bg,
            fg: p.fg,
            ring: p.halo,
            radius: 16,
            ringWidth: 1.25,
            iconSize: 18,
            shadowBlur: 4,
            shadowOffsetY: 1,
          })
            .then((data) => {
              if (!map.hasImage(normalName)) {
                map.addImage(normalName, data, { pixelRatio: ICON_RATIO });
                if (t === readTheme() && map.getLayer(L_PIN)) {
                  map.setLayoutProperty(L_PIN, "icon-image", normalName);
                }
              }
            })
            .catch(() => {});
        }
        const activeName = pinImageName(t, true);
        if (!map.hasImage(activeName)) {
          loadPinSprite({
            bg: p.activeBg,
            fg: p.fg,
            ring: p.halo,
            radius: 19,
            ringWidth: 2,
            iconSize: 21,
            shadowBlur: 6,
            shadowOffsetY: 2,
          })
            .then((data) => {
              if (!map.hasImage(activeName)) {
                map.addImage(activeName, data, { pixelRatio: ICON_RATIO });
                if (t === readTheme() && map.getLayer(L_ACTIVE_PIN)) {
                  map.setLayoutProperty(L_ACTIVE_PIN, "icon-image", activeName);
                }
              }
            })
            .catch(() => {});
        }
      });
    });

    // 單一 click handler:命中 cafe 圖層 → onMarkerClick,否則 → onMapClick。
    map.on("click", (e) => {
      const layers = CLICKABLE_LAYERS.filter((l) => map.getLayer(l));
      const hit = layers.length
        ? map.queryRenderedFeatures(e.point, { layers })[0]
        : undefined;
      const id = hit?.properties?.id as string | undefined;
      if (id) onMarkerClickRef.current?.(id);
      else onMapClickRef.current?.();
    });
    const setPointer = () => (map.getCanvas().style.cursor = "pointer");
    const clearPointer = () => (map.getCanvas().style.cursor = "");
    for (const l of CLICKABLE_LAYERS) {
      map.on("mouseenter", l, setPointer);
      map.on("mouseleave", l, clearPointer);
    }

    // 使用者手動拖曳 / 縮放時縮回 bottom sheet(排除 flyTo/easeTo 等程式觸發)。
    map.on("dragstart", (e) => {
      if (e.originalEvent) {
        isDraggingRef.current = true;
        isInteractingRef.current = true;
        flyTargetRef.current = null;
        onMapClickRef.current?.();
      }
    });
    map.on("zoomstart", (e) => {
      if ((e as { originalEvent?: unknown }).originalEvent) {
        isZoomingRef.current = true;
        isInteractingRef.current = true;
        flyTargetRef.current = null;
        onMapClickRef.current?.();
      }
    });
    map.on("moveend", () => {
      flyTargetRef.current = null;
    });

    const handleInteractionEnd = () => {
      if (isDraggingRef.current || isZoomingRef.current) return;
      isInteractingRef.current = false;
      const newPadding = pendingPaddingRef.current;
      if (!newPadding) return;
      pendingPaddingRef.current = null;
      // 套用延遲的 padding,同時保持使用者眼前看到的中心點不動。
      const el = map.getContainer();
      const width = el.clientWidth;
      const height = el.clientHeight;
      const ptOld = map.unproject([width / 2, height / 2]);
      map.setPadding(newPadding);
      const screenPosNew = map.project(ptOld);
      const dx = screenPosNew.x - width / 2;
      const dy = screenPosNew.y - height / 2;
      const pxNew = (width + newPadding.left - newPadding.right) / 2;
      const pyNew = (height + newPadding.top - newPadding.bottom) / 2;
      map.jumpTo({ center: map.unproject([pxNew + dx, pyNew + dy]) });
    };
    map.on("dragend", () => {
      isDraggingRef.current = false;
      handleInteractionEnd();
    });
    map.on("zoomend", () => {
      isZoomingRef.current = false;
      handleInteractionEnd();
    });

    const ro = new ResizeObserver(() => map.resize());
    ro.observe(container.current);

    // 主題切換 —— ThemeToggle 寫入 <html data-theme=...>
    const observer = new MutationObserver(() => {
      const theme = readTheme();
      applyStandardConfig(map, theme);
      applyLayerTheme(map, theme);
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

    mapRef.current = map;
    return () => {
      observer.disconnect();
      ro.disconnect();
      userMarkerRef.current?.remove();
      userMarkerRef.current = null;
      layersReadyRef.current = false;
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ─── data: WebGL source update, no DOM churn ─────────
  useEffect(() => {
    syncData();
    syncActiveFilter();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cafes]);

  // ─── fit-to-cafes —— 每個 key 只 fit 一次(等到 cafes 非空)。 ─────
  useEffect(() => {
    if (!fitToCafesKey) {
      fittedKeyRef.current = null;
      return;
    }
    const map = mapRef.current;
    if (!map || fittedKeyRef.current === fitToCafesKey || cafes.length === 0) return;
    fittedKeyRef.current = fitToCafesKey;
    // 抑制 user location 首次取得時的 auto fly-to,避免和 fitBounds 互相覆寫。
    hasFlownToUserRef.current = true;
    const pad = paddingRef.current;
    const padding = {
      top: 80,
      right: 80,
      bottom: Math.max(pad.bottom, 80),
      left: Math.max(pad.left, 80),
    };
    if (cafes.length === 1) {
      map.flyTo({ center: [cafes[0].lng, cafes[0].lat], zoom: 14.25, duration: 800, padding });
      return;
    }
    const bounds = new mapboxgl.LngLatBounds();
    cafes.forEach((c) => bounds.extend([c.lng, c.lat]));
    map.fitBounds(bounds, { padding, duration: 800, maxZoom: 14.25 });
  }, [fitToCafesKey, cafes]);

  // ─── user location marker (single DOM marker is fine) ─
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!userLocation) {
      userMarkerRef.current?.remove();
      userMarkerRef.current = null;
      hasFlownToUserRef.current = false;
      return;
    }
    if (userMarkerRef.current) {
      userMarkerRef.current.setLngLat([userLocation.lng, userLocation.lat]);
    } else {
      const el = document.createElement("div");
      el.className = "cp-user-marker";
      userMarkerRef.current = new mapboxgl.Marker({ element: el, anchor: "center" })
        .setLngLat([userLocation.lng, userLocation.lat])
        .addTo(map);
    }
    // 第一次拿到座標時飛過去一次。
    if (!activeIdRef.current && !hasFlownToUserRef.current) {
      hasFlownToUserRef.current = true;
      map.flyTo({
        center: [userLocation.lng, userLocation.lat],
        zoom: 14,
        duration: 800,
        padding: paddingRef.current,
      });
    }
  }, [userLocation]);

  // ─── persistent padding (sheet / overlay = invisible area) ───
  const isFirstPaddingApplyRef = useRef(true);
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const padding = { top: 0, right: 0, bottom: paddingBottom, left: paddingLeft };
    if (isFirstPaddingApplyRef.current) {
      map.setPadding(padding);
      isFirstPaddingApplyRef.current = false;
    } else if (isInteractingRef.current) {
      pendingPaddingRef.current = padding;
    } else if (flyTargetRef.current) {
      // 正在飛往選中的咖啡廳 → 以新 padding 重新瞄準,避免 easeTo 打斷 flyTo。
      const target = flyTargetRef.current;
      map.flyTo({ ...target, duration: 600, padding });
      flyTargetRef.current = target;
    } else {
      map.easeTo({ padding, duration: 480 });
    }
  }, [paddingBottom, paddingLeft]);

  // ─── active cafe: highlight + camera (keyed on activeId, not cafes) ───
  useEffect(() => {
    syncActiveFilter();
    const map = mapRef.current;
    const prev = prevActiveIdRef.current;
    const current = activeId ?? null;
    prevActiveIdRef.current = current;

    // activeId 由有變無 → 還原到進入詳細頁前的鏡頭。
    if (prev && !current) {
      flownActiveRef.current = null;
      if (map && savedCameraRef.current) {
        const { center, zoom } = savedCameraRef.current;
        savedCameraRef.current = null;
        if (!isInteractingRef.current) {
          map.flyTo({ center, zoom, duration: 600, padding: paddingRef.current });
        }
      }
      return;
    }
    if (!current || !map) return;
    if (current !== prev && !prev && !savedCameraRef.current) {
      // 由無變有 → 暫存當前鏡頭;detail 內切換到另一家時不覆寫。
      const c = map.getCenter();
      savedCameraRef.current = { center: [c.lng, c.lat], zoom: map.getZoom() };
    }
    if (flownActiveRef.current === current) return;
    // cafes 可能還沒包含這家(detail 還在載入)→ 等 cafes 更新後再飛。
    const cafe = findCafe(current);
    if (!cafe) return;
    flownActiveRef.current = current;
    // 使用者正在手勢操作時不要搶鏡頭。
    if (isInteractingRef.current) return;

    const target = { center: [cafe.lng, cafe.lat] as [number, number], zoom: 16 };
    map.flyTo({ ...target, duration: 600, padding: paddingRef.current });
    // 在 flyTo 之後才設定 —— flyTo 內部 stop() 前一段動畫時會同步觸發 moveend 清空它。
    flyTargetRef.current = target;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, cafes]);

  return (
    <div className={`relative h-full w-full bg-base-200 ${className ?? ""}`}>
      <div ref={container} className="h-full w-full" />
      {!hideZoomButtons && (
        <div className="absolute right-2.5 top-2.5 z-10 flex flex-col gap-2">
          <div className="flex flex-col rounded-lg shadow-md border border-base-content/10 overflow-hidden bg-base-100">
            <button
              type="button"
              onClick={() => mapRef.current?.zoomIn()}
              className="btn btn-square btn-sm border-0 bg-base-100 text-base-content hover:bg-base-200 transition-colors duration-200 rounded-none h-8 w-8"
              aria-label="放大"
              title="放大"
            >
              <HugeiconsIcon icon={Add01Icon} size={16} strokeWidth={1.5} />
            </button>
            <div className="h-[1px] bg-base-content/10 w-full" />
            <button
              type="button"
              onClick={() => mapRef.current?.zoomOut()}
              className="btn btn-square btn-sm border-0 bg-base-100 text-base-content hover:bg-base-200 transition-colors duration-200 rounded-none h-8 w-8"
              aria-label="縮小"
              title="縮小"
            >
              <HugeiconsIcon icon={Remove01Icon} size={16} strokeWidth={1.5} />
            </button>
          </div>
        </div>
      )}

      {!hideLocateButton && (
        <button
          type="button"
          onClick={handleLocateClick}
          className="absolute right-2.5 z-10 btn btn-square btn-sm border border-base-content/10 bg-base-100 shadow-md text-base-content hover:bg-base-200 transition-all duration-200 h-10 w-10"
          style={{ bottom: `${paddingBottom + 12}px` }}
          aria-label="回到現在位置"
          title="回到現在位置"
        >
          {isLocationLoading ? (
            <span className="loading loading-spinner loading-xs text-base-content/70" />
          ) : (
            <HugeiconsIcon icon={Navigation03Icon} size={18} strokeWidth={1.5} />
          )}
        </button>
      )}
    </div>
  );
}
