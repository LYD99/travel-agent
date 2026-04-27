import { nowIso } from "@/server/utils";
import type { BusinessStatusSummary, GeoPoint } from "@/server/types";

const OVERPASS_API_URL = "https://overpass-api.de/api/interpreter";
const REQUEST_TIMEOUT_MS = 7000;
const SEARCH_RADIUS_METERS = 900;
const GENERIC_STOP_TITLES = [
  "抵达与入住",
  "午餐与短休",
  "下午游玩",
  "住宿休整",
  "核心游玩点",
  "返程前收尾行程",
];

type StopType = "sight" | "food" | "hotel" | "transport";

type OverpassElement = {
  id?: number;
  type?: "node" | "way" | "relation";
  lat?: number;
  lon?: number;
  center?: {
    lat?: number;
    lon?: number;
  };
  tags?: Record<string, string>;
};

type OverpassResponse = {
  elements?: OverpassElement[];
};

function normalizeText(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, "");
}

function escapeOverpassString(value: string) {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function createUnavailableSummary(stopTitle: string, reason: string): BusinessStatusSummary {
  return {
    provider: "overpass",
    status: "degraded",
    stopTitle,
    matchedName: null,
    category: null,
    openingHours: null,
    fee: null,
    summaryText: "营业状态待确认，建议出行前再次核对开放时间或预约要求。",
    shortStatus: "营业状态待确认",
    generatedAt: nowIso(),
    unavailableReason: reason,
  };
}

function isGenericStopTitle(title: string) {
  const normalized = normalizeText(title);
  return GENERIC_STOP_TITLES.some((candidate) => normalizeText(candidate) === normalized);
}

function extractElementPoint(element: OverpassElement): GeoPoint | null {
  if (typeof element.lat === "number" && typeof element.lon === "number") {
    return {
      latitude: element.lat,
      longitude: element.lon,
    };
  }

  if (typeof element.center?.lat === "number" && typeof element.center?.lon === "number") {
    return {
      latitude: element.center.lat,
      longitude: element.center.lon,
    };
  }

  return null;
}

function distanceScore(origin: GeoPoint, target: GeoPoint | null) {
  if (!target) {
    return 0;
  }

  const latitudeGap = origin.latitude - target.latitude;
  const longitudeGap = origin.longitude - target.longitude;
  const roughMeters = Math.sqrt(latitudeGap ** 2 + longitudeGap ** 2) * 111_000;
  return Math.max(0, 120 - roughMeters / 20);
}

function typeScore(tags: Record<string, string>, stopType: StopType) {
  const amenity = tags.amenity ?? "";
  const tourism = tags.tourism ?? "";
  const shop = tags.shop ?? "";

  if (stopType === "food" && ["restaurant", "cafe", "fast_food", "food_court", "bar"].includes(amenity)) {
    return 80;
  }

  if (stopType === "hotel" && ["hotel", "guest_house", "hostel", "motel"].includes(tourism || amenity)) {
    return 80;
  }

  if (stopType === "sight" && [tourism, amenity, shop].some(Boolean)) {
    return 50;
  }

  if (stopType === "transport" && ["station", "bus_station", "ferry_terminal"].includes(amenity)) {
    return 60;
  }

  return 0;
}

function rankElement(element: OverpassElement, params: {
  title: string;
  location: GeoPoint;
  stopType: StopType;
}) {
  const tags = element.tags ?? {};
  const name = tags["name:zh"] ?? tags.name ?? tags.official_name ?? "";
  const normalizedTitle = normalizeText(params.title);
  const normalizedName = normalizeText(name);
  let score = 0;

  if (normalizedName === normalizedTitle) {
    score += 200;
  } else if (normalizedName.includes(normalizedTitle) || normalizedTitle.includes(normalizedName)) {
    score += 100;
  }

  score += typeScore(tags, params.stopType);
  score += distanceScore(params.location, extractElementPoint(element));

  if (tags.opening_hours) {
    score += 30;
  }

  if (tags.fee) {
    score += 10;
  }

  return score;
}

function inferCategory(tags: Record<string, string>) {
  return tags.amenity ?? tags.tourism ?? tags.shop ?? tags.leisure ?? null;
}

function buildSummaryFromElement(stopTitle: string, element: OverpassElement): BusinessStatusSummary {
  const tags = element.tags ?? {};
  const matchedName = tags["name:zh"] ?? tags.name ?? tags.official_name ?? null;
  const openingHours = tags.opening_hours ?? null;
  const fee = tags.fee ?? null;
  const category = inferCategory(tags);

  const shortStatus = openingHours
    ? openingHours === "24/7"
      ? "24 小时开放"
      : `营业时间 ${openingHours.slice(0, 18)}`
    : "营业状态待确认";

  const summaryParts = [
    matchedName && matchedName !== stopTitle ? `匹配到 ${matchedName}` : null,
    category ? `类型 ${category}` : null,
    openingHours ? `营业时间 ${openingHours}` : "未找到明确营业时间",
    fee === "no" ? "疑似免费或无需门票" : fee === "yes" ? "可能涉及付费" : null,
  ].filter((value): value is string => Boolean(value));

  return {
    provider: "overpass",
    status: "ok",
    stopTitle,
    matchedName,
    category,
    openingHours,
    fee,
    summaryText: summaryParts.join("，") || "已找到相近点位，但营业状态仍建议人工确认。",
    shortStatus,
    generatedAt: nowIso(),
    unavailableReason: null,
  };
}

async function fetchOverpass(location: GeoPoint, title: string) {
  const query = [
    "[out:json][timeout:6];",
    "(",
    `node(around:${SEARCH_RADIUS_METERS},${location.latitude},${location.longitude})["name"~"${escapeOverpassString(title)}",i];`,
    `way(around:${SEARCH_RADIUS_METERS},${location.latitude},${location.longitude})["name"~"${escapeOverpassString(title)}",i];`,
    `relation(around:${SEARCH_RADIUS_METERS},${location.latitude},${location.longitude})["name"~"${escapeOverpassString(title)}",i];`,
    ");",
    "out tags center 10;",
  ].join("");

  const response = await fetch(OVERPASS_API_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
    },
    body: `data=${encodeURIComponent(query)}`,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`provider returned ${response.status}`);
  }

  return (await response.json()) as OverpassResponse;
}

