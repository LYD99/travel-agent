import { getRuntimeConfig } from "@/server/config";
import { gcj02ToWgs84, parseAmapGcjLngLat, parseAmapLngLat, wgs84ToGcj02, type LngLat } from "@/lib/coord-convert";

/**
 * 高德开放平台 Web 服务（与官方示例及 ModelScope 技能对齐）：
 * @see https://modelscope.cn/skills/@AMap-Web/amap-lbs-skill
 * @see https://github.com/AMap-Web/amap-lbs-skill
 *
 * High-德 Open Platform — Web Service integrations.
 *
 * Scope covered here:
 *  - POI 关键字搜索      /v3/place/text
 *  - POI 周边搜索        /v3/place/around
 *  - 地理编码           /v3/geocode/geo
 *  - 天气查询           /v3/weather/weatherInfo  (base=实时 / all=预报)
 *
 * Everything returns **WGS-84** coordinates; the GCJ-02 → WGS-84 conversion
 * is applied inside each function so the rest of the codebase (OSM tiles,
 * OSRM, Leaflet) does not need to know AMap's coordinate system.
 *
 * Each function is null-safe when the API key is missing — callers can
 * use it as a "try amap first, fallback to X" pattern without extra
 * guards.
 */

const AMAP_BASE = "https://restapi.amap.com";
const REQUEST_TIMEOUT_MS = 12_000;

type AmapBaseResponse = {
  /** AMap status code: "1" = ok, "0" = error */
  status?: string;
  info?: string;
  infocode?: string;
};

export type AmapPoi = {
  id: string;
  name: string;
  type: string;
  typecode: string;
  address: string;
  city: string;
  adname: string;
  province: string;
  /** WGS-84 coords (converted from GCJ-02). */
  latitude: number;
  longitude: number;
  /** 高德返回的原始 GCJ-02，用于与高德底图叠标时避免 WGS↔GCJ 往返误差 */
  gcj02?: LngLat;
  /** Distance in meters when returned by /place/around. */
  distance?: number;
  tel?: string;
  /** Raw "tag" field from AMap, usually a comma-list of attributes. */
  tag?: string;
  /** Business area, e.g. "三亚湾" / "西湖". */
  businessArea?: string;
};

export type AmapGeocodeResult = {
  /** Canonical formatted address AMap returns (省+市+区+路+号). */
  formattedAddress: string;
  country: string;
  province: string;
  city: string;
  district: string;
  adcode: string;
  /** WGS-84 coords. */
  latitude: number;
  longitude: number;
  /** AMap's match level: "国家" / "省" / "市" / "区县" / "乡镇" / "道路" / "兴趣点" / ... */
  level: string;
};

export type AmapWeatherLive = {
  province: string;
  city: string;
  adcode: string;
  weather: string; // 中文, e.g. "多云"
  temperature: string; // °C, integer
  winddirection: string; // 风向, e.g. "东南"
  windpower: string; // 风力等级, e.g. "≤3"
  humidity: string; // %
  reporttime: string; // "2026-04-22 15:00:00"
};

export type AmapWeatherForecastEntry = {
  date: string; // "2026-04-23"
  week: string; // 1-7
  dayweather: string;
  nightweather: string;
  daytemp: string;
  nighttemp: string;
  daywind: string;
  nightwind: string;
  daypower: string;
  nightpower: string;
};

export type AmapWeather = {
  live: AmapWeatherLive | null;
  forecast: AmapWeatherForecastEntry[];
  reporttime: string | null;
};

export function isAmapConfigured(): boolean {
  return Boolean(getRuntimeConfig().integrations.amapApiKey?.trim());
}

function resolveApiKey(): string | null {
  const key = getRuntimeConfig().integrations.amapApiKey?.trim();
  return key && key.length > 0 ? key : null;
}

