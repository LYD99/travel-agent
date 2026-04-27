import { encodeGooglePolyline } from "@/lib/polyline-codec";
import { nowIso } from "@/server/utils";
import { getRuntimeConfig, getServerConfig } from "@/server/config";
import { tryAmapRouteForProfile } from "@/server/services/amap-direction";
import {
  isOsrmTrafficProfile,
  type OsrmTrafficProfile,
  type TrafficProfile,
  type TrafficRoute,
  type TrafficRouteLeg,
  type TrafficRouteWaypoint,
} from "@/server/types";

/** 公交/地铁换乘规划时传入城市名（与方案 destination 同源）。 */
export type TrafficRouteContext = {
  transitCity?: string;
};

const DEFAULT_OSRM_BASE_URL = "https://router.project-osrm.org";
const REQUEST_TIMEOUT_MS = 8000;

function resolveOsrmBaseUrl() {
  try {
    const configured = getServerConfig().integrations?.osrmBaseUrl;
    return configured && configured.trim().length > 0 ? configured.replace(/\/$/, "") : DEFAULT_OSRM_BASE_URL;
  } catch {
    return DEFAULT_OSRM_BASE_URL;
  }
}

/** 与设置里「地图选高德 + 已配 Key」一致时才走高德路径；否则驾车/步行/骑行仅用 OSRM。 */
function routingUsesAmap(): boolean {
  try {
    return getRuntimeConfig().map.useAmapRouting === true;
  } catch {
    return false;
  }
}

type OsrmRouteResponse = {
  code?: string;
  routes?: Array<{
    distance?: number;
    duration?: number;
    geometry?: string;
    legs?: Array<{
      distance?: number;
      duration?: number;
    }>;
  }>;
  message?: string;
};

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function normalizeWaypoint(point: TrafficRouteWaypoint): TrafficRouteWaypoint {
  return {
    latitude: point.latitude,
    longitude: point.longitude,
    name: point.name ?? null,
  };
}

function createUnavailableRoute(
  waypoints: TrafficRouteWaypoint[],
  profile: TrafficProfile,
  reason: string,
): TrafficRoute {
  return {
    provider: "osrm" as const,
    status: "degraded",
    profile,
    distanceMeters: null,
    durationSeconds: null,
    geometry: null,
    legs: [],
    waypoints: waypoints.map(normalizeWaypoint),
    generatedAt: nowIso(),
    unavailableReason: reason,
  };
}

function buildRouteUrl(waypoints: TrafficRouteWaypoint[], profile: TrafficProfile) {
  const coordinates = waypoints
    .map((point) => `${point.longitude},${point.latitude}`)
    .join(";");

  const url = new URL(`${resolveOsrmBaseUrl()}/route/v1/${profile}/${coordinates}`);
  url.searchParams.set("alternatives", "false");
  url.searchParams.set("overview", "full");
  url.searchParams.set("steps", "false");
  url.searchParams.set("annotations", "false");
  url.searchParams.set("geometries", "polyline");
  return url;
}

function trafficRouteFromAmap(
  normalized: TrafficRouteWaypoint[],
  profile: TrafficProfile,
  amap: { distanceMeters: number; durationSeconds: number; geometry: string },
): TrafficRoute {
  return {
    provider: "amap",
    status: "ok",
    profile,
    distanceMeters: amap.distanceMeters,
    durationSeconds: amap.durationSeconds,
    geometry: amap.geometry,
    legs: [
      {
        distanceMeters: amap.distanceMeters,
        durationSeconds: amap.durationSeconds,
        fromIndex: 0,
        toIndex: 1,
        profile,
        geometry: amap.geometry,
      },
    ],
    waypoints: normalized,
    generatedAt: nowIso(),
    unavailableReason: null,
  };
}

export function formatRouteDistance(distanceMeters: number | null) {
  if (distanceMeters === null || !Number.isFinite(distanceMeters)) {
    return "距离待确认";
  }

  if (distanceMeters < 1000) {
    return `${Math.round(distanceMeters)} 米`;
  }

  return `${(distanceMeters / 1000).toFixed(distanceMeters >= 10_000 ? 0 : 1)} 公里`;
}

