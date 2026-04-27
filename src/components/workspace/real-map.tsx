"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type {
  DivIcon,
  LatLngBounds,
  LatLngExpression,
  LayerGroup,
  LeafletMouseEvent,
  Map as LeafletMapInstance,
  Marker,
  Polyline,
  TileLayer,
} from "leaflet";
import "leaflet/dist/leaflet.css";
import type { PlanStop, TrafficProfile } from "@/features/workspace/types";
import { wgs84ToGcj02 } from "@/lib/coord-convert";

type Leg = {
  profile: TrafficProfile;
  geometry?: string | null;
  distanceMeters: number;
  durationSeconds: number;
};

type StopKind = PlanStop["type"];

type MapStop = {
  id: string;
  title: string;
  latitude: number;
  longitude: number;
  stopIndex: number;
  /** 行程点类型：决定地图上的图案 */
  kind: StopKind;
  /** 高德 place 检索得到的 GCJ-02；存在时在高德底图上优先用于打点，与瓦片一致 */
  mapGcj?: { latitude: number; longitude: number };
};

/** 地图图钉：类型色 + 简洁 SVG（currentColor） */
const STOP_KIND_THEME: Record<
  StopKind,
  { label: string; stroke: string; soft: string; svg: string }
> = {
  sight: {
    label: "景点",
    stroke: "#0d9488",
    soft: "#ccfbf1",
    svg: '<svg class="rm-pin-svg" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M12 4 5 20h14L12 4z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><circle cx="12" cy="14" r="1.75" fill="currentColor"/></svg>',
  },
  food: {
    label: "餐饮",
    stroke: "#c2410c",
    soft: "#ffedd5",
    svg: '<svg class="rm-pin-svg" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M6 11c0-3 2.7-5.5 6-5.5S18 8 18 11v6H6v-6z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M9 17v4M15 17v4" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  },
  hotel: {
    label: "住宿",
    stroke: "#7c3aed",
    soft: "#ede9fe",
    svg: '<svg class="rm-pin-svg" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M4 20V10l3-2 5 3 5-3 3 2v10" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M9 20v-6h6v6" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
  },
  transport: {
    label: "交通",
    stroke: "#1d4ed8",
    soft: "#dbeafe",
    svg: '<svg class="rm-pin-svg" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="4" y="7" width="16" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="8" cy="19" r="1.75" fill="currentColor"/><circle cx="16" cy="19" r="1.75" fill="currentColor"/><path d="M7 11h10" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/></svg>',
  },
};

function normalizeStopKind(raw: unknown): StopKind {
  if (raw === "sight" || raw === "food" || raw === "hotel" || raw === "transport") {
    return raw;
  }
  return "sight";
}

export type MapDay = {
  id: string;
  label: string;
  colorIndex: number;
  stops: MapStop[];
  legs: Leg[];
};

export type RealMapProps = {
  days: MapDay[];
  focusedDayId: string | null;
  highlightedStopId: string | null;
  /** 为 false 时只画地点圆点，不画段间连线与交通方式徽标（地点方案阶段） */
  interStopLinks?: boolean;
  /** 为 false 时地图不展示顺序号（地点方案池阶段无顺序含义） */
  showStopOrder?: boolean;
  showAllDays?: boolean;
  onSelectStop?: (dayId: string, stopId: string, anchor?: { x: number; y: number }) => void;
  onSelectDay?: (dayId: string) => void;
  onClearSelection?: () => void;
  tileConfig: {
    /** `amap`：高德 GCJ-02 栅格瓦片，需将存库的 WGS84 坐标加密后再绘制 */
    basemap?: "osm" | "amap";
    tileUrl: string;
    tileAttribution: string;
    tileSubdomains: string;
    maxZoom: number;
    defaultCenter: { latitude: number; longitude: number };
    defaultZoom: number;
  } | null;
};

const ROUTE_COLORS = ["#0e4d3e", "#b8541a", "#4f6dbf"];
const MODE_ICON: Record<TrafficProfile, string> = {
  driving: "🚗",
  walking: "🚶",
  cycling: "🚴",
  bus: "🚌",
  rail: "🚄",
  metro: "🚇",
  flight: "✈️",
};
const MODE_LABEL: Record<TrafficProfile, string> = {
  driving: "驾车",
  walking: "步行",
  cycling: "骑行",
  bus: "公交",
  rail: "高铁",
  metro: "地铁",
  flight: "飞机",
};
const MODE_DASH_ARRAY: Partial<Record<TrafficProfile, string>> = {
  walking: "3 6",
  cycling: "10 5",
  bus: "6 6",
  rail: "18 4 4 4",
  metro: "4 4",
  flight: "14 8",
};

function escapeHtml(text: string) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function decodePolyline(encoded: string): Array<[number, number]> {
  const coordinates: Array<[number, number]> = [];
  let index = 0;
  let latitude = 0;
  let longitude = 0;

  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let byte = 0;

    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);

    latitude += result & 1 ? ~(result >> 1) : result >> 1;

    shift = 0;
    result = 0;

    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);

    longitude += result & 1 ? ~(result >> 1) : result >> 1;
    coordinates.push([latitude / 1e5, longitude / 1e5]);
  }

  return coordinates;
}

