import type { GeoPoint } from "@/server/types";
import {
  amapGeocode,
  amapPoiAroundSearch,
  amapPoiTextSearch,
  isAmapConfigured,
  type AmapPoi,
} from "@/server/services/amap-service";

const PHOTON_API_URL = "https://photon.komoot.io/api/";
const REQUEST_TIMEOUT_MS = 6000;

type PhotonFeature = {
  properties?: {
    osm_id?: number;
    osm_type?: string;
    type?: string;
    name?: string;
    street?: string;
    city?: string;
    county?: string;
    district?: string;
    state?: string;
    country?: string;
    countrycode?: string;
    extent?: [number, number, number, number];
    amenity?: string;
    tourism?: string;
  };
  geometry?: {
    coordinates?: [number, number];
  };
};

type PhotonResponse = {
  features?: PhotonFeature[];
};

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function normalize(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, "");
}

function haversineKm(a: GeoPoint, b: GeoPoint) {
  const R = 6371;
  const toRad = (value: number) => (value * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLng = toRad(b.longitude - a.longitude);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h =
    sinLat * sinLat +
    Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * sinLng * sinLng;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

type FeatureScore = {
  total: number;
  nameScore: number;
};

function scoreFeature(
  feature: PhotonFeature,
  params: {
    query: string;
    center?: GeoPoint | null;
    maxDistanceKm: number;
    stopKind?: "sight" | "food" | "hotel" | "transport";
  },
): FeatureScore {
  const NEG_INF: FeatureScore = { total: -Infinity, nameScore: 0 };
  const properties = feature.properties ?? {};
  const coordinates = feature.geometry?.coordinates;
  if (!coordinates || !isFiniteNumber(coordinates[0]) || !isFiniteNumber(coordinates[1])) {
    return NEG_INF;
  }

  const point: GeoPoint = { longitude: coordinates[0], latitude: coordinates[1] };
  const distanceKm = params.center ? haversineKm(params.center, point) : 0;

  if (params.center && distanceKm > params.maxDistanceKm) {
    return NEG_INF;
  }

  const normalizedQuery = normalize(params.query);
  const normalizedName = normalize(properties.name ?? "");
  const nameScore =
    normalizedName === normalizedQuery
      ? 1000
      : normalizedName.includes(normalizedQuery) || normalizedQuery.includes(normalizedName)
        ? 500
        : 0;

  let typeScore =
    properties.type === "attraction" || properties.type === "tourism"
      ? 80
      : properties.type === "house" || properties.type === "street"
        ? 20
        : properties.type === "city" || properties.type === "county"
          ? -40
          : 10;

  const amenity = String(properties.amenity ?? "");
  const tourism = String(properties.tourism ?? "");
  if (params.stopKind === "food" && ["restaurant", "cafe", "fast_food", "food_court", "bar"].includes(amenity)) {
    typeScore += 45;
  }
  if (
    params.stopKind === "hotel" &&
    (["hotel", "guest_house", "hostel", "motel"].includes(amenity) ||
      ["hotel", "guest_house", "hostel", "motel"].includes(tourism))
  ) {
    typeScore += 45;
  }

  const distancePenalty = params.center ? distanceKm * -2 : 0;

  return { total: nameScore + typeScore + distancePenalty, nameScore };
}

async function fetchPhoton(searchParams: Record<string, string>) {
  const url = new URL(PHOTON_API_URL);
  for (const [key, value] of Object.entries(searchParams)) {
    url.searchParams.set(key, value);
  }

  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.7",
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`photon returned ${response.status}`);
  }

  return (await response.json()) as PhotonResponse;
}