export function formatRouteDuration(durationSeconds: number | null) {
  if (durationSeconds === null || !Number.isFinite(durationSeconds)) {
    return "耗时待确认";
  }

  const totalMinutes = Math.round(durationSeconds / 60);
  if (totalMinutes < 60) {
    return `${totalMinutes} 分钟`;
  }

  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours} 小时` : `${hours} 小时 ${minutes} 分钟`;
}

export function summarizeTrafficRoute(route: TrafficRoute) {
  if (route.status !== "ok") {
    return route.unavailableReason
      ? `路线待确认：${route.unavailableReason}`
      : "路线待确认";
  }

  return `${formatRouteDistance(route.distanceMeters)} / ${formatRouteDuration(route.durationSeconds)}`;
}

export async function getTrafficRoute(
  waypoints: TrafficRouteWaypoint[],
  profile: TrafficProfile = "driving",
  context?: TrafficRouteContext,
): Promise<TrafficRoute> {
  if (waypoints.length < 2) {
    return createUnavailableRoute(waypoints, profile, "at least two waypoints are required");
  }

  const normalized = waypoints
    .filter((point) => isFiniteNumber(point.latitude) && isFiniteNumber(point.longitude))
    .map(normalizeWaypoint);

  if (normalized.length < 2) {
    return createUnavailableRoute(waypoints, profile, "insufficient waypoint coordinates");
  }

  const from = normalized[0];
  const to = normalized[normalized.length - 1];
  const isPair = normalized.length === 2;

  if (!isOsrmTrafficProfile(profile)) {
    if (profile === "flight") {
      return buildSyntheticRoute(normalized, profile);
    }
    if (isPair && routingUsesAmap()) {
      const amap = await tryAmapRouteForProfile(from, to, profile, {
        transitCity: context?.transitCity,
      });
      if (amap.ok) {
        return trafficRouteFromAmap(normalized, profile, amap);
      }
    }
    return buildSyntheticRoute(normalized, profile);
  }

  if (isPair && routingUsesAmap()) {
    const amapOsrm = await tryAmapRouteForProfile(from, to, profile, {
      transitCity: context?.transitCity,
    });
    if (amapOsrm.ok) {
      return trafficRouteFromAmap(normalized, profile, amapOsrm);
    }
  }

  try {
    const response = await fetch(buildRouteUrl(normalized, profile), {
      headers: {
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      return createUnavailableRoute(normalized, profile, `provider returned ${response.status}`);
    }

    const payload = (await response.json()) as OsrmRouteResponse;
    const route = payload.routes?.[0];

    if (payload.code !== "Ok" || !route) {
      return createUnavailableRoute(
        normalized,
        profile,
        payload.message || payload.code || "no route returned",
      );
    }

    return {
      provider: "osrm",
      status: "ok",
      profile,
      distanceMeters: isFiniteNumber(route.distance) ? route.distance : null,
      durationSeconds: isFiniteNumber(route.duration) ? route.duration : null,
      geometry: typeof route.geometry === "string" && route.geometry ? route.geometry : null,
      legs: (route.legs ?? []).map((leg, index) => ({
        distanceMeters: isFiniteNumber(leg.distance) ? leg.distance : 0,
        durationSeconds: isFiniteNumber(leg.duration) ? leg.duration : 0,
        fromIndex: index,
        toIndex: index + 1,
        profile,
        geometry: null,
      })),
      waypoints: normalized,
      generatedAt: nowIso(),
      unavailableReason: null,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown traffic provider error";
    return createUnavailableRoute(normalized, profile, reason);
  }
}

/**
 * 计算可混合出行方式的路线：每段 leg 可以使用不同的 profile。
 * 若所有段一致则退化为一次 OSRM 请求；否则对每段单独查询并拼接。
 */
export async function getTrafficRouteWithLegProfiles(
  waypoints: TrafficRouteWaypoint[],
  basePathProfile: TrafficProfile,
  legProfiles?: Array<TrafficProfile | null | undefined>,
  context?: TrafficRouteContext,
): Promise<TrafficRoute> {
  if (waypoints.length < 2) {
    return createUnavailableRoute(waypoints, basePathProfile, "at least two waypoints are required");
  }

  const legCount = waypoints.length - 1;
  const resolvedLegProfiles: TrafficProfile[] = Array.from({ length: legCount }, (_, index) => {
    const candidate = legProfiles?.[index];
    return candidate ?? basePathProfile;
  });

  const isUniform = resolvedLegProfiles.every((profile) => profile === basePathProfile);
  if (isUniform) {
    return getTrafficRoute(waypoints, basePathProfile, context);
  }

  const normalized = waypoints
    .filter((point) => isFiniteNumber(point.latitude) && isFiniteNumber(point.longitude))
    .map(normalizeWaypoint);

  if (normalized.length < 2) {
    return createUnavailableRoute(waypoints, basePathProfile, "insufficient waypoint coordinates");
  }

  const legRoutes = await Promise.all(
    resolvedLegProfiles.map((profile, index) =>
      getTrafficRoute([normalized[index], normalized[index + 1]], profile, context).then(
        (route) => ({
          profile,
          route,
        }),
      ),
    ),
  );

  const legs: TrafficRoute["legs"] = legRoutes.map(({ profile, route }, index) => ({
    distanceMeters: isFiniteNumber(route.distanceMeters) ? route.distanceMeters! : 0,
    durationSeconds: isFiniteNumber(route.durationSeconds) ? route.durationSeconds! : 0,
    fromIndex: index,
    toIndex: index + 1,
    profile,
    geometry: route.geometry ?? null,
  }));

  const totalDistance = legs.reduce((sum, leg) => sum + (leg.distanceMeters || 0), 0);
  const totalDuration = legs.reduce((sum, leg) => sum + (leg.durationSeconds || 0), 0);
  const anyDegraded = legRoutes.some(({ route }) => route.status !== "ok");
  const providerSet = new Set(legRoutes.map(({ route }) => route.provider));
  const compositeProvider: TrafficRoute["provider"] = providerSet.has("amap")
    ? "amap"
    : providerSet.has("synthetic")
      ? "synthetic"
      : "osrm";

  return {
    provider: compositeProvider,
    status: anyDegraded ? "degraded" : "ok",
    profile: basePathProfile,
    distanceMeters: totalDistance > 0 ? totalDistance : null,
    durationSeconds: totalDuration > 0 ? totalDuration : null,
    geometry: null,
    legs,
    waypoints: normalized,
    generatedAt: nowIso(),
    unavailableReason: anyDegraded ? "部分路段无法精确规划，采用段内近似" : null,
  };
}

const PROFILE_LABEL: Record<TrafficProfile, string> = {
  driving: "驾车",
  walking: "步行",
  cycling: "骑行",
  bus: "公交",
  rail: "高铁",
  metro: "地铁",
  flight: "飞机",
};

export function formatTrafficProfileLabel(profile: TrafficProfile) {
  return PROFILE_LABEL[profile];
}

/**
 * 基于距离给出推荐出行方式：
 * - < 1.2km 步行
 * - 1.2 - 5km 骑行
 * - 5 - 30km 驾车
 * - 30 - 150km 高铁
 * - >= 150km 飞机
 *
 * 注：地铁作为城市内专属工具，不进入自动推荐；由用户手动指定。
 */
export function recommendTrafficProfile(distanceMeters: number | null): TrafficProfile {
  if (!isFiniteNumber(distanceMeters) || distanceMeters! <= 0) {
    return "driving";
  }

  if (distanceMeters! < 1200) {
    return "walking";
  }

  if (distanceMeters! < 5000) {
    return "cycling";
  }

  if (distanceMeters! < 30_000) {
    return "driving";
  }

  if (distanceMeters! < 150_000) {
    return "rail";
  }

  return "flight";
}

/** 按相邻点直线距离为每一段推荐出行方式（与 `recommendTrafficProfile` 规则一致）。 */
export function recommendLegProfilesForWaypoints(
  waypoints: Array<{ latitude: number; longitude: number }>,
): TrafficProfile[] {
  const profiles: TrafficProfile[] = [];
  for (let i = 0; i < waypoints.length - 1; i += 1) {
    const d = haversineMeters(waypoints[i], waypoints[i + 1]);
    profiles.push(recommendTrafficProfile(d));
  }
  return profiles;
}

/* ============================================================
 * Synthetic routing for non-OSRM profiles (rail / metro / flight)
 * ============================================================ */

type SyntheticProfileConfig = {
  /**
   * 点对点平均速度（米/秒），已粗略吸收停站/换乘/爬升时间。
   */
  averageSpeedMps: number;
  /**
   * 对每段行程叠加的固定 overhead（秒），模拟安检、候车、起飞前准备等。
   */
  fixedOverheadSec: number;
  /**
   * 说明：展示在 unavailableReason / 日志里，提示用户此段为估算值。
   */
  note: string;
};

const SYNTHETIC_PROFILE_CONFIG: Record<
  Exclude<TrafficProfile, "driving" | "walking" | "cycling">,
  SyntheticProfileConfig
> = {
  bus: {
    averageSpeedMps: 18_000 / 3600, // ~18 km/h 市区公交均速（含停站/红绿灯）
    fixedOverheadSec: 6 * 60,
    note: "公交路径为直线距离 + 平均时速估算，实际路线请以公交 App 为准",
  },
  rail: {
    averageSpeedMps: 250_000 / 3600, // ~250 km/h
    fixedOverheadSec: 30 * 60,
    note: "高铁路径为直线距离 + 平均时速估算，请以官方时刻表为准",
  },
  metro: {
    averageSpeedMps: 35_000 / 3600, // ~35 km/h 含换乘停站
    fixedOverheadSec: 8 * 60,
    note: "地铁路径为直线距离 + 平均时速估算，换乘耗时请以各城市实际线路为准",
  },
  flight: {
    averageSpeedMps: 750_000 / 3600, // ~750 km/h 巡航速度
    fixedOverheadSec: 120 * 60,
    note: "飞机路径为大圆距离 + 巡航速度估算，已叠加 2 小时地面衔接",
  },
};

function haversineMeters(
  from: TrafficRouteWaypoint,
  to: TrafficRouteWaypoint,
): number {
  const R = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(to.latitude - from.latitude);
  const dLon = toRad(to.longitude - from.longitude);
  const lat1 = toRad(from.latitude);
  const lat2 = toRad(to.latitude);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.sin(dLon / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

function buildSyntheticLeg(
  from: TrafficRouteWaypoint,
  to: TrafficRouteWaypoint,
  profile: Exclude<TrafficProfile, "driving" | "walking" | "cycling">,
  fromIndex: number,
): TrafficRouteLeg {
  const config = SYNTHETIC_PROFILE_CONFIG[profile];
  const distance = haversineMeters(from, to);
  const travel = distance / config.averageSpeedMps;
  const duration = travel + config.fixedOverheadSec;
  const geometry = encodeGooglePolyline([
    [from.latitude, from.longitude],
    [to.latitude, to.longitude],
  ]);
  return {
    distanceMeters: distance,
    durationSeconds: duration,
    fromIndex,
    toIndex: fromIndex + 1,
    profile,
    geometry,
  };
}

function buildSyntheticRoute(
  waypoints: TrafficRouteWaypoint[],
  profile: TrafficProfile,
): TrafficRoute {
  if (isOsrmTrafficProfile(profile)) {
    // Should not be called in this branch; fall through degraded route defensively
    return createUnavailableRoute(waypoints, profile, "synthetic route requested for osrm profile");
  }

  const syntheticProfile = profile as Exclude<TrafficProfile, OsrmTrafficProfile>;
  const legs: TrafficRouteLeg[] = [];
  const encodedPolyPoints: Array<[number, number]> = [];
  for (let i = 0; i < waypoints.length - 1; i += 1) {
    const leg = buildSyntheticLeg(waypoints[i], waypoints[i + 1], syntheticProfile, i);
    legs.push(leg);
    if (i === 0) {
      encodedPolyPoints.push([waypoints[i].latitude, waypoints[i].longitude]);
    }
    encodedPolyPoints.push([waypoints[i + 1].latitude, waypoints[i + 1].longitude]);
  }

  const totalDistance = legs.reduce((sum, leg) => sum + leg.distanceMeters, 0);
  const totalDuration = legs.reduce((sum, leg) => sum + leg.durationSeconds, 0);

  return {
    provider: "synthetic",
    status: "ok",
    profile,
    distanceMeters: totalDistance > 0 ? totalDistance : null,
    durationSeconds: totalDuration > 0 ? totalDuration : null,
    geometry: encodeGooglePolyline(encodedPolyPoints),
    legs,
    waypoints,
    generatedAt: nowIso(),
    unavailableReason: SYNTHETIC_PROFILE_CONFIG[syntheticProfile].note,
  };
}