/**
 * 与瓦片数据源一致的「展示用」坐标系。
 * - OSM / Carto 等：存库 WGS84 与 Leaflet 默认 CRS 一致，不做偏移。
 * - 高德栅格：瓦片按 GCJ-02 绘制，必须把 WGS84 加密成 GCJ 再交给 Leaflet，否则标记会偏几百米。
 *
 * 仅用 `basemap` 字段不可靠（旧配置、或 tileConfig 异步晚到），故以 **tileUrl 为主**、basemap 为辅。
 */
function effectiveBasemap(
  tileConfig: RealMapProps["tileConfig"],
): "osm" | "amap" {
  if (!tileConfig?.tileUrl) return "osm";
  const url = tileConfig.tileUrl.toLowerCase();
  if (
    url.includes("openstreetmap.org") ||
    url.includes("cartocdn.com") ||
    url.includes("cartodb") ||
    url.includes("stamen") ||
    url.includes("tile.openstreetmap")
  ) {
    return "osm";
  }
  if (url.includes("autonavi.com") || url.includes("amap.com") || url.includes("gaode")) {
    return "amap";
  }
  return tileConfig.basemap === "amap" ? "amap" : "osm";
}

/** 高德底图与数据 WGS84 不一致时，将展示坐标转为 GCJ-02 与瓦片对齐。 */
function toDisplayLatLng(
  basemap: "osm" | "amap",
  lat: number,
  lng: number,
): [number, number] {
  if (basemap !== "amap") return [lat, lng];
  const g = wgs84ToGcj02(lng, lat);
  return [g.latitude, g.longitude];
}

function formatDistance(meters: number) {
  if (!Number.isFinite(meters) || meters <= 0) {
    return "—";
  }
  if (meters < 1000) {
    return `${Math.round(meters)} m`;
  }
  return `${(meters / 1000).toFixed(meters >= 10_000 ? 0 : 1)} km`;
}