type GeocodePoiInput = {
  title: string;
  /**
   * Optional term to score features against. When the outer title concatenates
   * a city hint to help Photon narrow the search (e.g. "三亚湾 海南"), passing
   * the core POI term as `matchTerm` (e.g. "三亚湾") avoids the scorer matching
   * generic city features like "三亚" that technically contain the hint.
   */
  matchTerm?: string;
  destinationCenter?: GeoPoint | null;
  /** Maximum allowed distance from destinationCenter in kilometers. */
  maxDistanceKm?: number;
  /**
   * Optional city hint to narrow the AMap search, e.g. "三亚" / "海口".
   * Only used by the AMap path; Photon already gets it baked into `title`.
   */
  amapCity?: string;
  /**
   * 行程点类型，用于高德 POI `types` 收窄（对齐 amap-lbs-skill：keywords + city + types）。
   */
  stopKind?: "sight" | "food" | "hotel" | "transport";
};

/** WGS 坐标 + 可选的高德锚点（与 POI 检索同源，便于底图标柱）。 */
export type GeocodePoiDetail = {
  wgs: GeoPoint;
  amapPoiId?: string;
  /** GCJ-02，与高德底图一致；仅在高德 POI 命中时存在。 */
  locationGcj?: GeoPoint;
};

/**
 * Geocode a POI title; on the AMap path may return `amapPoiId` + `locationGcj`
 * from the winning POI. Photon path returns `{ wgs }` only.
 */
export async function geocodePoiDetailed(params: GeocodePoiInput): Promise<GeocodePoiDetail | null> {
  const query = params.title.trim();
  if (!query) {
    return null;
  }
  const matchTerm = (params.matchTerm ?? params.title).trim() || query;
  const maxDistanceKm = params.maxDistanceKm ?? 80;
  const amapTypes = amapPoiTypesForStopKind(params.stopKind);

  if (isAmapConfigured()) {
    try {
      const hit = await tryAmapGeocodeDetail({
        matchTerm,
        city: params.amapCity,
        center: params.destinationCenter ?? null,
        maxDistanceKm,
        types: amapTypes,
        stopKind: params.stopKind,
      });
      if (hit) {
        const out: GeocodePoiDetail = { wgs: hit.wgs };
        if (hit.poi?.id) {
          out.amapPoiId = hit.poi.id;
        }
        if (hit.poi?.gcj02) {
          out.locationGcj = {
            latitude: hit.poi.gcj02.latitude,
            longitude: hit.poi.gcj02.longitude,
          };
        }
        return out;
      }
    } catch {
      // fall through to Photon
    }
  }

  const biasedSearch: Record<string, string> = {
    q: query,
    limit: "6",
    lang: "default",
  };

  if (params.destinationCenter) {
    biasedSearch.lat = String(params.destinationCenter.latitude);
    biasedSearch.lon = String(params.destinationCenter.longitude);
  }

  try {
    const response = await fetchPhoton(biasedSearch);
    const features = response.features ?? [];
    if (features.length === 0) {
      return null;
    }

    const ranked = features
      .map((feature) => ({
        feature,
        score: scoreFeature(feature, {
          query: matchTerm,
          center: params.destinationCenter ?? null,
          maxDistanceKm,
          stopKind: params.stopKind,
        }),
      }))
      .filter((entry) => Number.isFinite(entry.score.total))
      .sort((left, right) => right.score.total - left.score.total);

    const top = ranked[0];
    if (!top) {
      return null;
    }

    if (top.score.nameScore === 0) {
      return null;
    }

    const coordinates = top.feature.geometry?.coordinates;
    if (!coordinates) {
      return null;
    }

    return {
      wgs: {
        longitude: coordinates[0],
        latitude: coordinates[1],
      },
    };
  } catch {
    return null;
  }
}

/**
 * Geocode a point-of-interest title, preferring candidates near the optional
 * destination center. Returns null when no sufficiently-close match is found.
 */
export async function geocodePoi(params: GeocodePoiInput): Promise<GeoPoint | null> {
  const detail = await geocodePoiDetailed(params);
  return detail?.wgs ?? null;
}