async function amapGet<T extends AmapBaseResponse>(
  path: string,
  params: Record<string, string | number | undefined>,
): Promise<T | null> {
  const key = resolveApiKey();
  if (!key) return null;

  const url = new URL(AMAP_BASE + path);
  url.searchParams.set("key", key);
  url.searchParams.set("output", "JSON");
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") {
      url.searchParams.set(k, String(v));
    }
  }

  try {
    const response = await fetch(url.toString(), {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      return null;
    }
    const json = (await response.json()) as T;
    if (json.status !== "1") {
      // AMap returns status="0" for quota/signature/param errors; we log
      // and return null so callers fall back to their other providers.
      console.warn(
        `[amap] ${path} failed status=${json.status} info=${json.info} code=${json.infocode}`,
      );
      return null;
    }
    return json;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[amap] ${path} network/timeout: ${reason}`);
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* POI search                                                         */
/* ------------------------------------------------------------------ */

type AmapPoiRaw = {
  id?: string;
  name?: string;
  type?: string;
  typecode?: string;
  address?: string | unknown[];
  pname?: string;
  cityname?: string;
  adname?: string;
  location?: string;
  distance?: string;
  tel?: string | unknown[];
  tag?: string | unknown[];
  business_area?: string | unknown[];
};

function normalizePoi(raw: AmapPoiRaw): AmapPoi | null {
  const gcj = parseAmapGcjLngLat(raw.location);
  if (!gcj) return null;
  const wgs = gcj02ToWgs84(gcj.longitude, gcj.latitude);
  const flatten = (v: unknown): string =>
    typeof v === "string" ? v : Array.isArray(v) ? "" : String(v ?? "");
  return {
    id: raw.id ?? "",
    name: raw.name ?? "",
    type: raw.type ?? "",
    typecode: raw.typecode ?? "",
    address: flatten(raw.address),
    city: raw.cityname ?? "",
    adname: raw.adname ?? "",
    province: raw.pname ?? "",
    latitude: wgs.latitude,
    longitude: wgs.longitude,
    gcj02: { longitude: gcj.longitude, latitude: gcj.latitude },
    distance: raw.distance ? Number.parseFloat(String(raw.distance)) : undefined,
    tel: flatten(raw.tel) || undefined,
    tag: flatten(raw.tag) || undefined,
    businessArea: flatten(raw.business_area) || undefined,
  };
}

/**
 * 关键字搜索 — /v3/place/text
 * https://lbs.amap.com/api/webservice/guide/api/search#text
 */
export async function amapPoiTextSearch(params: {
  keywords: string;
  types?: string;
  city?: string;
  /** If true, restrict strictly to the city (default true for tighter results). */
  cityLimit?: boolean;
  page?: number;
  offset?: number;
  /** When true, also pull `business` extensions (opening hours, rating…). */
  extensions?: "base" | "all";
}): Promise<AmapPoi[]> {
  if (!params.keywords.trim()) return [];
  const json = await amapGet<
    AmapBaseResponse & { pois?: AmapPoiRaw[] }
  >("/v3/place/text", {
    keywords: params.keywords,
    types: params.types,
    city: params.city,
    citylimit: params.cityLimit === false ? "false" : "true",
    page: params.page ?? 1,
    offset: params.offset ?? 10,
    extensions: params.extensions ?? "base",
  });
  if (!json?.pois) return [];
  return json.pois
    .map((raw) => normalizePoi(raw))
    .filter((p): p is AmapPoi => p !== null);
}

/**
 * 周边搜索 — /v3/place/around
 * https://lbs.amap.com/api/webservice/guide/api/search#around
 */
export async function amapPoiAroundSearch(params: {
  /** WGS-84 coords; we convert them back to GCJ-02 before sending. */
  center: LngLat;
  keywords?: string;
  types?: string;
  /** Search radius in meters, 0-50000. Defaults to 3000. */
  radius?: number;
  page?: number;
  offset?: number;
  extensions?: "base" | "all";
}): Promise<AmapPoi[]> {
  // AMap expects GCJ-02; we always work in WGS-84 externally.
  const g = wgs84ToGcj02(params.center.longitude, params.center.latitude);
  const locationStr = `${g.longitude.toFixed(6)},${g.latitude.toFixed(6)}`;

  const json = await amapGet<
    AmapBaseResponse & { pois?: AmapPoiRaw[] }
  >("/v3/place/around", {
    location: locationStr,
    keywords: params.keywords,
    types: params.types,
    radius: Math.min(50000, Math.max(0, params.radius ?? 3000)),
    page: params.page ?? 1,
    offset: params.offset ?? 10,
    extensions: params.extensions ?? "base",
  });
  if (!json?.pois) return [];
  return json.pois
    .map((raw) => normalizePoi(raw))
    .filter((p): p is AmapPoi => p !== null);
}

/* ------------------------------------------------------------------ */
/* Geocoding                                                          */
/* ------------------------------------------------------------------ */

type AmapGeocodeRaw = {
  formatted_address?: string | unknown[];
  country?: string | unknown[];
  province?: string | unknown[];
  city?: string | unknown[];
  district?: string | unknown[];
  adcode?: string | unknown[];
  location?: string | unknown[];
  level?: string | unknown[];
};

function flat(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return "";
  return v == null ? "" : String(v);
}

/**
 * 地理编码 — /v3/geocode/geo
 * https://lbs.amap.com/api/webservice/guide/api/georegeo#geo
 */
export async function amapGeocode(
  address: string,
  city?: string,
): Promise<AmapGeocodeResult[] | null> {
  const json = await amapGet<
    AmapBaseResponse & { geocodes?: AmapGeocodeRaw[] }
  >("/v3/geocode/geo", { address, city });
  if (!json?.geocodes) return null;
  const out: AmapGeocodeResult[] = [];
  for (const raw of json.geocodes) {
    const coords = parseAmapLngLat(flat(raw.location));
    if (!coords) continue;
    out.push({
      formattedAddress: flat(raw.formatted_address),
      country: flat(raw.country),
      province: flat(raw.province),
      city: flat(raw.city),
      district: flat(raw.district),
      adcode: flat(raw.adcode),
      latitude: coords.latitude,
      longitude: coords.longitude,
      level: flat(raw.level),
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Weather                                                            */
/* ------------------------------------------------------------------ */

type AmapLiveRaw = Record<string, unknown>;
type AmapForecastRaw = {
  city?: string;
  adcode?: string;
  province?: string;
  reporttime?: string;
  casts?: Array<Record<string, unknown>>;
};

/**
 * 天气查询 — /v3/weather/weatherInfo
 * https://lbs.amap.com/api/webservice/guide/api/weatherinfo
 *
 * - city 接受: 城市中文、中文全拼、citycode、adcode 中任一（实测 adcode 最稳）
 * - extensions="base" → 实时天气；"all" → 3-4 天预报
 *
 * 为了拿到完整信息，我们并行两次请求，合并成一个结构。
 */
export async function amapWeather(city: string): Promise<AmapWeather | null> {
  const [liveJson, forecastJson] = await Promise.all([
    amapGet<AmapBaseResponse & { lives?: AmapLiveRaw[] }>(
      "/v3/weather/weatherInfo",
      { city, extensions: "base" },
    ),
    amapGet<AmapBaseResponse & { forecasts?: AmapForecastRaw[] }>(
      "/v3/weather/weatherInfo",
      { city, extensions: "all" },
    ),
  ]);

  const live = liveJson?.lives?.[0];
  const forecast = forecastJson?.forecasts?.[0];

  if (!live && !forecast) return null;

  const liveOut: AmapWeatherLive | null = live
    ? {
        province: flat(live.province),
        city: flat(live.city),
        adcode: flat(live.adcode),
        weather: flat(live.weather),
        temperature: flat(live.temperature),
        winddirection: flat(live.winddirection),
        windpower: flat(live.windpower),
        humidity: flat(live.humidity),
        reporttime: flat(live.reporttime),
      }
    : null;

  const casts = forecast?.casts ?? [];
  const forecastOut: AmapWeatherForecastEntry[] = casts.map((c) => ({
    date: flat(c.date),
    week: flat(c.week),
    dayweather: flat(c.dayweather),
    nightweather: flat(c.nightweather),
    daytemp: flat(c.daytemp),
    nighttemp: flat(c.nighttemp),
    daywind: flat(c.daywind),
    nightwind: flat(c.nightwind),
    daypower: flat(c.daypower),
    nightpower: flat(c.nightpower),
  }));

  return {
    live: liveOut,
    forecast: forecastOut,
    reporttime: forecast?.reporttime ?? liveOut?.reporttime ?? null,
  };
}

/* ------------------------------------------------------------------ */
/* 地图链接（与 amap-lbs-skill 中 uri / 可视化思路一致，便于用户在高德 App 打开） */
/* ------------------------------------------------------------------ */

/** WGS-84 → GCJ-02 后生成 `uri.amap.com` 标注链接（高德 URI API）。 */
export function buildAmapMarkerUriFromWgs(name: string, wgsLongitude: number, wgsLatitude: number): string {
  const g = wgs84ToGcj02(wgsLongitude, wgsLatitude);
  const q = new URLSearchParams();
  q.set("position", `${g.longitude.toFixed(6)},${g.latitude.toFixed(6)}`);
  q.set("name", name.trim().slice(0, 80) || "POI");
  return `https://uri.amap.com/marker?${q.toString()}`;
}

/** 常用 POI 类型编码（高德 place/types），与 amap-lbs-skill README 表一致，可多选 `|` 拼接。 */
export const AMAP_POI_TYPE_PRESETS = {
  scenic: "110000",
  dining: "050000",
  hotel: "100000",
  shopping: "060000",
  transport: "150000",
} as const;

/** 行程点类型 → 高德 place/text 的 `types` 大类，与 geocoding-service 一致 */
export function amapTypesForStopKind(
  kind: "sight" | "food" | "hotel" | "transport" | undefined,
): string | undefined {
  switch (kind) {
    case "sight":
      return AMAP_POI_TYPE_PRESETS.scenic;
    case "food":
      return AMAP_POI_TYPE_PRESETS.dining;
    case "hotel":
      return AMAP_POI_TYPE_PRESETS.hotel;
    case "transport":
      return AMAP_POI_TYPE_PRESETS.transport;
    default:
      return undefined;
  }
}

/* ------------------------------------------------------------------ */
/* LLM-facing formatters                                              */
/* ------------------------------------------------------------------ */

export function formatPoisForLlm(pois: AmapPoi[], maxEntries = 8): string {
  if (pois.length === 0) return "no matches";
  return pois
    .slice(0, maxEntries)
    .map((p, i) => {
      const uri = buildAmapMarkerUriFromWgs(p.name, p.longitude, p.latitude);
      const parts = [
        `#${i + 1} ${p.name}`,
        p.type ? `(${p.type})` : "",
        p.address ? `@${p.address}` : "",
        p.city ? `[${p.city}${p.adname && p.adname !== p.city ? `·${p.adname}` : ""}]` : "",
        p.tel ? `tel=${p.tel}` : "",
        typeof p.distance === "number" ? `dist=${Math.round(p.distance)}m` : "",
        `coord=${p.longitude.toFixed(5)},${p.latitude.toFixed(5)} (WGS-84)`,
        `amap=${uri}`,
      ].filter(Boolean);
      return parts.join(" ");
    })
    .join("\n");
}