export async function getBusinessStatusForStop(params: {
  title: string;
  stopType: StopType;
  location?: GeoPoint | null;
}) {
  const title = params.title.trim();
  if (!title) {
    return createUnavailableSummary("未命名点位", "empty stop title");
  }

  if (params.stopType === "transport") {
    return createUnavailableSummary(title, "transport stop does not require business-hours lookup");
  }

  if (isGenericStopTitle(title)) {
    return createUnavailableSummary(title, "generic stop title");
  }

  if (!params.location) {
    return createUnavailableSummary(title, "missing stop coordinates");
  }

  try {
    const payload = await fetchOverpass(params.location, title);
    const elements = payload.elements ?? [];
    if (elements.length === 0) {
      return createUnavailableSummary(title, "no matched poi from provider");
    }

    const [bestElement] = [...elements].sort(
      (left, right) =>
        rankElement(right, {
          title,
          location: params.location as GeoPoint,
          stopType: params.stopType,
        }) -
        rankElement(left, {
          title,
          location: params.location as GeoPoint,
          stopType: params.stopType,
        }),
    );

    if (!bestElement || rankElement(bestElement, {
      title,
      location: params.location,
      stopType: params.stopType,
    }) <= 0) {
      return createUnavailableSummary(title, "no ranked poi candidate");
    }

    return buildSummaryFromElement(title, bestElement);
  } catch (error) {
    return createUnavailableSummary(
      title,
      error instanceof Error ? error.message : "unknown business provider error",
    );
  }
}