/** 高德 POI 大类 typecode（与官方 / amap-lbs-skill 文档一致）。 */
function amapPoiTypesForStopKind(
  kind: "sight" | "food" | "hotel" | "transport" | undefined,
): string | undefined {
  switch (kind) {
    case "sight":
      return "110000";
    case "food":
      return "050000";
    case "hotel":
      return "100000";
    case "transport":
      return "150000";
    default:
      return undefined;
  }
}

function pickGeocodePoint(
  rows: Awaited<ReturnType<typeof amapGeocode>>,
  stopKind?: "sight" | "food" | "hotel" | "transport",
): GeoPoint | null {
  if (!rows?.length) return null;
  const sightLike =
    /兴趣点|风景名胜|体育休闲服务|科教文化服务|交通设施服务|地铁站|公交车站|门址|门牌/;
  const foodLike = /兴趣点|餐饮服务|美食|中餐厅|外国餐厅|快餐厅|冷饮店|糕饼店|甜品店|门址|门牌/;
  const hotelLike = /兴趣点|住宿服务|宾馆酒店|旅馆招待所|门址|门牌/;
  const generic =
    /兴趣点|风景名胜|门址|门牌|体育休闲服务|科教文化服务|交通设施服务|地铁站|公交车站/;

  let preferred: RegExp;
  if (stopKind === "food") {
    preferred = foodLike;
  } else if (stopKind === "hotel") {
    preferred = hotelLike;
  } else if (stopKind === "sight") {
    preferred = sightLike;
  } else {
    preferred = generic;
  }

  const row = rows.find((r) => preferred.test(r.level)) ?? rows.find((r) => generic.test(r.level)) ?? rows[0];
  return row ? { longitude: row.longitude, latitude: row.latitude } : null;
}

/**
 * AMap POI 搜索：先用 "关键字搜索 + 可选 city + 可选 types"（amap-lbs-skill 推荐组合），
 * 命中后按名称与距离打分；再放宽 city；再周边搜索；最后地理编码兜底。
 */