function formatDuration(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return "—";
  }
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} 小时` : `${hours} 小时${rest}分`;
}

export function RealMap({
  days,
  focusedDayId,
  highlightedStopId,
  interStopLinks = true,
  showStopOrder = true,
  showAllDays = false,
  onSelectStop,
  onSelectDay,
  onClearSelection,
  tileConfig,
}: RealMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<LeafletMapInstance | null>(null);
  const tileLayerRef = useRef<TileLayer | null>(null);
  const layerGroupRef = useRef<LayerGroup | null>(null);
  const stopMarkerRefs = useRef<Map<string, Marker>>(new Map());
  const suppressNextMapClickRef = useRef(false);
  const onClearSelectionRef = useRef<RealMapProps["onClearSelection"]>(onClearSelection);
  /** 避免 tileConfig 引用抖动时反复 setView 抢用户视角 */
  const lastMapSyncKeyRef = useRef<string>("");
  const [isReady, setIsReady] = useState(false);
  const [leaflet, setLeaflet] = useState<typeof import("leaflet") | null>(null);

  const basemap = useMemo(() => effectiveBasemap(tileConfig), [tileConfig]);

  useEffect(() => {
    onClearSelectionRef.current = onClearSelection;
  }, [onClearSelection]);

  const normalizedDays = useMemo(() => {
    return days
      .map((day) => ({
        ...day,
        stops: day.stops.filter(
          (stop) => Number.isFinite(stop.latitude) && Number.isFinite(stop.longitude),
        ),
      }))
      .filter((day) => day.stops.length > 0);
  }, [days]);

  const renderedDays = useMemo(() => {
    if (showAllDays || !focusedDayId) {
      return normalizedDays;
    }
    const match = normalizedDays.find((day) => day.id === focusedDayId);
    return match ? [match] : normalizedDays.slice(0, 1);
  }, [normalizedDays, showAllDays, focusedDayId]);

  const hasCoordinates = renderedDays.length > 0;

  // lazy load leaflet (client only)
  useEffect(() => {
    let cancelled = false;
    import("leaflet").then((mod) => {
      if (!cancelled) {
        setLeaflet(mod);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Initialise map once leaflet is loaded and we have a container
  useEffect(() => {
    if (!leaflet || !containerRef.current || mapRef.current) {
      return;
    }
    const wgsCenter: [number, number] = tileConfig
      ? [tileConfig.defaultCenter.latitude, tileConfig.defaultCenter.longitude]
      : [30.2741, 120.1551];
    const crs = effectiveBasemap(tileConfig);
    const defaultCenter: LatLngExpression = toDisplayLatLng(crs, wgsCenter[0], wgsCenter[1]);
    const defaultZoom = tileConfig?.defaultZoom ?? 11;

    const instance = leaflet.map(containerRef.current, {
      center: defaultCenter,
      zoom: defaultZoom,
      zoomControl: true,
      attributionControl: true,
    });
    instance.on("click", () => {
      if (suppressNextMapClickRef.current) {
        suppressNextMapClickRef.current = false;
        return;
      }
      onClearSelectionRef.current?.();
    });
    mapRef.current = instance;
    layerGroupRef.current = leaflet.layerGroup().addTo(instance);
    setIsReady(true);

    return () => {
      instance.remove();
      mapRef.current = null;
      layerGroupRef.current = null;
      tileLayerRef.current = null;
      stopMarkerRefs.current.clear();
    };
  }, [leaflet, tileConfig]);

  // tileConfig 常晚于地图首帧；配置到达或底图 URL/坐标系变化时，按真实底图系修正中心。
  useEffect(() => {
    if (!leaflet || !mapRef.current || !tileConfig) return;
    const crs = effectiveBasemap(tileConfig);
    const syncKey = [
      crs,
      tileConfig.tileUrl,
      tileConfig.defaultCenter.latitude,
      tileConfig.defaultCenter.longitude,
      tileConfig.defaultZoom ?? "",
    ].join("|");
    if (lastMapSyncKeyRef.current === syncKey) return;
    lastMapSyncKeyRef.current = syncKey;
    const center = toDisplayLatLng(
      crs,
      tileConfig.defaultCenter.latitude,
      tileConfig.defaultCenter.longitude,
    );
    mapRef.current.setView(center, tileConfig.defaultZoom ?? mapRef.current.getZoom(), {
      animate: false,
    });
  }, [leaflet, tileConfig]);

  // (Re)build the tile layer whenever the tile config changes
  useEffect(() => {
    if (!leaflet || !mapRef.current || !tileConfig) {
      return;
    }
    if (tileLayerRef.current) {
      tileLayerRef.current.remove();
      tileLayerRef.current = null;
    }
    tileLayerRef.current = leaflet
      .tileLayer(tileConfig.tileUrl, {
        attribution: tileConfig.tileAttribution,
        subdomains: tileConfig.tileSubdomains || "abc",
        maxZoom: tileConfig.maxZoom || 19,
      })
      .addTo(mapRef.current);
  }, [leaflet, tileConfig]);

  // Leaflet does not auto-detect flex / sidebar / responsive container resizes.
  // Without invalidateSize(), tiles and hit areas can remain in the old viewport.
  useEffect(() => {
    if (!mapRef.current || !containerRef.current) {
      return;
    }

    let frame = 0;
    const container = containerRef.current;
    const map = mapRef.current;

    const syncSize = () => {
      frame = 0;
      if (!container.isConnected) {
        return;
      }
      const { width, height } = container.getBoundingClientRect();
      if (width <= 0 || height <= 0) {
        return;
      }
      map.invalidateSize({ pan: false, debounceMoveend: true });
    };

    const scheduleSync = () => {
      if (frame) {
        cancelAnimationFrame(frame);
      }
      frame = requestAnimationFrame(syncSize);
    };

    scheduleSync();

    if (typeof ResizeObserver === "undefined") {
      return () => {
        if (frame) {
          cancelAnimationFrame(frame);
        }
      };
    }

    const observer = new ResizeObserver(() => {
      scheduleSync();
    });
    observer.observe(container);

    return () => {
      observer.disconnect();
      if (frame) {
        cancelAnimationFrame(frame);
      }
    };
  }, [isReady]);

  // Render routes & markers when data changes
  useEffect(() => {
    if (!leaflet || !mapRef.current || !layerGroupRef.current) {
      return;
    }

    layerGroupRef.current.clearLayers();
    stopMarkerRefs.current.clear();

    if (!hasCoordinates) {
      return;
    }

    const allPoints: Array<[number, number]> = [];

    renderedDays.forEach((day) => {
      const color = ROUTE_COLORS[day.colorIndex % ROUTE_COLORS.length];
      const isFocused = focusedDayId ? day.id === focusedDayId : true;
      const opacity = showAllDays && focusedDayId && !isFocused ? 0.3 : 0.95;

      if (interStopLinks) {
        for (let i = 0; i < day.stops.length - 1; i += 1) {
          const from = day.stops[i];
          const to = day.stops[i + 1];
          const leg = day.legs[i];
          const rawPoints: Array<[number, number]> =
            typeof leg?.geometry === "string" && leg.geometry
              ? decodePolyline(leg.geometry)
              : [
                  [from.latitude, from.longitude],
                  [to.latitude, to.longitude],
                ];
          const points = rawPoints.map(([la, ln]) => toDisplayLatLng(basemap, la, ln));
          if (points.length < 2) {
            continue;
          }
          allPoints.push(...points);
          const profile: TrafficProfile = leg?.profile ?? "driving";

          const polyline: Polyline = leaflet.polyline(points as LatLngExpression[], {
            color,
            weight: isFocused ? 5 : 4,
            opacity,
            dashArray: MODE_DASH_ARRAY[profile],
            lineJoin: "round",
            lineCap: "round",
          });
          polyline.addTo(layerGroupRef.current!);
          polyline.on("click", () => {
            suppressNextMapClickRef.current = true;
            onSelectDay?.(day.id);
          });

          // Mid-point mode chip (only for focused day to avoid clutter)
          const midIndex = Math.floor(points.length / 2);
          const midPoint = points[midIndex];
          if (midPoint && isFocused) {
            const chipIcon: DivIcon = leaflet.divIcon({
              className: "",
              html: `<div class="rm-mode-chip rm-mode-${profile}" style="--rm-color:${color}" aria-label="${MODE_LABEL[profile]}">${MODE_ICON[profile]}</div>`,
              iconSize: [26, 26],
              iconAnchor: [13, 13],
            });
            const chipMarker: Marker = leaflet.marker(midPoint as LatLngExpression, {
              icon: chipIcon,
              interactive: true,
              keyboard: false,
            });
            chipMarker.bindTooltip(
              `${MODE_LABEL[profile]} · ${formatDistance(leg?.distanceMeters ?? 0)} / ${formatDuration(leg?.durationSeconds ?? 0)}`,
              { direction: "top", offset: [0, -8], className: "rm-mode-tooltip" },
            );
            chipMarker.addTo(layerGroupRef.current!);
          }
        }
      }

      day.stops.forEach((stop) => {
        const seqNumber = stop.stopIndex + 1;
        const isHighlighted = highlightedStopId === stop.id;
        const kind = normalizeStopKind(stop.kind);
        const theme = STOP_KIND_THEME[kind];
        const [dLat, dLng] =
          basemap === "amap" && stop.mapGcj
            ? [stop.mapGcj.latitude, stop.mapGcj.longitude]
            : toDisplayLatLng(basemap, stop.latitude, stop.longitude);
        allPoints.push([dLat, dLng]);

        const ariaLabelText = `${showStopOrder ? `${seqNumber}. ` : ""}${theme.label} · ${stop.title}`;
        const safeTitle = escapeHtml(stop.title);
        const safeLabel = escapeHtml(day.label);

        const pinIcon: DivIcon = leaflet.divIcon({
          className: "rm-stop-pin-leaflet",
          html: `<div class="rm-stop-pin-card rm-stop-pin--${kind}${showStopOrder ? "" : " rm-stop-pin--pool"}${isHighlighted ? " rm-stop-pin--highlight" : ""}${isFocused ? "" : " rm-stop-pin--dim"}" style="--pin-stroke:${theme.stroke};--pin-soft:${theme.soft};--rm-day-color:${color}" role="img" aria-label="${escapeHtml(ariaLabelText)}"><div class="rm-stop-pin-icon-slot">${theme.svg}</div><div class="rm-stop-pin-title">${safeTitle}</div></div>`,
          iconSize: [104, 68],
          iconAnchor: [52, 68],
        });
        const marker: Marker = leaflet.marker([dLat, dLng] as LatLngExpression, {
          icon: pinIcon,
          interactive: true,
          keyboard: false,
        });
        marker.addTo(layerGroupRef.current!);
        marker.on("click", (event: LeafletMouseEvent) => {
          suppressNextMapClickRef.current = true;
          onSelectStop?.(day.id, stop.id, {
            x: event.originalEvent.clientX,
            y: event.originalEvent.clientY,
          });
        });
        const labelColor = theme.stroke;
        if (isFocused) {
          const primaryLabel = showStopOrder
            ? `<div class="rm-stop-label rm-stop-label--permanent" style="--rm-color:${labelColor}"><em>${seqNumber}</em><span>${safeTitle}</span></div>`
            : `<div class="rm-stop-label rm-stop-label--permanent rm-stop-label--pool" style="--rm-color:${labelColor}"><span class="rm-stop-kind-tag">${escapeHtml(theme.label)}</span><span>${safeTitle}</span></div>`;
          marker.bindTooltip(
            `<div class="rm-stop-label-stack">${primaryLabel}<div class="rm-stop-label-day">${safeLabel}</div></div>`,
            {
              permanent: true,
              direction: "right",
              offset: [12, 0],
              opacity: 1,
              className: "rm-stop-label-tooltip",
            },
          );
        } else {
          const tip = showStopOrder
            ? `<strong>${seqNumber}. ${safeTitle}</strong><br/><small>${safeLabel}</small>`
            : `<strong>${safeTitle}</strong><br/><small>${escapeHtml(theme.label)} · ${safeLabel}</small>`;
          marker.bindTooltip(tip, { direction: "top", offset: [0, -6] });
        }

        stopMarkerRefs.current.set(stop.id, marker);
      });
    });

    if (allPoints.length > 0) {
      const bounds: LatLngBounds = leaflet.latLngBounds(allPoints as LatLngExpression[]);
      if (bounds.isValid()) {
        mapRef.current.fitBounds(bounds, { padding: [32, 32], maxZoom: 15 });
      }
    }
  }, [
    leaflet,
    isReady,
    renderedDays,
    hasCoordinates,
    interStopLinks,
    showStopOrder,
    focusedDayId,
    highlightedStopId,
    showAllDays,
    onSelectStop,
    onSelectDay,
    basemap,
  ]);

  // Pan to highlighted stop
  useEffect(() => {
    if (!mapRef.current || !highlightedStopId) {
      return;
    }
    const marker = stopMarkerRefs.current.get(highlightedStopId);
    if (!marker) {
      return;
    }
    mapRef.current.panTo(marker.getLatLng(), { animate: true });
  }, [highlightedStopId]);

  return (
    <div className="real-map-wrapper">
      <div ref={containerRef} className="real-map" role="application" aria-label="真实地图" />
      {!hasCoordinates ? (
        <div className="real-map-empty">
          <strong>暂无可投影的坐标</strong>
          <span>继续补充点位（地理位置）后，路线会直接渲染在真实地图上。</span>
        </div>
      ) : null}
    </div>
  );
}
