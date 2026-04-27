"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type {
  ConversationSession,
  DayPlan,
  EditableStopDraft,
  PlanStop,
  PoiApplyPayload,
  PoiSearchHit,
  TrafficProfile,
} from "@/features/workspace/types";
import { searchMapPois } from "@/features/workspace/api";
import { RealMap, type MapDay } from "@/components/workspace/real-map";

type TileConfig = {
  basemap?: "osm" | "amap";
  tileUrl: string;
  tileAttribution: string;
  tileSubdomains: string;
  maxZoom: number;
  defaultCenter: { latitude: number; longitude: number };
  defaultZoom: number;
};

type DragState = {
  dayId: string;
  stopId: string;
};

type DropState = {
  dayId: string;
  stopId: string;
};

type PoolResizeHandle = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

type HighlightTarget = {
  dayId: string;
  stopId: string;
};

type PlanPanelProps = {
  activeSession: ConversationSession | null;
  isMutatingStops?: boolean;
  isReordering?: boolean;
  onInsertStop?: (
    dayId: string,
    stop: EditableStopDraft,
    targetStopId?: string,
  ) => Promise<void> | void;
  onMoveStop?: (
    dayId: string,
    stopId: string,
    targetDayId: string,
  ) => Promise<void> | void;
  onRemoveStop?: (dayId: string, stopId: string) => Promise<void> | void;
  onUpdateStop?: (
    dayId: string,
    stopId: string,
    stop: EditableStopDraft,
  ) => Promise<void> | void;
  onUpdateLegProfile?: (
    dayId: string,
    legIndex: number,
    profile: TrafficProfile,
  ) => Promise<void> | void;
  isComputingRoutes?: boolean;
  onComputeRoutes?: () => Promise<void> | void;
  isConfirmingLocations?: boolean;
  onConfirmLocationPlan?: () => Promise<void> | void;
  onReopenLocationPlan?: () => Promise<void> | void;
  onApplyPoi?: (payload: {
    dayId: string;
    stopId?: string;
    targetStopId?: string;
    poi: PoiApplyPayload;
  }) => Promise<void> | void;
  onRefreshAllStopLocations?: () => Promise<void> | void;
  onRefreshStopLocation?: (dayId: string, stopId: string) => Promise<void> | void;
  reorderError?: string | null;
  defaultTrafficProfile?: TrafficProfile;
  onReorderStops?: (
    dayId: string,
    orderedStopIds: string[],
    profile?: TrafficProfile,
  ) => Promise<void> | void;
  tileConfig?: TileConfig | null;
};

const TRANSPORT_OPTIONS: Array<{
  profile: TrafficProfile;
  label: string;
  icon: string;
}> = [
  { profile: "driving", label: "驾车", icon: "🚗" },
  { profile: "walking", label: "步行", icon: "🚶" },
  { profile: "cycling", label: "骑行", icon: "🚴" },
  { profile: "bus", label: "公交", icon: "🚌" },
  { profile: "rail", label: "高铁", icon: "🚄" },
  { profile: "metro", label: "地铁", icon: "🚇" },
  { profile: "flight", label: "飞机", icon: "✈️" },
];

function getProfileLabel(profile: TrafficProfile) {
  return TRANSPORT_OPTIONS.find((option) => option.profile === profile)?.label ?? "驾车";
}

function getProfileIcon(profile: TrafficProfile) {
  return TRANSPORT_OPTIONS.find((option) => option.profile === profile)?.icon ?? "🚗";
}

function recommendProfileFromDistance(distanceMeters: number): TrafficProfile {
  if (!Number.isFinite(distanceMeters) || distanceMeters <= 0) {
    return "driving";
  }

  if (distanceMeters < 1200) {
    return "walking";
  }

  if (distanceMeters < 5000) {
    return "cycling";
  }

  if (distanceMeters < 30_000) {
    return "driving";
  }

  if (distanceMeters < 150_000) {
    return "rail";
  }

  return "flight";
}

function formatLegDistance(distanceMeters: number) {
  if (!Number.isFinite(distanceMeters) || distanceMeters <= 0) {
    return "距离待估";
  }
  if (distanceMeters < 1000) {
    return `${Math.round(distanceMeters)} 米`;
  }
  return `${(distanceMeters / 1000).toFixed(distanceMeters >= 10_000 ? 0 : 1)} 公里`;
}