function compactForMatch(value: string) {
  return value.replace(/[\s·.,，。、;；:：'"''""（）()]/g, "").toLowerCase();
}

function fuzzyPoiNameScore(term: string, poiName: string): number {
  const a = compactForMatch(term);
  const b = compactForMatch(poiName);
  if (!a || !b) {
    return 0;
  }
  if (a === b) {
    return 100;
  }
  if (b.includes(a) || a.includes(b)) {
    return 78;
  }
  const short = a.length <= b.length ? a : b;
  const long = a.length <= b.length ? b : a;
  for (let len = Math.min(short.length, 12); len >= 3; len -= 1) {
    for (let i = 0; i <= short.length - len; i += 1) {
      if (long.includes(short.slice(i, i + len))) {
        return 52;
      }
    }
  }
  return 8;
}

function typecodeStopKindAdjust(typecode: string, stopKind?: "sight" | "food" | "hotel" | "transport"): number {
  const t = typecode ?? "";
  if (!stopKind) {
    return 0;
  }
  if (stopKind === "food") {
    if (t.startsWith("05")) {
      return 38;
    }
    if (t.startsWith("11") || t.startsWith("08")) {
      return -32;
    }
    return 0;
  }
  if (stopKind === "hotel") {
    if (t.startsWith("10")) {
      return 38;
    }
    if (t.startsWith("11")) {
      return -22;
    }
    return 0;
  }
  if (stopKind === "sight") {
    if (t.startsWith("11") || t.startsWith("08")) {
      return 22;
    }
    return 0;
  }
  return 0;
}

function pickBestAmapPoi(
  pois: AmapPoi[],
  term: string,
  center: GeoPoint | null,
  maxDistanceKm: number,
  stopKind?: "sight" | "food" | "hotel" | "transport",
): AmapPoi | null {
  if (pois.length === 0) return null;
  const scored = pois.map((p) => {
    const coord: GeoPoint = { longitude: p.longitude, latitude: p.latitude };
    const dist = center ? haversineKm(center, coord) : 0;
    if (center && dist > maxDistanceKm) {
      return { poi: p, score: -Infinity };
    }
    const nameScore = fuzzyPoiNameScore(term, p.name);
    const typeAdj = typecodeStopKindAdjust(p.typecode, stopKind);
    return { poi: p, score: nameScore + typeAdj - dist * 1.15 };
  });
  const top = scored.filter((s) => Number.isFinite(s.score)).sort((a, b) => b.score - a.score)[0];
  return top?.poi ?? null;
}

type AmapGeocodeHit = { wgs: GeoPoint; poi: AmapPoi | null };

async function tryAmapGeocodeDetail(params: {
  matchTerm: string;
  city?: string;
  center: GeoPoint | null;
  maxDistanceKm: number;
  /** 高德 POI types，如 050000；多个用 | 分隔 */
  types?: string;
  stopKind?: "sight" | "food" | "hotel" | "transport";
}): Promise<AmapGeocodeHit | null> {
  const term = params.matchTerm.trim();
  if (!term) return null;

  const runText = async (types: string | undefined, cityLimit: boolean): Promise<AmapGeocodeHit | null> => {
    const pois = await amapPoiTextSearch({
      keywords: term,
      types,
      city: params.city,
      cityLimit: Boolean(params.city) && cityLimit,
      offset: 15,
    });
    const poi = pickBestAmapPoi(pois, term, params.center, params.maxDistanceKm, params.stopKind);
    if (!poi) return null;
    return { wgs: { latitude: poi.latitude, longitude: poi.longitude }, poi };
  };

  // 1) 关键字 + 城市 + types（景点/美食等更准）
  try {
    if (params.types) {
      const best = await runText(params.types, true);
      if (best) return best;
    }
  } catch {
    // continue
  }

  try {
    const best = await runText(undefined, true);
    if (best) return best;
  } catch {
    // continue
  }

  // 2) 若前一轮限定了城市，再放开城市限制重试一次
  if (params.city) {
    try {
      if (params.types) {
        const pois = await amapPoiTextSearch({
          keywords: term,
          types: params.types,
          city: params.city,
          cityLimit: false,
          offset: 15,
        });
        const poi = pickBestAmapPoi(pois, term, params.center, params.maxDistanceKm, params.stopKind);
        if (poi) return { wgs: { latitude: poi.latitude, longitude: poi.longitude }, poi };
      }
    } catch {
      // continue
    }
    try {
      const pois = await amapPoiTextSearch({
        keywords: term,
        city: params.city,
        cityLimit: false,
        offset: 15,
      });
      const poi = pickBestAmapPoi(pois, term, params.center, params.maxDistanceKm, params.stopKind);
      if (poi) return { wgs: { latitude: poi.latitude, longitude: poi.longitude }, poi };
    } catch {
      // continue
    }
  }

  // 3) 若有 center，退化为周边搜索（半径上限 10km，matchTerm 做过滤）
  if (params.center) {
    try {
      const pois = await amapPoiAroundSearch({
        center: params.center,
        keywords: term,
        types: params.types,
        radius: Math.min(10000, Math.round(params.maxDistanceKm * 1000)),
        offset: 15,
      });
      const poi = pickBestAmapPoi(pois, term, params.center, params.maxDistanceKm, params.stopKind);
      if (poi) return { wgs: { latitude: poi.latitude, longitude: poi.longitude }, poi };
    } catch {
      // continue
    }
  }

  // 4) 地理编码兜底（结构化地址 / 地名；无 POI id）
  try {
    const address = params.city ? `${params.city}${term}` : term;
    const geo = await amapGeocode(address, params.city);
    const pt = pickGeocodePoint(geo, params.stopKind);
    if (pt && params.center && haversineKm(params.center, pt) > params.maxDistanceKm) {
      return null;
    }
    if (pt) return { wgs: pt, poi: null };
  } catch {
    // continue
  }

  return null;
}
