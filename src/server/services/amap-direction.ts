/**
 * 高德路径规划 Web 服务：驾车 / 步行 / 骑行 / 公交地铁换乘。
 * 入参为 WGS-84，请求前转 GCJ-02；polyline 回包后转 WGS-84，再编码为 Google polyline
 * 供前端 Leaflet/OSRM 风格解码。
 */

import { getRuntimeConfig } from "@/server/config";
import { gcj02ToWgs84, isRoughlyChinaMainland, wgs84ToGcj02 } from "@/lib/coord-convert";
import { encodeGooglePolyline } from "@/lib/polyline-codec";
import type { TrafficProfile, TrafficRouteWaypoint } from "@/server/types";

const AMAP_BASE = "https://restapi.amap.com";
const REQUEST_TIMEOUT_MS = 15_000;

type AmapBase = { status?: string; info?: string; infocode?: string };

function resolveKey(): string | null {
  const key = getRuntimeConfig().integrations.amapApiKey?.trim();
  return key && key.length > 0 ? key : null;
}

function toAmapOriginDest(a: TrafficRouteWaypoint, b: TrafficRouteWaypoint) {
  const o = wgs84ToGcj02(a.longitude, a.latitude);
  const d = wgs84ToGcj02(b.longitude, b.latitude);
  return {
    origin: `${o.longitude.toFixed(6)},${o.latitude.toFixed(6)}`,
    destination: `${d.longitude.toFixed(6)},${d.latitude.toFixed(6)}`,
  };
}

/** 解析 `"lng,lat;lng,lat"`（高德 GCJ-02）→ WGS-84 的 `[lat,lng]` 供 polyline 编码 */
function parseAmapPolylineString(poly: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  if (!poly || typeof poly !== "string") return out;
  for (const chunk of poly.split(";")) {
    const [lngS, latS] = chunk.split(",", 2);
    const lngG = Number.parseFloat(lngS);
    const latG = Number.parseFloat(latS);
    if (!Number.isFinite(lngG) || !Number.isFinite(latG)) continue;
    const w = gcj02ToWgs84(lngG, latG);
    const pair: [number, number] = [w.latitude, w.longitude];
    const last = out[out.length - 1];
    if (last && last[0] === pair[0] && last[1] === pair[1]) continue;
    out.push(pair);
  }
  return out;
}

function mergeStepPolylines(steps: Array<{ polyline?: string }> | undefined): Array<[number, number]> {
  const merged: Array<[number, number]> = [];
  if (!steps) return merged;
  for (const step of steps) {
    const pts = parseAmapPolylineString(step.polyline ?? "");
    for (const p of pts) {
      const last = merged[merged.length - 1];
      if (last && last[0] === p[0] && last[1] === p[1]) continue;
      merged.push(p);
    }
  }
  return merged;
}