function formatLegDuration(durationSeconds: number) {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return "耗时待估";
  }
  const minutes = Math.round(durationSeconds / 60);
  if (minutes < 60) {
    return `${minutes} 分`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} 小时` : `${hours} 小时 ${rest} 分`;
}

function moveStop(stops: PlanStop[], fromIndex: number, toIndex: number) {
  if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) {
    return stops;
  }

  const nextStops = [...stops];
  const [movedStop] = nextStops.splice(fromIndex, 1);

  if (!movedStop) {
    return stops;
  }

  nextStops.splice(toIndex, 0, movedStop);
  return nextStops;
}

function buildStopSequenceSummary(stops: PlanStop[], withOrder: boolean) {
  if (stops.length === 0) {
    return "";
  }
  if (withOrder) {
    return stops.map((stop, index) => `${index + 1}.${stop.title}`).join(" → ");
  }
  return stops.map((stop) => stop.title).join(" · ");
}

function guessCityForPoiSearch(destination: string): string | undefined {
  const t = destination.trim();
  if (!t) {
    return undefined;
  }
  const head = t.split(/[,，]/)[0]?.trim();
  return head || undefined;
}

function hitToPoiPayload(hit: PoiSearchHit): PoiApplyPayload {
  return {
    name: hit.name,
    latitude: hit.latitude,
    longitude: hit.longitude,
    amapPoiId: hit.id,
    locationGcj: hit.locationGcj,
    description: hit.address ? `${hit.name} · ${hit.address}` : hit.name,
  };
}

/** 某日已有至少两个带坐标点，但尚无可用路段结果（待用户点击「生成路线规划」）。 */
function planNeedsRouteComputation(plan: ConversationSession["plan"]): boolean {
  return plan.days.some((day) => {
    const located = day.stops.filter((s) => s.location);
    if (located.length < 2) {
      return false;
    }
    const legs = day.routeMeta?.legs;
    if (!legs || legs.length === 0) {
      return true;
    }
    return !legs.some(
      (leg) =>
        (typeof leg.distanceMeters === "number" && leg.distanceMeters > 0) ||
        (typeof leg.geometry === "string" && leg.geometry.length > 2),
    );
  });
}

/** 落库/接口偶发非预期 shape 时避免把对象拼进 fetch key 或 JSON */
function safeStopTitleForMap(stop: PlanStop): string {
  const t = stop.title as unknown;
  return typeof t === "string" ? t : "";
}

function safeStopTypeForMap(stop: PlanStop): PlanStop["type"] | undefined {
  const v = stop.type as unknown;
  return v === "sight" || v === "food" || v === "hotel" || v === "transport" ? v : undefined;
}

export function PlanPanel({
  activeSession,
  isMutatingStops = false,
  isReordering = false,
  onInsertStop,
  onMoveStop,
  onRemoveStop,
  onUpdateStop,
  onUpdateLegProfile,
  isComputingRoutes = false,
  onComputeRoutes,
  isConfirmingLocations = false,
  onConfirmLocationPlan,
  onReopenLocationPlan,
  onApplyPoi,
  onRefreshAllStopLocations,
  onRefreshStopLocation,
  reorderError = null,
  defaultTrafficProfile = "driving",
  onReorderStops,
  tileConfig = null,
}: PlanPanelProps) {
  const trafficProfile = defaultTrafficProfile;
  const [dragState, setDragState] = useState<DragState | null>(null);
  const [dropState, setDropState] = useState<DropState | null>(null);
  const [previewOrders, setPreviewOrders] = useState<Record<string, PlanStop[]>>({});
  const [highlightTarget, setHighlightTarget] = useState<HighlightTarget | null>(null);
  const [activeMapDayId, setActiveMapDayId] = useState<string | null>(null);
  const [insertDrafts, setInsertDrafts] = useState<Record<string, EditableStopDraft>>({});
  const [editingStopIds, setEditingStopIds] = useState<Record<string, string | null>>({});
  const [editDrafts, setEditDrafts] = useState<Record<string, EditableStopDraft>>({});
  const [moveTargets, setMoveTargets] = useState<Record<string, string>>({});
  const [showAllDays, setShowAllDays] = useState(false);
  const [collapsedDays, setCollapsedDays] = useState<Record<string, boolean>>({});
  const [showMapDetails, setShowMapDetails] = useState(false);
  const [showMapOverlay, setShowMapOverlay] = useState(true);
  /** 高德底图下由 place/text 再解析的 GCJ 坐标，与瓦片对齐 */
  const [amapGcjByStopId, setAmapGcjByStopId] = useState<
    Record<string, { latitude: number; longitude: number }>
  >({});
  const [poiQuery, setPoiQuery] = useState("");
  const [poiResults, setPoiResults] = useState<PoiSearchHit[]>([]);
  const [poiSearchLoading, setPoiSearchLoading] = useState(false);
  const [poiSearchError, setPoiSearchError] = useState<string | null>(null);
  const [poiSearchDayId, setPoiSearchDayId] = useState("");
  const [showPoiCorrectionModal, setShowPoiCorrectionModal] = useState(false);
  const [poiReplaceTarget, setPoiReplaceTarget] = useState<{
    dayId: string;
    stopId: string;
  } | null>(null);
  /** 地点方案阶段：地点清单以地图旁侧边栏展示 */
  const [showPoolStopsSidebar, setShowPoolStopsSidebar] = useState(true);
  const [poolPanelPosition, setPoolPanelPosition] = useState<{ x: number; y: number } | null>(null);
  const [poolPanelSize, setPoolPanelSize] = useState<{ width: number; height: number } | null>(null);
  const [poolPanelDrag, setPoolPanelDrag] = useState<{
    pointerId: number;
    offsetX: number;
    offsetY: number;
  } | null>(null);
  const [poolPanelResize, setPoolPanelResize] = useState<{
    pointerId: number;
    handle: PoolResizeHandle;
    startX: number;
    startY: number;
    startWidth: number;
    startHeight: number;
    startLeft: number;
    startTop: number;
  } | null>(null);
  const panelHostRef = useRef<HTMLElement | null>(null);
  const poolMapRef = useRef<HTMLDivElement | null>(null);
  const poolPanelRef = useRef<HTMLDivElement | null>(null);
  const poiSearchCardRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    // Reset all panel-local state when the active session changes so that
    // stale preview orders / edit drafts / collapse states do not leak across
    // sessions. This is a legitimate "sync-to-external-input" effect.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPreviewOrders({});
    setDragState(null);
    setDropState(null);
    setHighlightTarget(null);
    setActiveMapDayId(null);
    setInsertDrafts({});
    setEditingStopIds({});
    setEditDrafts({});
    setMoveTargets({});
    setShowAllDays(false);
    setShowMapDetails(false);
    setShowMapOverlay(true);
    setPoiQuery("");
    setPoiResults([]);
    setPoiSearchLoading(false);
    setPoiSearchError(null);
    setShowPoiCorrectionModal(false);
    setPoiReplaceTarget(null);
    setShowPoolStopsSidebar(true);
    setPoolPanelPosition(null);
    setPoolPanelSize(null);
    setPoolPanelDrag(null);
    setPoolPanelResize(null);
    setPoiSearchDayId(activeSession?.plan.days[0]?.id ?? "");
    const initialCollapsed: Record<string, boolean> = {};
    (activeSession?.plan.days ?? []).forEach((day, index) => {
      initialCollapsed[day.id] = index !== 0;
    });
    setCollapsedDays(initialCollapsed);
  }, [activeSession?.id, activeSession?.updatedAt, activeSession?.plan.days]);

  useEffect(() => {
    setAmapGcjByStopId({});
  }, [activeSession?.id, tileConfig?.basemap]);

  const previewDays = useMemo(() => {
    if (!activeSession) {
      return [];
    }

    return activeSession.plan.days.map((day) => ({
      ...day,
      stops: previewOrders[day.id] ?? day.stops,
    }));
  }, [activeSession, previewOrders]);

  const awaitingLocationConfirmation = useMemo(() => {
    if (!activeSession || activeSession.plan.id === "plan-empty") {
      return false;
    }
    return !activeSession.plan.locationPlanConfirmed;
  }, [activeSession]);

  const canAdjustLocations = awaitingLocationConfirmation;

  const needsGeneratedRouteSegments = useMemo(() => {
    if (!activeSession || activeSession.plan.id === "plan-empty") {
      return false;
    }
    return (
      activeSession.plan.locationPlanConfirmed === true &&
      planNeedsRouteComputation(activeSession.plan)
    );
  }, [activeSession]);

  /** 多日动线、仅当天/全部行程、展开详情等地图控件仅在「已确认地点且路线已生成」后展示 */
  const showItineraryMapChrome = useMemo(() => {
    if (!activeSession || activeSession.plan.id === "plan-empty") {
      return false;
    }
    return (
      activeSession.plan.locationPlanConfirmed === true &&
      !needsGeneratedRouteSegments
    );
  }, [activeSession, needsGeneratedRouteSegments]);

  useEffect(() => {
    if (!showItineraryMapChrome) {
      setShowMapDetails(false);
      setShowAllDays(false);
    }
  }, [showItineraryMapChrome]);

  useEffect(() => {
    if (canAdjustLocations) {
      return;
    }
    setShowPoiCorrectionModal(false);
    setPoiReplaceTarget(null);
    setPoiResults([]);
    setPoiSearchError(null);
  }, [canAdjustLocations]);

  useEffect(() => {
    setShowMapOverlay(true);
    const timer = window.setTimeout(() => {
      setShowMapOverlay(false);
    }, 2400);
    return () => {
      window.clearTimeout(timer);
    };
  }, [activeSession?.id, activeSession?.updatedAt, showItineraryMapChrome]);

  useEffect(() => {
    if (!showPoolStopsSidebar) {
      setPoolPanelDrag(null);
      setPoolPanelResize(null);
      return;
    }
    if (poolPanelPosition || !panelHostRef.current) {
      return;
    }
    const hostRect = panelHostRef.current.getBoundingClientRect();
    const mapTop =
      poolMapRef.current?.getBoundingClientRect().top != null
        ? poolMapRef.current.getBoundingClientRect().top - hostRect.top
        : 0;
    const panelWidth = poolPanelSize?.width ?? Math.min(360, Math.max(300, hostRect.width * 0.34));
    const nextX = Math.max(12, hostRect.width - panelWidth - 16);
    setPoolPanelPosition({ x: nextX, y: Math.max(68, mapTop + 12) });
  }, [showPoolStopsSidebar, poolPanelPosition, poolPanelSize]);

  useEffect(() => {
    if (!showPoolStopsSidebar || poolPanelSize || !panelHostRef.current) {
      return;
    }
    const hostRect = panelHostRef.current.getBoundingClientRect();
    setPoolPanelSize({
      width: Math.min(380, Math.max(320, hostRect.width * 0.32)),
      height: Math.min(520, Math.max(280, hostRect.height * 0.56)),
    });
  }, [showPoolStopsSidebar, poolPanelSize]);

  useEffect(() => {
    if (!poolPanelDrag && !poolPanelResize) {
      return;
    }

    const handlePointerMove = (event: PointerEvent) => {
      if (!panelHostRef.current || !poolPanelRef.current) {
        return;
      }
      const hostRect = panelHostRef.current.getBoundingClientRect();
      const panelRect = poolPanelRef.current.getBoundingClientRect();
      if (poolPanelDrag && event.pointerId === poolPanelDrag.pointerId) {
        const maxX = Math.max(12, hostRect.width - panelRect.width - 12);
        const maxY = Math.max(12, hostRect.height - panelRect.height - 12);
        const rawX = event.clientX - hostRect.left - poolPanelDrag.offsetX;
        const rawY = event.clientY - hostRect.top - poolPanelDrag.offsetY;
        setPoolPanelPosition({
          x: Math.min(maxX, Math.max(12, rawX)),
          y: Math.min(maxY, Math.max(12, rawY)),
        });
        return;
      }
      if (poolPanelResize && event.pointerId === poolPanelResize.pointerId) {
        const minWidth = Math.min(280, Math.max(220, hostRect.width - 24));
        const minHeight = 220;
        const startLeft = poolPanelResize.startLeft;
        const startTop = poolPanelResize.startTop;
        const maxRight = hostRect.width - 12;
        const maxBottom = hostRect.height - 12;
        const dx = event.clientX - poolPanelResize.startX;
        const dy = event.clientY - poolPanelResize.startY;
        let nextLeft = startLeft;
        let nextTop = startTop;
        let nextWidth = poolPanelResize.startWidth;
        let nextHeight = poolPanelResize.startHeight;

        if (poolPanelResize.handle.includes("e")) {
          nextWidth = Math.min(
            Math.max(minWidth, poolPanelResize.startWidth + dx),
            maxRight - startLeft,
          );
        }
        if (poolPanelResize.handle.includes("s")) {
          nextHeight = Math.min(
            Math.max(minHeight, poolPanelResize.startHeight + dy),
            maxBottom - startTop,
          );
        }
        if (poolPanelResize.handle.includes("w")) {
          const nextRight = startLeft + poolPanelResize.startWidth;
          nextLeft = Math.min(
            Math.max(12, startLeft + dx),
            nextRight - minWidth,
          );
          nextWidth = nextRight - nextLeft;
        }
        if (poolPanelResize.handle.includes("n")) {
          const nextBottom = startTop + poolPanelResize.startHeight;
          nextTop = Math.min(
            Math.max(12, startTop + dy),
            nextBottom - minHeight,
          );
          nextHeight = nextBottom - nextTop;
        }

        nextWidth = Math.min(nextWidth, maxRight - nextLeft);
        nextHeight = Math.min(nextHeight, maxBottom - nextTop);

        setPoolPanelPosition({ x: nextLeft, y: nextTop });
        setPoolPanelSize({ width: nextWidth, height: nextHeight });
      }
    };

    const handlePointerUp = (event: PointerEvent) => {
      if (poolPanelDrag && event.pointerId === poolPanelDrag.pointerId) {
        setPoolPanelDrag(null);
      }
      if (poolPanelResize && event.pointerId === poolPanelResize.pointerId) {
        setPoolPanelResize(null);
      }
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);

    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
    };
  }, [poolPanelDrag, poolPanelResize, poolPanelPosition]);

  useEffect(() => {
    if (!showPoolStopsSidebar || !panelHostRef.current || !poolPanelPosition || !poolPanelSize) {
      return;
    }
    const hostRect = panelHostRef.current.getBoundingClientRect();
    const minWidth = Math.min(280, Math.max(220, hostRect.width - 24));
    const nextWidth = Math.min(poolPanelSize.width, Math.max(minWidth, hostRect.width - 24));
    const nextHeight = Math.min(
      poolPanelSize.height,
      Math.max(220, hostRect.height - 24),
    );
    const maxX = Math.max(12, hostRect.width - nextWidth - 12);
    const maxY = Math.max(12, hostRect.height - nextHeight - 12);
    if (
      nextWidth !== poolPanelSize.width ||
      nextHeight !== poolPanelSize.height
    ) {
      setPoolPanelSize({ width: nextWidth, height: nextHeight });
      return;
    }
    if (poolPanelPosition.x > maxX || poolPanelPosition.y > maxY) {
      setPoolPanelPosition({
        x: Math.min(maxX, Math.max(12, poolPanelPosition.x)),
        y: Math.min(maxY, Math.max(12, poolPanelPosition.y)),
      });
    }
  }, [showPoolStopsSidebar, poolPanelPosition, poolPanelSize]);

  const showPlanWorkflowTools = useMemo(() => {
    if (!activeSession || activeSession.plan.id === "plan-empty") {
      return false;
    }
    return awaitingLocationConfirmation || needsGeneratedRouteSegments;
  }, [activeSession, awaitingLocationConfirmation, needsGeneratedRouteSegments]);

  const amapStopFetchKey = useMemo(() => {
    if (!activeSession || tileConfig?.basemap !== "amap") {
      return "";
    }
    const dest = activeSession.plan.destination;
    const lines = previewDays.map((d) =>
      d.stops
        .filter((s) => s.location && !s.locationGcj)
        .map((s) => {
          const typ = safeStopTypeForMap(s) ?? "";
          return `${s.id}\t${safeStopTitleForMap(s)}\t${typ}`;
        })
        .join("\n"),
    );
    return `${dest}\n${lines.join("\n|\n")}`;
  }, [activeSession, previewDays, tileConfig?.basemap]);

  useEffect(() => {
    if (!amapStopFetchKey) {
      setAmapGcjByStopId({});
      return;
    }

    const stops = previewDays.flatMap((day) =>
      day.stops
        .filter((s) => s.location && !s.locationGcj)
        .map((s) => {
          const type = safeStopTypeForMap(s);
          const title = safeStopTitleForMap(s).trim() || s.id;
          return {
            id: s.id,
            title,
            ...(type ? { type } : {}),
          };
        }),
    );
    if (stops.length === 0 || !activeSession) {
      setAmapGcjByStopId({});
      return;
    }

    const ctrl = new AbortController();
    void fetch("/api/map/stop-positions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        destination: activeSession.plan.destination,
        stops,
      }),
      signal: ctrl.signal,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then(
        (data: {
          positions?: Array<{ id: string; longitude: number; latitude: number }>;
        } | null) => {
          if (ctrl.signal.aborted || !data?.positions) {
            return;
          }
          const next: Record<string, { latitude: number; longitude: number }> = {};
          for (const p of data.positions) {
            next[p.id] = { latitude: p.latitude, longitude: p.longitude };
          }
          setAmapGcjByStopId(next);
        },
      )
      .catch(() => {
        /* abort / network */
      });

    return () => ctrl.abort();
    // 仅随 key 变化触发；key 与当前 render 的 activeSession/previewDays 一致，避免父组件频繁新引用导致死循环
  }, [amapStopFetchKey]);

  const mapDays = useMemo<MapDay[]>(() => {
    return previewDays.map((day, index) => {
      const defaultProfile = day.routeMeta?.profile ?? trafficProfile ?? "driving";
      const stopsWithLocation = day.stops
        .map((stop, stopIndex) => ({ stop, stopIndex }))
        .filter(
          (entry): entry is { stop: typeof entry.stop & { location: NonNullable<typeof entry.stop.location> }; stopIndex: number } =>
            Boolean(entry.stop.location),
        );

      return {
        id: day.id,
        label: day.dayLabel,
        colorIndex: index,
        stops: stopsWithLocation.map(({ stop, stopIndex }) => {
          const g = amapGcjByStopId[stop.id];
          const persistedGcj = stop.locationGcj;
          return {
            id: stop.id,
            title: stop.title,
            latitude: stop.location!.latitude,
            longitude: stop.location!.longitude,
            stopIndex,
            kind: stop.type,
            mapGcj:
              persistedGcj ??
              (g ? { latitude: g.latitude, longitude: g.longitude } : undefined),
          };
        }),
        legs: (day.routeMeta?.legs ?? []).map((leg) => ({
          profile: leg.profile ?? defaultProfile,
          geometry: leg.geometry ?? null,
          distanceMeters: leg.distanceMeters,
          durationSeconds: leg.durationSeconds,
        })),
      };
    });
  }, [previewDays, trafficProfile, amapGcjByStopId]);

  const hasMapData = mapDays.some((day) => day.stops.length > 0);
  const poolStopTotal = previewDays.reduce((acc, day) => acc + day.stops.length, 0);

  const focusedDayId = highlightTarget?.dayId ?? activeMapDayId ?? previewDays[0]?.id ?? null;
  const focusedDay = previewDays.find((day) => day.id === focusedDayId) ?? null;
  const focusedDaySequence = focusedDay
    ? buildStopSequenceSummary(
        focusedDay.stops,
        activeSession?.plan.locationPlanConfirmed === true,
      )
    : "";
  const focusedStopContext = useMemo(() => {
    if (!focusedDay || !highlightTarget || highlightTarget.dayId !== focusedDay.id) {
      return null;
    }

    const stopIndex = focusedDay.stops.findIndex((stop) => stop.id === highlightTarget.stopId);
    if (stopIndex < 0) {
      return null;
    }

    const previousStop = stopIndex > 0 ? focusedDay.stops[stopIndex - 1] : null;
    const nextStop = stopIndex < focusedDay.stops.length - 1 ? focusedDay.stops[stopIndex + 1] : null;
    const previousLeg = focusedDay.routeMeta?.legs.find((leg) => leg.toIndex === stopIndex) ?? null;
    const nextLeg = focusedDay.routeMeta?.legs.find((leg) => leg.fromIndex === stopIndex) ?? null;

    return {
      index: stopIndex,
      stop: focusedDay.stops[stopIndex],
      previousStop,
      nextStop,
      previousLeg,
      nextLeg,
    };
  }, [focusedDay, highlightTarget]);

  if (!activeSession) {
    return (
      <section className="workspace-panel plan-panel">
        <div className="empty-state">暂无方案摘要。</div>
      </section>
    );
  }

  const { plan } = activeSession;

  async function runPoiSearch() {
    if (!canAdjustLocations || !poiQuery.trim() || poiSearchLoading) {
      return;
    }
    setPoiSearchLoading(true);
    setPoiSearchError(null);
    try {
      const city = guessCityForPoiSearch(plan.destination);
      const hits = await searchMapPois({
        keywords: poiQuery.trim(),
        city,
        limit: 12,
      });
      setPoiResults(hits);
    } catch (error) {
      setPoiResults([]);
      setPoiSearchError(error instanceof Error ? error.message : "搜索失败");
    } finally {
      setPoiSearchLoading(false);
    }
  }

  async function applyPoiHit(hit: PoiSearchHit, mode: "insert" | "replace") {
    if (!onApplyPoi || !canAdjustLocations) {
      return;
    }
    if (mode === "replace") {
      if (!poiReplaceTarget) {
        return;
      }
      await onApplyPoi({
        dayId: poiReplaceTarget.dayId,
        stopId: poiReplaceTarget.stopId,
        poi: hitToPoiPayload(hit),
      });
    } else {
      const insertDayId = poiSearchDayId || plan.days[0]?.id;
      if (!insertDayId) {
        return;
      }
      await onApplyPoi({
        dayId: insertDayId,
        poi: hitToPoiPayload(hit),
      });
    }
    setPoiReplaceTarget(null);
    setPoiResults([]);
    setShowPoiCorrectionModal(false);
  }

  function openPoiCorrection(dayId: string, stop: PlanStop) {
    if (!onApplyPoi || !canAdjustLocations) {
      return;
    }
    setPoiSearchDayId(dayId);
    setPoiReplaceTarget({ dayId, stopId: stop.id });
    setPoiQuery(stop.title);
    setPoiResults([]);
    setPoiSearchError(null);
    setShowPoiCorrectionModal(true);
  }

  function closePoiCorrection() {
    setShowPoiCorrectionModal(false);
    setPoiReplaceTarget(null);
  }

  function syncPoiReplaceSelection(dayId: string, stop: PlanStop) {
    if (!canAdjustLocations) {
      return;
    }
    setPoiSearchDayId(dayId);
    setPoiReplaceTarget({ dayId, stopId: stop.id });
    setPoiQuery((current) => current.trim() || stop.title);
    requestAnimationFrame(() => {
      poiSearchCardRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }

  async function commitDayReorder(day: DayPlan, nextStops: PlanStop[], profile = trafficProfile) {
    setPreviewOrders((current) => ({
      ...current,
      [day.id]: nextStops,
    }));

    try {
      await onReorderStops?.(
        day.id,
        nextStops.map((stop) => stop.id),
        profile,
      );
      setPreviewOrders((current) => {
        const next = { ...current };
        delete next[day.id];
        return next;
      });
    } catch {
      setPreviewOrders((current) => ({
        ...current,
        [day.id]: day.stops,
      }));
    } finally {
      setDragState(null);
      setDropState(null);
    }
  }

  async function handleMove(day: DayPlan, stopId: string, direction: -1 | 1) {
    if (isReordering || !plan.locationPlanConfirmed) {
      return;
    }

    const currentStops = previewOrders[day.id] ?? day.stops;
    const fromIndex = currentStops.findIndex((stop) => stop.id === stopId);
    const toIndex = fromIndex + direction;

    if (fromIndex === -1 || toIndex < 0 || toIndex >= currentStops.length) {
      return;
    }

    await commitDayReorder(day, moveStop(currentStops, fromIndex, toIndex));
  }

  async function handleDrop(day: DayPlan, targetStopId: string) {
    if (!plan.locationPlanConfirmed) {
      setDragState(null);
      setDropState(null);
      return;
    }
    if (!dragState || dragState.dayId !== day.id || isReordering) {
      return;
    }

    const currentStops = previewOrders[day.id] ?? day.stops;
    const fromIndex = currentStops.findIndex((stop) => stop.id === dragState.stopId);
    const toIndex = currentStops.findIndex((stop) => stop.id === targetStopId);

    if (fromIndex === -1 || toIndex === -1) {
      setDragState(null);
      setDropState(null);
      return;
    }

    await commitDayReorder(day, moveStop(currentStops, fromIndex, toIndex));
  }

  async function handleInsert(day: DayPlan) {
    const draft = insertDrafts[day.id];
    if (!draft?.title.trim()) {
      return;
    }

    await onInsertStop?.(day.id, draft);
    setInsertDrafts((current) => {
      const next = { ...current };
      delete next[day.id];
      return next;
    });
  }

  function beginEdit(dayId: string, stop: PlanStop) {
    setEditingStopIds((current) => ({ ...current, [dayId]: stop.id }));
    setEditDrafts((current) => ({
      ...current,
      [stop.id]: {
        time: stop.time,
        title: stop.title,
        type: stop.type,
        description: stop.description,
      },
    }));
  }

  function cancelEdit(dayId: string, stopId: string) {
    setEditingStopIds((current) => ({ ...current, [dayId]: null }));
    setEditDrafts((current) => {
      const next = { ...current };
      delete next[stopId];
      return next;
    });
  }

  async function handleUpdate(dayId: string, stopId: string) {
    const draft = editDrafts[stopId];
    if (!draft?.title.trim()) {
      return;
    }

    await onUpdateStop?.(dayId, stopId, draft);
    cancelEdit(dayId, stopId);
  }

  async function handleMoveAcrossDays(dayId: string, stopId: string) {
    if (!plan.locationPlanConfirmed) {
      return;
    }
    const targetDayId = moveTargets[stopId];
    if (!targetDayId) {
      return;
    }

    await onMoveStop?.(dayId, stopId, targetDayId);
    setMoveTargets((current) => {
      const next = { ...current };
      delete next[stopId];
      return next;
    });
  }

  return (
    <section className="workspace-panel plan-panel" ref={panelHostRef}>
      <div className="panel-heading">
        <div>
          <p className="panel-eyebrow">Plan</p>
          <h2>{plan.title}</h2>
        </div>
        <div className="plan-pills">
          {plan.liveStatus.map((item) => (
            <span key={item}>{item}</span>
          ))}
        </div>
      </div>

      <div className="plan-summary-card">
        <div>
          <span>目的地</span>
          <strong>{plan.destination}</strong>
        </div>
        <div>
          <span>时长</span>
          <strong>{plan.duration}</strong>
        </div>
        <div>
          <span>预算</span>
          <strong>{plan.budget}</strong>
        </div>
        <div>
          <span>同行</span>
          <strong>{plan.travelers}</strong>
        </div>
      </div>

      <div className="plan-toolbar">
        <p>
          地图与卡片支持双向高亮。流程为：地点方案阶段为「全部地点」不分天；确认后按行程天数智能分天并顺路排序 → 再点「生成路线规划」划分时间并画路网 →
          生成后仍可在路段上调整出行方式并重算。
        </p>
        {plan.locationPlanConfirmed ? (
          <button
            className="stop-move-button"
            disabled={isConfirmingLocations || isComputingRoutes || isMutatingStops || isReordering}
            onClick={() => void onReopenLocationPlan?.()}
            type="button"
          >
            {isConfirmingLocations ? "返回中…" : "返回地点方案"}
          </button>
        ) : null}
      </div>

      {canAdjustLocations ? (
        <div className="plan-poi-search-card" ref={poiSearchCardRef}>
          <h4>搜索地点（高德 POI）</h4>
          <div className="plan-poi-search-row">
            {!plan.locationPlanConfirmed ? (
              <span className="plan-poi-day-hint">插入到地点清单末尾</span>
            ) : (
              <select
                aria-label="插入到日期"
                className="stop-select"
                disabled={isMutatingStops || plan.days.length === 0}
                onChange={(event) => setPoiSearchDayId(event.target.value)}
                value={poiSearchDayId || plan.days[0]?.id || ""}
              >
                {plan.days.map((d) => (
                  <option key={d.id} value={d.id}>
                    插入到 {d.dayLabel}
                  </option>
                ))}
              </select>
            )}
            <input
              aria-label="POI 关键词"
              onChange={(event) => setPoiQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void runPoiSearch();
                }
              }}
              placeholder="例如：故宫博物院、三里屯咖啡"
              type="text"
              value={poiQuery}
            />
            <button
              className="stop-move-button"
              disabled={isMutatingStops || poiSearchLoading || !poiQuery.trim()}
              onClick={() => void runPoiSearch()}
              type="button"
            >
              {poiSearchLoading ? "搜索中…" : "搜索"}
            </button>
          </div>
          {poiReplaceTarget ? (
            <p className="plan-poi-hint">
              已同步选中替换目标：请在结果中点「替换此点」，或重新点其他地点切换目标。
            </p>
          ) : (
            <p className="plan-poi-hint">点击地点卡片或地图节点会同步选中替换目标；这里也可继续做插入搜索。</p>
          )}
          {poiSearchError ? <p className="plan-poi-hint">{poiSearchError}</p> : null}
          {poiResults.length > 0 ? (
            <ul className="plan-poi-hit-list">
              {poiResults.map((hit) => (
                <li className="plan-poi-hit" key={hit.id}>
                  <div>
                    <strong>{hit.name}</strong>
                    {hit.address ? <span>{hit.address}</span> : null}
                  </div>
                  <div className="plan-poi-hit-actions">
                    <button
                      className="stop-move-button"
                      disabled={isMutatingStops || !onApplyPoi}
                      onClick={() => void applyPoiHit(hit, "insert")}
                      type="button"
                    >
                      插入
                    </button>
                    <button
                      className="stop-move-button"
                      disabled={
                        isMutatingStops ||
                        !onApplyPoi ||
                        !poiReplaceTarget ||
                        !poiReplaceTarget.stopId
                      }
                      onClick={() => void applyPoiHit(hit, "replace")}
                      type="button"
                    >
                      替换此点
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {awaitingLocationConfirmation ? (
        <div className="plan-route-phase-banner">
          <p>
            <strong>步骤 1 · 地点方案</strong>
            ：当前为「全部地点」不分天（地图仅显示各点位置，无段间连线与交通方式；不含路网）。可直接在地图上的地点清单悬浮窗中核对、编辑清单，或用上方搜索插入/替换；确认后将按行程天数智能分天并顺路排序，同时锁定地点位置，再进入路线规划。
          </p>
          <div className="plan-route-phase-actions">
            <button
              type="button"
              className="stop-move-button"
              aria-expanded={showPoolStopsSidebar}
              aria-controls="plan-pool-stops-sidebar"
              onClick={() => setShowPoolStopsSidebar((open) => !open)}
            >
              {showPoolStopsSidebar ? "收起地点清单" : `全部地点（${poolStopTotal}）`}
            </button>
            <button
              type="button"
              className="stop-move-button"
              disabled={isMutatingStops || isReordering || isComputingRoutes}
              onClick={() => void onRefreshAllStopLocations?.()}
            >
              {isMutatingStops ? "刷新中…" : "全局刷新坐标"}
            </button>
            <button
              className="stop-move-button plan-generate-routes-button"
              disabled={
                isConfirmingLocations ||
                isComputingRoutes ||
                isMutatingStops ||
                isReordering ||
                !onConfirmLocationPlan
              }
              onClick={() => void onConfirmLocationPlan?.()}
              type="button"
            >
              {isConfirmingLocations ? "正在确认…" : "确认地点方案"}
            </button>
          </div>
        </div>
      ) : null}

      {needsGeneratedRouteSegments ? (
        <div className="plan-route-phase-banner">
          <p>
            <strong>步骤 2 · 路线规划</strong>
            ：点击下方将按距离微调各天内的顺序、划分到点时间并生成路网；完成后可在路段上微调出行方式。
          </p>
          <button
            className="stop-move-button plan-generate-routes-button"
            disabled={isComputingRoutes || isMutatingStops || isReordering}
            onClick={() => void onComputeRoutes?.()}
            type="button"
          >
            {isComputingRoutes ? "正在生成路线…" : "生成路线规划"}
          </button>
          <button
            className="stop-move-button"
            disabled={isConfirmingLocations || isComputingRoutes || isMutatingStops || isReordering}
            onClick={() => void onReopenLocationPlan?.()}
            type="button"
          >
            {isConfirmingLocations ? "返回中…" : "返回地点方案"}
          </button>
        </div>
      ) : null}

      {(() => {
        const correctionDay =
          showPoiCorrectionModal && poiReplaceTarget
            ? previewDays.find((day) => day.id === poiReplaceTarget.dayId) ?? null
            : null;
        const correctionStop =
          correctionDay && poiReplaceTarget
            ? correctionDay.stops.find((stop) => stop.id === poiReplaceTarget.stopId) ?? null
            : null;
        const mapBlock = (
      <div
        className="map-placeholder"
        onMouseEnter={() => setShowMapOverlay(false)}
        onMouseLeave={() => {
          if (!showPoolStopsSidebar) {
            setShowMapOverlay(true);
          }
        }}
      >
        <div className={`map-overlay${showMapOverlay ? "" : " is-hidden"}`}>
          <p>地图式总览</p>
          <h3>{plan.destination} 动线总览</h3>
          <span>
            {showItineraryMapChrome
              ? "点击节点或图例，查看跨天归属和路径详情。"
              : "点击节点或图例高亮地点；确认地点方案并生成路线后可查看多日动线与详情控件。"}
          </span>
        </div>
        <div className="map-grid">
          <RealMap
            days={mapDays}
            focusedDayId={focusedDayId}
            highlightedStopId={highlightTarget?.stopId ?? null}
            interStopLinks={plan.locationPlanConfirmed}
            showStopOrder={plan.locationPlanConfirmed}
            showAllDays={showItineraryMapChrome && showAllDays}
            onSelectStop={(dayId, stopId) => {
              setHighlightTarget({ dayId, stopId });
              setActiveMapDayId(dayId);
              const day = previewDays.find((item) => item.id === dayId);
              const stop = day?.stops.find((item) => item.id === stopId);
              if (day && stop) {
                syncPoiReplaceSelection(dayId, stop);
              }
            }}
            onSelectDay={(dayId) => {
              setActiveMapDayId(dayId);
              setHighlightTarget(null);
            }}
            onClearSelection={() => {
              setHighlightTarget(null);
              setPoiReplaceTarget(null);
            }}
            tileConfig={tileConfig}
          />
        </div>
        {hasMapData && plan.locationPlanConfirmed ? (
          <div className="map-footer">
            {showItineraryMapChrome && showMapDetails ? (
              <>
                {focusedDay ? (
                  <div className="map-focus-card">
                    <span>当前查看</span>
                    <strong>{focusedDay.dayLabel}</strong>
                    <p>{focusedDay.route}</p>
                    <p className="map-focus-sequence">{focusedDaySequence}</p>
                  </div>
                ) : null}
                {focusedStopContext ? (
                  <div className="map-node-card">
                    <span>当前节点</span>
                    <strong>
                      {plan.locationPlanConfirmed
                        ? `${focusedStopContext.index + 1}. ${focusedStopContext.stop.title}`
                        : focusedStopContext.stop.title}
                    </strong>
                    <p>
                      {focusedStopContext.previousStop
                        ? `来自 ${focusedStopContext.previousStop.title}`
                        : "当日首个点位"}
                      {plan.locationPlanConfirmed && focusedStopContext.previousLeg
                        ? ` · ${formatLegDistance(focusedStopContext.previousLeg.distanceMeters)} / ${formatLegDuration(focusedStopContext.previousLeg.durationSeconds)}`
                        : ""}
                    </p>
                    <p>
                      {focusedStopContext.nextStop
                        ? `前往 ${focusedStopContext.nextStop.title}`
                        : "当日最后一个点位"}
                      {plan.locationPlanConfirmed && focusedStopContext.nextLeg
                        ? ` · ${formatLegDistance(focusedStopContext.nextLeg.distanceMeters)} / ${formatLegDuration(focusedStopContext.nextLeg.durationSeconds)}`
                        : ""}
                    </p>
                  </div>
                ) : null}
              </>
            ) : null}
            <div className="map-legend">
              {mapDays.map((day) => (
                <button
                  key={day.id}
                  className={`map-legend-chip${focusedDayId === day.id ? " is-active" : ""}${showItineraryMapChrome && showAllDays && focusedDayId !== day.id ? " is-dim" : ""}`}
                  onClick={() => {
                    setActiveMapDayId(day.id);
                    setHighlightTarget((current) =>
                      current?.dayId === day.id ? current : null,
                    );
                  }}
                  type="button"
                >
                  <i className={`route-color-${(day.colorIndex % 3) + 1}`} />
                  {day.label}
                </button>
              ))}
              {showItineraryMapChrome ? (
                <>
                  <div className="map-view-toggle" role="radiogroup" aria-label="地图展示范围">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={!showAllDays}
                      className={`map-view-toggle-button${!showAllDays ? " is-active" : ""}`}
                      onClick={() => setShowAllDays(false)}
                    >
                      仅当天
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={showAllDays}
                      className={`map-view-toggle-button${showAllDays ? " is-active" : ""}`}
                      onClick={() => setShowAllDays(true)}
                    >
                      全部行程
                    </button>
                  </div>
                  <button
                    type="button"
                    className={`map-details-toggle${showMapDetails ? " is-active" : ""}`}
                    aria-expanded={showMapDetails}
                    onClick={() => setShowMapDetails((current) => !current)}
                  >
                    {showMapDetails ? "收起详情" : "展开详情"}
                  </button>
                </>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
        );
        const dayListBlock = (
      <>
      {previewDays.length > 1 ? (
        <div className="day-list-toolbar">
          <button
            type="button"
            className="day-bulk-button"
            onClick={() => {
              const next: Record<string, boolean> = {};
              previewDays.forEach((day) => {
                next[day.id] = false;
              });
              setCollapsedDays(next);
            }}
          >
            展开全部
          </button>
          <button
            type="button"
            className="day-bulk-button"
            onClick={() => {
              const next: Record<string, boolean> = {};
              previewDays.forEach((day) => {
                next[day.id] = true;
              });
              setCollapsedDays(next);
            }}
          >
            收起全部
          </button>
        </div>
      ) : null}

      <div className="day-list">
        {previewDays.map((day) => {
          const displayedStops = day.stops;
          const isCollapsed = Boolean(collapsedDays[day.id]);

          return (
            <article
              className={`day-card${focusedDayId === day.id ? " day-card-focused" : ""}${isCollapsed ? " day-card-collapsed" : ""}`}
              key={day.id}
              onClick={() => {
                setActiveMapDayId(day.id);
              }}
            >
              <div className="day-card-top">
                {!plan.locationPlanConfirmed ? (
                  <span className="day-collapse-spacer" aria-hidden />
                ) : (
                  <button
                    type="button"
                    className="day-collapse-toggle"
                    aria-expanded={!isCollapsed}
                    aria-label={isCollapsed ? "展开当天行程" : "收起当天行程"}
                    onClick={(event) => {
                      event.stopPropagation();
                      setCollapsedDays((current) => ({
                        ...current,
                        [day.id]: !isCollapsed,
                      }));
                    }}
                  >
                    <span aria-hidden>{isCollapsed ? "▶" : "▼"}</span>
                  </button>
                )}
                <div className="day-card-title">
                  <strong>{day.dayLabel}</strong>
                  <p>{day.area}</p>
                </div>
                <div className="day-weather">
                  <span>{day.weather.label}</span>
                  <span>{day.weather.temperature}</span>
                </div>
              </div>
              <p className="day-route">{day.route}</p>
              <div className="day-meta">
                <span>{day.estimatedCost}</span>
                <span>{day.weather.risk}</span>
                {isCollapsed ? (
                  <span className="day-stop-count">共 {displayedStops.length} 个点位</span>
                ) : null}
              </div>
              {isCollapsed ? null : (
              <>
              <div className="stop-list">
                {displayedStops.map((stop, index) => {
                  const isDragging = dragState?.dayId === day.id && dragState.stopId === stop.id;
                  const isDropTarget =
                    dropState?.dayId === day.id && dropState.stopId === stop.id;
                  const isHighlighted =
                    highlightTarget?.dayId === day.id && highlightTarget.stopId === stop.id;
                  const isEditing = editingStopIds[day.id] === stop.id;
                  const editDraft = editDrafts[stop.id];
                  const movableDays = previewDays.filter((candidateDay) => candidateDay.id !== day.id);

                  return (
                    <div className="stop-item" key={stop.id}>
                      <div
                        className={[
                          "stop-row",
                          plan.locationPlanConfirmed ? "stop-row-draggable" : "",
                          isDragging ? "stop-row-dragging" : "",
                          isDropTarget ? "stop-row-target" : "",
                          isHighlighted ? "stop-row-highlighted" : "",
                          poiReplaceTarget?.dayId === day.id && poiReplaceTarget?.stopId === stop.id
                            ? "stop-row-poi-replace-target"
                            : "",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                        draggable={plan.locationPlanConfirmed && !isReordering && !isEditing}
                        onClick={() => {
                          setHighlightTarget({ dayId: day.id, stopId: stop.id });
                          setActiveMapDayId(day.id);
                          syncPoiReplaceSelection(day.id, stop);
                        }}
                        onDragEnd={() => {
                          setDragState(null);
                          setDropState(null);
                        }}
                        onDragOver={(event) => {
                          if (!plan.locationPlanConfirmed) {
                            return;
                          }
                          event.preventDefault();
                          if (dragState?.dayId === day.id) {
                            setDropState({ dayId: day.id, stopId: stop.id });
                          }
                        }}
                        onDragStart={() => {
                          if (!plan.locationPlanConfirmed) {
                            return;
                          }
                          setDragState({ dayId: day.id, stopId: stop.id });
                          setDropState({ dayId: day.id, stopId: stop.id });
                        }}
                        onDrop={(event) => {
                          event.preventDefault();
                          void handleDrop(day, stop.id);
                        }}
                      >
                        {plan.locationPlanConfirmed ? (
                          <span className="stop-seq-badge">{index + 1}</span>
                        ) : (
                          <span
                            className={`stop-kind-strip stop-kind-strip--${safeStopTypeForMap(stop) ?? "sight"}`}
                            title={
                              safeStopTypeForMap(stop) === "food"
                                ? "餐饮"
                                : safeStopTypeForMap(stop) === "hotel"
                                  ? "住宿"
                                  : safeStopTypeForMap(stop) === "transport"
                                    ? "交通"
                                    : "景点"
                            }
                            aria-hidden
                          />
                        )}
                        {plan.locationPlanConfirmed ? (
                          <div className="stop-handle" aria-hidden="true">
                            <span />
                            <span />
                          </div>
                        ) : null}
                        <span>{stop.time}</span>
                        <div>
                          <strong>{stop.title}</strong>
                          <p>{stop.description}</p>
                          {stop.priceLabel ? <p className="stop-price">{stop.priceLabel}</p> : null}
                        </div>
                        <em>{stop.status}</em>
                        <div className="stop-actions">
                          {plan.locationPlanConfirmed ? (
                            <>
                              <button
                                className="stop-move-button"
                                disabled={isReordering || isMutatingStops || index === 0 || isEditing}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  void handleMove(day, stop.id, -1);
                                }}
                                type="button"
                              >
                                上移
                              </button>
                              <button
                                className="stop-move-button"
                                disabled={
                                  isReordering ||
                                  isMutatingStops ||
                                  index === displayedStops.length - 1 ||
                                  isEditing
                                }
                                onClick={(event) => {
                                  event.stopPropagation();
                                  void handleMove(day, stop.id, 1);
                                }}
                                type="button"
                              >
                                下移
                              </button>
                            </>
                          ) : null}
                          <button
                            className="stop-move-button"
                            disabled={isReordering || isMutatingStops}
                            onClick={(event) => {
                              event.stopPropagation();
                              if (isEditing) {
                                cancelEdit(day.id, stop.id);
                                return;
                              }
                              beginEdit(day.id, stop);
                            }}
                            type="button"
                          >
                            {isEditing ? "取消" : "编辑"}
                          </button>
                          <button
                            className="stop-move-button"
                            disabled={
                              !canAdjustLocations ||
                              isReordering ||
                              isMutatingStops ||
                              isComputingRoutes ||
                              isEditing ||
                              !stop.location
                            }
                            onClick={(event) => {
                              event.stopPropagation();
                              void onRefreshStopLocation?.(day.id, stop.id);
                            }}
                            type="button"
                          >
                            刷新坐标
                          </button>
                          {canAdjustLocations ? (
                            <button
                              className="stop-move-button"
                              disabled={isReordering || isMutatingStops || isComputingRoutes || isEditing}
                              onClick={(event) => {
                                event.stopPropagation();
                                openPoiCorrection(day.id, stop);
                              }}
                              type="button"
                            >
                              修正地点
                            </button>
                          ) : null}
                          <button
                            className="stop-move-button stop-remove-button"
                            disabled={isReordering || isMutatingStops || displayedStops.length <= 1}
                            onClick={(event) => {
                              event.stopPropagation();
                              void onRemoveStop?.(day.id, stop.id);
                            }}
                            type="button"
                          >
                            删除
                          </button>
                        </div>
                      </div>
                      {showPoiCorrectionModal &&
                      poiReplaceTarget?.dayId === day.id &&
                      poiReplaceTarget?.stopId === stop.id ? (
                        <div className="plan-poi-inline-popover">
                          <div className="plan-poi-correction-header">
                            <div>
                              <p className="plan-poi-correction-kicker">地点修正</p>
                              <h4>{stop.title}</h4>
                              <span>{day.dayLabel} · 搜索后可直接替换为正确 POI</span>
                            </div>
                            <button
                              type="button"
                              className="plan-poi-correction-close"
                              aria-label="关闭地点修正弹窗"
                              onClick={() => closePoiCorrection()}
                            >
                              ×
                            </button>
                          </div>
                          <div className="plan-poi-search-row">
                            <input
                              aria-label="搜索修正地点"
                              onChange={(event) => setPoiQuery(event.target.value)}
                              onKeyDown={(event) => {
                                if (event.key === "Enter") {
                                  event.preventDefault();
                                  void runPoiSearch();
                                }
                              }}
                              placeholder="输入正确的 POI 名称，例如具体景区/餐厅名"
                              type="text"
                              value={poiQuery}
                            />
                            <button
                              className="stop-move-button"
                              disabled={isMutatingStops || poiSearchLoading || !poiQuery.trim()}
                              onClick={() => void runPoiSearch()}
                              type="button"
                            >
                              {poiSearchLoading ? "搜索中…" : "搜索"}
                            </button>
                          </div>
                          {poiSearchError ? <p className="plan-poi-hint">{poiSearchError}</p> : null}
                          {poiResults.length > 0 ? (
                            <ul className="plan-poi-hit-list">
                              {poiResults.map((hit) => (
                                <li className="plan-poi-hit" key={hit.id}>
                                  <div>
                                    <strong>{hit.name}</strong>
                                    {hit.address ? <span>{hit.address}</span> : null}
                                  </div>
                                  <div className="plan-poi-hit-actions">
                                    <button
                                      className="stop-move-button"
                                      disabled={isMutatingStops || !onApplyPoi}
                                      onClick={() => void applyPoiHit(hit, "replace")}
                                      type="button"
                                    >
                                      替换此点
                                    </button>
                                  </div>
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <p className="plan-poi-hint">搜索后在结果中点“替换此点”，即可修正当前地点坐标与 POI。</p>
                          )}
                        </div>
                      ) : null}
                      {plan.locationPlanConfirmed && movableDays.length > 0 ? (
                        <div className="stop-move-across-days">
                          <select
                            className="stop-select stop-select-compact"
                            disabled={isReordering || isMutatingStops || isEditing}
                            onChange={(event) =>
                              setMoveTargets((current) => ({
                                ...current,
                                [stop.id]: event.target.value,
                              }))
                            }
                            value={moveTargets[stop.id] ?? ""}
                          >
                            <option value="">移动到其他日期</option>
                            {movableDays.map((candidateDay) => (
                              <option key={candidateDay.id} value={candidateDay.id}>
                                {candidateDay.dayLabel}
                              </option>
                            ))}
                          </select>
                          <button
                            className="stop-move-button"
                            disabled={isReordering || isMutatingStops || isEditing || !moveTargets[stop.id]}
                            onClick={() => {
                              void handleMoveAcrossDays(day.id, stop.id);
                            }}
                            type="button"
                          >
                            跨天移动
                          </button>
                        </div>
                      ) : null}
                      {index < displayedStops.length - 1 && plan.locationPlanConfirmed ? (() => {
                        const leg = day.routeMeta?.legs?.[index];
                        const legProfile: TrafficProfile =
                          leg?.profile ?? day.routeMeta?.profile ?? trafficProfile ?? "driving";
                        const distanceMeters = leg?.distanceMeters ?? 0;
                        const durationSeconds = leg?.durationSeconds ?? 0;
                        const recommended =
                          distanceMeters > 0 ? recommendProfileFromDistance(distanceMeters) : null;
                        const showRecommendHint = recommended !== null && recommended !== legProfile;
                        const legPending =
                          needsGeneratedRouteSegments &&
                          (!leg || (distanceMeters <= 0 && !(leg.geometry && leg.geometry.length > 2)));

                        return (
                          <div className="leg-row">
                            <div className="leg-info">
                              <span className="leg-connector" aria-hidden />
                              <div className="leg-meta">
                                <span className="leg-icon" aria-hidden>
                                  {getProfileIcon(legProfile)}
                                </span>
                                <strong>{getProfileLabel(legProfile)}</strong>
                                {legPending ? (
                                  <span className="leg-metric leg-metric-pending">路线待生成</span>
                                ) : (
                                  <span className="leg-metric">
                                    {formatLegDistance(distanceMeters)} · {formatLegDuration(durationSeconds)}
                                  </span>
                                )}
                                {!legPending && showRecommendHint ? (
                                  <button
                                    type="button"
                                    className="leg-recommend"
                                    disabled={isReordering || isMutatingStops}
                                    onClick={() => {
                                      if (recommended) {
                                        void onUpdateLegProfile?.(day.id, index, recommended);
                                      }
                                    }}
                                  >
                                    推荐 {getProfileIcon(recommended!)} {getProfileLabel(recommended!)}
                                  </button>
                                ) : !legPending && distanceMeters > 0 ? (
                                  <span className="leg-recommend leg-recommend-static">推荐出行方式</span>
                                ) : null}
                              </div>
                            </div>
                            <div
                              className="leg-mode-switch"
                              role="radiogroup"
                              aria-label="段间出行方式"
                            >
                              {TRANSPORT_OPTIONS.map((option) => {
                                const isActive = option.profile === legProfile;
                                return (
                                  <button
                                    key={option.profile}
                                    type="button"
                                    role="radio"
                                    aria-checked={isActive}
                                    className={`leg-mode-button${isActive ? " is-active" : ""}`}
                                    disabled={isReordering || isMutatingStops || isActive}
                                    onClick={() =>
                                      void onUpdateLegProfile?.(day.id, index, option.profile)
                                    }
                                    title={option.label}
                                  >
                                    <span aria-hidden>{option.icon}</span>
                                    <span className="leg-mode-label">{option.label}</span>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })() : null}
                      {isEditing ? (
                        <div className="stop-editor stop-editor-inline">
                          <input
                            className="stop-input"
                            onChange={(event) =>
                              setEditDrafts((current) => ({
                                ...current,
                                [stop.id]: {
                                  time: current[stop.id]?.time ?? stop.time,
                                  title: event.target.value,
                                  type: current[stop.id]?.type ?? stop.type,
                                  description: current[stop.id]?.description ?? stop.description,
                                },
                              }))
                            }
                            placeholder="点位名称"
                            value={editDraft?.title ?? stop.title}
                          />
                          <select
                            className="stop-select"
                            onChange={(event) =>
                              setEditDrafts((current) => ({
                                ...current,
                                [stop.id]: {
                                  time: current[stop.id]?.time ?? stop.time,
                                  title: current[stop.id]?.title ?? stop.title,
                                  type: event.target.value as EditableStopDraft["type"],
                                  description: current[stop.id]?.description ?? stop.description,
                                },
                              }))
                            }
                            value={editDraft?.type ?? stop.type}
                          >
                            <option value="sight">景点</option>
                            <option value="food">餐饮</option>
                            <option value="hotel">住宿</option>
                            <option value="transport">交通</option>
                          </select>
                          <input
                            className="stop-input"
                            onChange={(event) =>
                              setEditDrafts((current) => ({
                                ...current,
                                [stop.id]: {
                                  time: event.target.value,
                                  title: current[stop.id]?.title ?? stop.title,
                                  type: current[stop.id]?.type ?? stop.type,
                                  description: current[stop.id]?.description ?? stop.description,
                                },
                              }))
                            }
                            placeholder="时间，如 14:30"
                            value={editDraft?.time ?? stop.time}
                          />
                          <input
                            className="stop-input stop-input-wide"
                            onChange={(event) =>
                              setEditDrafts((current) => ({
                                ...current,
                                [stop.id]: {
                                  time: current[stop.id]?.time ?? stop.time,
                                  title: current[stop.id]?.title ?? stop.title,
                                  type: current[stop.id]?.type ?? stop.type,
                                  description: event.target.value,
                                },
                              }))
                            }
                            placeholder="点位说明"
                            value={editDraft?.description ?? stop.description}
                          />
                          <button
                            className="primary-button stop-add-button"
                            disabled={isReordering || isMutatingStops || !(editDraft?.title ?? stop.title).trim()}
                            onClick={() => {
                              void handleUpdate(day.id, stop.id);
                            }}
                            type="button"
                          >
                            保存编辑
                          </button>
                          <button
                            className="stop-move-button"
                            disabled={isReordering || isMutatingStops}
                            onClick={() => {
                              cancelEdit(day.id, stop.id);
                            }}
                            type="button"
                          >
                            取消
                          </button>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
              <div className="stop-editor">
                <input
                  className="stop-input"
                  onChange={(event) =>
                    setInsertDrafts((current) => ({
                      ...current,
                      [day.id]: {
                        time: current[day.id]?.time ?? "18:00",
                        title: event.target.value,
                        type: current[day.id]?.type ?? "sight",
                        description: current[day.id]?.description ?? "",
                      },
                    }))
                  }
                  placeholder="新增自定义点位名称"
                  value={insertDrafts[day.id]?.title ?? ""}
                />
                <select
                  className="stop-select"
                  onChange={(event) =>
                    setInsertDrafts((current) => ({
                      ...current,
                      [day.id]: {
                        time: current[day.id]?.time ?? "18:00",
                        title: current[day.id]?.title ?? "",
                        type: event.target.value as EditableStopDraft["type"],
                        description: current[day.id]?.description ?? "",
                      },
                    }))
                  }
                  value={insertDrafts[day.id]?.type ?? "sight"}
                >
                  <option value="sight">景点</option>
                  <option value="food">餐饮</option>
                  <option value="hotel">住宿</option>
                  <option value="transport">交通</option>
                </select>
                <button
                  className="primary-button stop-add-button"
                  disabled={isReordering || isMutatingStops || !(insertDrafts[day.id]?.title ?? "").trim()}
                  onClick={() => {
                    void handleInsert(day);
                  }}
                  type="button"
                >
                  插入点位
                </button>
              </div>
              </>
              )}
            </article>
          );
        })}
      </div>
      </>
        );
        if (!plan.locationPlanConfirmed) {
          return (
            <>
              <div className="plan-map-pool-layout">
                <div className="plan-map-pool-map" ref={poolMapRef}>
                  {mapBlock}
                </div>
              </div>
              {showPoolStopsSidebar ? (
                  <div
                    id="plan-pool-stops-sidebar"
                    ref={poolPanelRef}
                    className="plan-pool-floating-panel"
                    style={
                      poolPanelPosition && poolPanelSize
                        ? {
                            left: `${poolPanelPosition.x}px`,
                            top: `${poolPanelPosition.y}px`,
                            width: `${poolPanelSize.width}px`,
                            height: `${poolPanelSize.height}px`,
                          }
                        : undefined
                    }
                  >
                    <div
                      className="plan-pool-floating-header"
                      onPointerDown={(event) => {
                        if (!panelHostRef.current || !poolPanelRef.current) {
                          return;
                        }
                        const hostRect = panelHostRef.current.getBoundingClientRect();
                        const panelRect = poolPanelRef.current.getBoundingClientRect();
                        setPoolPanelPosition({
                          x: panelRect.left - hostRect.left,
                          y: panelRect.top - hostRect.top,
                        });
                        setPoolPanelDrag({
                          pointerId: event.pointerId,
                          offsetX: event.clientX - panelRect.left,
                          offsetY: event.clientY - panelRect.top,
                        });
                      }}
                    >
                      <div className="plan-pool-floating-heading">
                        <span className="plan-pool-floating-kicker">地点清单</span>
                        <h4 className="plan-pool-floating-title">{poolStopTotal} 个地点</h4>
                      </div>
                      <div className="plan-pool-floating-actions">
                        <span className="plan-pool-floating-drag-hint">拖动</span>
                        <button
                          type="button"
                          className="plan-pool-sidebar-close"
                          aria-label="收起地点清单"
                          onClick={() => setShowPoolStopsSidebar(false)}
                        >
                          ×
                        </button>
                      </div>
                    </div>
                    <div className="plan-pool-floating-scroll">{dayListBlock}</div>
                    {(["n", "s", "e", "w", "ne", "nw", "se", "sw"] as const).map((handle) => (
                      <button
                        key={handle}
                        type="button"
                        className={`plan-pool-floating-resize plan-pool-floating-resize--${handle}`}
                        aria-label="调整地点悬浮窗大小"
                        onPointerDown={(event) => {
                          event.stopPropagation();
                          if (!poolPanelRef.current || !panelHostRef.current) {
                            return;
                          }
                          const panelRect = poolPanelRef.current.getBoundingClientRect();
                          const hostRect = panelHostRef.current.getBoundingClientRect();
                          setPoolPanelPosition({
                            x: panelRect.left - hostRect.left,
                            y: panelRect.top - hostRect.top,
                          });
                          setPoolPanelSize({
                            width: panelRect.width,
                            height: panelRect.height,
                          });
                          setPoolPanelResize({
                            pointerId: event.pointerId,
                            handle,
                            startX: event.clientX,
                            startY: event.clientY,
                            startWidth: panelRect.width,
                            startHeight: panelRect.height,
                            startLeft: panelRect.left - hostRect.left,
                            startTop: panelRect.top - hostRect.top,
                          });
                        }}
                      >
                        {handle === "se" ? (
                          <>
                            <span aria-hidden />
                            <span aria-hidden />
                          </>
                        ) : null}
                      </button>
                    ))}
                  </div>
              ) : null}
            </>
          );
        }
        return (
          <>
            {mapBlock}
            {dayListBlock}
          </>
        );
      })()}

      {reorderError ? <p className="plan-error">{reorderError}</p> : null}
      {isReordering ? <div className="plan-banner">正在同步路线与交通方式结果...</div> : null}
      {isMutatingStops ? <div className="plan-banner">正在更新点位并重算方案...</div> : null}

    </section>
  );
}