async function amapJson<T extends AmapBase>(
  path: string,
  params: Record<string, string | number | undefined>,
): Promise<T | null> {
  const key = resolveKey();
  if (!key) return null;
  const url = new URL(AMAP_BASE + path);
  url.searchParams.set("key", key);
  url.searchParams.set("output", "JSON");
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  try {
    const response = await fetch(url.toString(), {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

type PathShape = {
  distance?: string | number;
  duration?: string | number;
  /** 部分接口整段一条 polyline */
  polyline?: string;
  steps?: Array<{ polyline?: string }>;
};

function pickPath(json: { route?: { paths?: PathShape[] } } | null): PathShape | null {
  const paths = json?.route?.paths;
  if (!paths || paths.length === 0) return null;
  return paths[0] ?? null;
}

export type AmapDirectionOk = {
  ok: true;
  distanceMeters: number;
  durationSeconds: number;
  geometry: string;
};

export type AmapDirectionFail = { ok: false; reason: string };

export type AmapDirectionResult = AmapDirectionOk | AmapDirectionFail;

function pathToResult(path: PathShape | null): AmapDirectionResult {
  if (!path) return { ok: false, reason: "no_path" };
  let pts = mergeStepPolylines(path.steps);
  if (pts.length < 2 && path.polyline) {
    pts = parseAmapPolylineString(path.polyline);
  }
  if (pts.length < 2) return { ok: false, reason: "empty_polyline" };
  const dist =
    typeof path.distance === "string"
      ? Number.parseFloat(path.distance)
      : typeof path.distance === "number"
        ? path.distance
        : NaN;
  const dur =
    typeof path.duration === "string"
      ? Number.parseFloat(path.duration)
      : typeof path.duration === "number"
        ? path.duration
        : NaN;
  return {
    ok: true,
    distanceMeters: Number.isFinite(dist) ? dist : 0,
    durationSeconds: Number.isFinite(dur) ? dur : 0,
    geometry: encodeGooglePolyline(pts),
  };
}

/** 驾车 / 步行 — v3 */
export async function amapDirectionV3(
  from: TrafficRouteWaypoint,
  to: TrafficRouteWaypoint,
  mode: "driving" | "walking",
): Promise<AmapDirectionResult> {
  const { origin, destination } = toAmapOriginDest(from, to);
  const json = await amapJson<AmapBase & { route?: { paths?: PathShape[] } }>(
    `/v3/direction/${mode}`,
    { origin, destination, extensions: "all" },
  );
  if (!json || json.status !== "1") {
    return { ok: false, reason: json?.info ?? "amap_error" };
  }
  return pathToResult(pickPath(json));
}

/** 骑行 — v4（与 v3 结构不同） */
export async function amapDirectionBicycling(
  from: TrafficRouteWaypoint,
  to: TrafficRouteWaypoint,
): Promise<AmapDirectionResult> {
  const { origin, destination } = toAmapOriginDest(from, to);
  const json = await amapJson<
    AmapBase & { data?: { paths?: PathShape[] }; errcode?: number | string }
  >("/v4/direction/bicycling", { origin, destination });

  const err = json?.errcode;
  const v4Ok = err === 0 || err === "0";
  const path =
    json?.data?.paths?.[0] ??
    (json as { route?: { paths?: PathShape[] } }).route?.paths?.[0] ??
    null;
  if (!json || !v4Ok || !path) {
    return { ok: false, reason: (json as { errdetail?: string })?.errdetail ?? "bicycle_v4_error" };
  }
  return pathToResult(path);
}

type TransitSeg = {
  walking?: { steps?: Array<{ polyline?: string }> };
  bus?: { buslines?: Array<{ polyline?: string }> };
  /** 地铁 / 火车等轨交段 */
  railway?: { polyline?: string };
  entrance?: { location?: string };
  exit?: { location?: string };
};

/** 公交地铁换乘 — v3；需 city（起点城市中文或 adcode） */
export async function amapDirectionTransit(
  from: TrafficRouteWaypoint,
  to: TrafficRouteWaypoint,
  city: string,
  cityd?: string,
): Promise<AmapDirectionResult> {
  const { origin, destination } = toAmapOriginDest(from, to);
  const json = await amapJson<
    AmapBase & { route?: { transits?: Array<{ distance?: string; duration?: string; segments?: TransitSeg[] }> } }
  >("/v3/direction/transit/integrated", {
    origin,
    destination,
    city: city.trim(),
    cityd: (cityd ?? city).trim(),
    strategy: 0,
    nightflag: 0,
  });
  if (!json || json.status !== "1") {
    return { ok: false, reason: json?.info ?? "transit_error" };
  }
  const transit = json.route?.transits?.[0];
  if (!transit?.segments?.length) {
    return { ok: false, reason: "no_transit_plan" };
  }
  const merged: Array<[number, number]> = [];
  for (const seg of transit.segments) {
    if (seg.walking?.steps) {
      const pts = mergeStepPolylines(seg.walking.steps);
      for (const p of pts) {
        const last = merged[merged.length - 1];
        if (last && last[0] === p[0] && last[1] === p[1]) continue;
        merged.push(p);
      }
    }
    if (seg.bus?.buslines) {
      for (const line of seg.bus.buslines) {
        const pts = parseAmapPolylineString(line.polyline ?? "");
        for (const p of pts) {
          const last = merged[merged.length - 1];
          if (last && last[0] === p[0] && last[1] === p[1]) continue;
          merged.push(p);
        }
      }
    }
    if (seg.railway?.polyline) {
      const pts = parseAmapPolylineString(seg.railway.polyline);
      for (const p of pts) {
        const last = merged[merged.length - 1];
        if (last && last[0] === p[0] && last[1] === p[1]) continue;
        merged.push(p);
      }
    }
  }
  if (merged.length < 2) return { ok: false, reason: "transit_polyline_empty" };
  const dist = Number.parseFloat(String(transit.distance ?? "0"));
  const dur = Number.parseFloat(String(transit.duration ?? "0"));
  return {
    ok: true,
    distanceMeters: Number.isFinite(dist) ? dist : 0,
    durationSeconds: Number.isFinite(dur) ? dur : 0,
    geometry: encodeGooglePolyline(merged),
  };
}

export function shouldTryAmapForWaypoints(a: TrafficRouteWaypoint, b: TrafficRouteWaypoint): boolean {
  if (!resolveKey()) return false;
  const { latitude: lat1, longitude: lng1 } = a;
  const { latitude: lat2, longitude: lng2 } = b;
  return (
    typeof lat1 === "number" &&
    typeof lng1 === "number" &&
    typeof lat2 === "number" &&
    typeof lng2 === "number" &&
    isRoughlyChinaMainland(lat1, lng1) &&
    isRoughlyChinaMainland(lat2, lng2)
  );
}

/**
 * 对外统一入口：按出行 profile 选高德子接口；不支持或失败返回 ok:false。
 */
export async function tryAmapRouteForProfile(
  from: TrafficRouteWaypoint,
  to: TrafficRouteWaypoint,
  profile: TrafficProfile,
  opts: { transitCity?: string },
): Promise<AmapDirectionResult> {
  if (!shouldTryAmapForWaypoints(from, to)) return { ok: false, reason: "skip_amap" };

  switch (profile) {
    case "driving":
      return amapDirectionV3(from, to, "driving");
    case "walking":
      return amapDirectionV3(from, to, "walking");
    case "cycling": {
      const b = await amapDirectionBicycling(from, to);
      if (b.ok) return b;
      return { ok: false, reason: "bicycle_fallback" };
    }
    case "bus":
    case "metro": {
      const city = opts.transitCity?.trim();
      if (!city) return { ok: false, reason: "transit_city_required" };
      return amapDirectionTransit(from, to, city, city);
    }
    case "rail": {
      const city = opts.transitCity?.trim();
      if (!city) return { ok: false, reason: "transit_city_required" };
      return amapDirectionTransit(from, to, city, city);
    }
    default:
      return { ok: false, reason: "profile_not_amap" };
  }
}
