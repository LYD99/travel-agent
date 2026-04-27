import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { getDb } from "@/server/db/client";
import type { TripPlan } from "@/server/db/types";
import { PLANS_DIR } from "@/server/fs";
import { getBusinessStatusForStop } from "@/server/services/business-service";
import { geocodePoiDetailed } from "@/server/services/geocoding-service";
import { generateStructuredObject } from "@/server/services/llm-service";
import {
  getTrafficRouteWithLegProfiles,
  recommendLegProfilesForWaypoints,
  summarizeTrafficRoute,
  type TrafficRouteContext,
} from "@/server/services/traffic-service";
import { buildWeatherPlanningSnippet, geocodeDestination } from "@/server/services/weather-service";
import { createId, nowIso } from "@/server/utils";
import type {
  BusinessStatusSummary,
  GeoPoint,
  TrafficProfile,
  TrafficRoute,
  TrafficRouteWaypoint,
} from "@/server/types";

const weatherSchema = z.object({
  label: z.string().default("待确认"),
  temperature: z.string().default("--"),
  risk: z.string().default("待校验"),
});

const stopSchema = z.object({
  id: z.string().optional(),
  time: z.string().default("待定"),
  title: z.string().min(1),
  type: z.enum(["sight", "food", "hotel", "transport"]).default("sight"),
  description: z.string().default(""),
  status: z.string().default("建议确认"),
  location: z
    .object({
      latitude: z.number(),
      longitude: z.number(),
    })
    .optional(),
  /** 高德 POI id，与地理编码命中同源 */
  amapPoiId: z.string().optional(),
  /** GCJ-02，与高德底图一致；来自 POI 检索的原始坐标 */
  locationGcj: z
    .object({
      latitude: z.number(),
      longitude: z.number(),
    })
    .optional(),
});

const daySchema = z.object({
  id: z.string().optional(),
  dayLabel: z.string().min(1),
  date: z.string().optional(),
  theme: z.string().default("当日行程"),
  area: z.string().default("待确认"),
  route: z.string().default("待生成"),
  estimatedCost: z.string().default("待估算"),
  liveStatus: z.array(z.string().min(1)).default([]),
  weather: weatherSchema.default({
    label: "待确认",
    temperature: "--",
    risk: "待校验",
  }),
  routeMeta: z
    .object({
      profile: z
        .enum(["driving", "walking", "cycling", "bus", "rail", "metro", "flight"])
        .default("driving"),
      distanceMeters: z.number().nullable().default(null),
      durationSeconds: z.number().nullable().default(null),
      geometry: z.string().nullable().default(null),
      legs: z
        .array(
          z.object({
            distanceMeters: z.number(),
            durationSeconds: z.number(),
            fromIndex: z.number(),
            toIndex: z.number(),
            profile: z
              .enum(["driving", "walking", "cycling", "bus", "rail", "metro", "flight"])
              .optional(),
            geometry: z.string().nullable().optional(),
          }),
        )
        .default([]),
      status: z.enum(["ok", "degraded"]).default("degraded"),
      unavailableReason: z.string().nullable().default(null),
    })
    .optional(),
  stops: z.array(stopSchema).min(1),
});

export const structuredPlanSchema = z.object({
  title: z.string().min(1),
  destination: z.string().min(1),
  duration: z.string().min(1),
  budget: z.string().min(1),
  travelers: z.string().default("待确认同行人"),
  style: z.string().default("轻松游"),
  summary: z.string().default("AI 生成的初版旅游方案"),
  highlights: z.array(z.string().min(1)).min(1),
  liveStatus: z.array(z.string().min(1)).default(["已生成", "待校验实时信息"]),
  days: z.array(daySchema).min(1),
  /** 用户在工作台确认「地点方案」后为 true，之后才允许一键路线规划（顺序+时间+路网）。 */
  locationPlanConfirmed: z.boolean().optional(),
});

export type StructuredTravelPlan = z.infer<typeof structuredPlanSchema>;

type StoredPlanRecord = TripPlan & {
  plan?: StructuredTravelPlan;
};

type StoredPlanFile = {
  id: string;
  sessionId: string;
  version: number;
  title: string;
  destination: string;
  summary: ReturnType<typeof buildPlanSummary>;
  plan: StructuredTravelPlan;
  createdAt: string;
  updatedAt: string;
};

function mapPlan(row: Record<string, unknown>): TripPlan {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    title: String(row.title),
    destination: String(row.destination),
    summary: JSON.parse(String(row.summary_json)) as TripPlan["summary"],
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function coerceText(value: unknown, fallback: string) {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function extractDestination(prompt: string) {
  const explicitMatch =
    prompt.match(/去([\u4e00-\u9fa5A-Za-z]{2,12})/) ??
    prompt.match(/到([\u4e00-\u9fa5A-Za-z]{2,12})/) ??
    prompt.match(/在([\u4e00-\u9fa5A-Za-z]{2,12})玩/);

  return explicitMatch?.[1]?.replace(/玩$/, "") ?? "待确认目的地";
}

function extractDurationDays(prompt: string) {
  const match = prompt.match(/(\d+)\s*天/);
  const days = match ? Number(match[1]) : 3;
  return Number.isFinite(days) && days > 0 ? Math.min(days, 7) : 3;
}

function extractBudget(prompt: string) {
  const match = prompt.match(/预算\s*(\d{3,6})/);
  if (!match) {
    return "¥3000 - ¥4000";
  }

  const total = Number(match[1]);
  if (!Number.isFinite(total)) {
    return "¥3000 - ¥4000";
  }

  return `¥${Math.max(total - 500, 0)} - ¥${total}`;
}

function buildFallbackPlan(prompt: string) {
  const destination = extractDestination(prompt);
  const durationDays = extractDurationDays(prompt);
  const budget = extractBudget(prompt);
  const highlights = [
    "优先保证核心景点与酒店动线顺路",
    "每日节奏控制在可执行范围内",
    "为后续天气、营业状态和交通校验预留调整空间",
  ];

  return structuredPlanSchema.parse({
    title: `${destination} ${durationDays} 天旅行方案`,
    destination,
    duration: `${durationDays} 天`,
    budget,
    travelers: "1-2 人",
    style: "轻松 / 城市漫游 / 美食",
    summary: `基于“${prompt.slice(0, 48)}”生成的初版可编辑行程。`,
    highlights,
    liveStatus: ["已生成初版", "待接入实时信息校验"],
    days: Array.from({ length: durationDays }, (_, index) => ({
      dayLabel: `Day ${index + 1}`,
      theme: index === 0 ? "抵达与轻松游览" : index === durationDays - 1 ? "收尾与返程" : "核心游玩日",
      area: destination,
      route: index === 0 ? "酒店入住 -> 周边漫游 -> 晚餐" : "核心景点 -> 用餐 -> 返程休整",
      estimatedCost: index === 0 ? "¥800 - ¥1200" : "¥600 - ¥1000",
      liveStatus: ["营业状态待确认", "价格为预算估算"],
      weather: {
        label: "待接入",
        temperature: "--",
        risk: "待校验",
      },
      stops: [
        {
          time: index === 0 ? "10:00" : "09:30",
          title: index === 0 ? "抵达与入住" : "核心游玩点",
          type: index === 0 ? "transport" : "sight",
          description: index === 0 ? "建议先完成交通抵达和酒店入住" : "优先安排最重要的景点或区域",
          status: "已生成",
        },
        {
          time: "13:00",
          title: "午餐与短休",
          type: "food",
          description: "选择评价稳定、距离路线较近的餐饮点",
          status: "待确认",
        },
        {
          time: "15:00",
          title: index === durationDays - 1 ? "返程前收尾行程" : "下午游玩",
          type: "sight",
          description: "根据实际天气和营业状态替换为可执行点位",
          status: "建议确认",
        },
        {
          time: "20:00",
          title: "住宿休整",
          type: "hotel",
          description: "优先选择位于核心动线附近的住宿",
          status: "待预订",
        },
      ],
    })),
  });
}

function formatWeatherTemperature(min: number | null, max: number | null) {
  if (min === null && max === null) {
    return "--";
  }

  const minText = min === null ? "-" : `${Math.round(min)}°C`;
  const maxText = max === null ? "-" : `${Math.round(max)}°C`;
  return `${minText}-${maxText}`;
}

function formatWeatherRisk(condition: string, precipitationProbabilityMax: number | null) {
  if (["雨", "雪", "雷暴"].includes(condition)) {
    return precipitationProbabilityMax === null
      ? `${condition}风险，建议确认`
      : `${condition}风险，降水概率 ${precipitationProbabilityMax}%`;
  }

  if (precipitationProbabilityMax !== null && precipitationProbabilityMax >= 50) {
    return `降水概率 ${precipitationProbabilityMax}%，建议备选室内点`;
  }

  return "天气平稳，可正常规划";
}

function injectWeatherIntoPlan(plan: StructuredTravelPlan, summaryText: string, weatherDays: Array<{
  date: string;
  condition: string;
  temperatureMin: number | null;
  temperatureMax: number | null;
  precipitationProbabilityMax: number | null;
}>) {
  const liveStatus = [...plan.liveStatus];
  if (summaryText) {
    liveStatus.unshift(summaryText);
  }

  return {
    ...plan,
    liveStatus: Array.from(new Set(liveStatus)).slice(0, 4),
    days: plan.days.map((day, index) => {
      const weather = weatherDays[index];
      if (!weather) {
        return day;
      }

      return {
        ...day,
        date: day.date || weather.date,
        weather: {
          label: weather.condition,
          temperature: formatWeatherTemperature(weather.temperatureMin, weather.temperatureMax),
          risk: formatWeatherRisk(weather.condition, weather.precipitationProbabilityMax),
        },
      };
    }),
  };
}

function normalizeStructuredPlan(input: unknown, promptFallback = "旅游规划"): StructuredTravelPlan {
  const fallback = buildFallbackPlan(promptFallback);
  const candidate =
    input && typeof input === "object" && !Array.isArray(input)
      ? ({ ...fallback, ...(input as Record<string, unknown>) } as Record<string, unknown>)
      : fallback;

  const parsed = structuredPlanSchema.parse(candidate);

  return {
    ...parsed,
    title: coerceText(parsed.title, fallback.title),
    destination: coerceText(parsed.destination, fallback.destination),
    duration: coerceText(parsed.duration, fallback.duration),
    budget: coerceText(parsed.budget, fallback.budget),
    travelers: coerceText(parsed.travelers, fallback.travelers),
    style: coerceText(parsed.style, fallback.style),
    summary: coerceText(parsed.summary, fallback.summary),
    highlights: parsed.highlights.length > 0 ? parsed.highlights : fallback.highlights,
    liveStatus: parsed.liveStatus.length > 0 ? parsed.liveStatus : fallback.liveStatus,
    days: parsed.days.map((day, dayIndex) => ({
      ...day,
      id: day.id ?? `day-${dayIndex + 1}`,
      dayLabel: coerceText(day.dayLabel, `Day ${dayIndex + 1}`),
      theme: coerceText(day.theme, "当日行程"),
      area: coerceText(day.area, parsed.destination),
      route: coerceText(day.route, "待生成"),
      estimatedCost: coerceText(day.estimatedCost, "待估算"),
      liveStatus: Array.isArray(day.liveStatus)
        ? day.liveStatus
            .map((status) => coerceText(status, ""))
            .filter((status) => Boolean(status))
            .slice(0, 4)
        : [],
      weather: {
        label: coerceText(day.weather.label, "待确认"),
        temperature: coerceText(day.weather.temperature, "--"),
        risk: coerceText(day.weather.risk, "待校验"),
      },
      stops: day.stops.map((stop, stopIndex) => ({
        ...stop,
        id: stop.id ?? `day-${dayIndex + 1}-stop-${stopIndex + 1}`,
        time: coerceText(stop.time, "待定"),
        title: coerceText(stop.title, `行程点 ${stopIndex + 1}`),
        description: coerceText(stop.description, stop.title),
        status: coerceText(stop.status, "建议确认"),
      })),
    })),
  };
}

function mergeStatusLines(lines: Array<string | null | undefined>, limit = 5) {
  return Array.from(
    new Set(
      lines
        .map((line) => (typeof line === "string" ? line.trim() : ""))
        .filter((line) => Boolean(line)),
    ),
  ).slice(0, limit);
}

function sanitizeStopStatus(status: string) {
  const segments = status
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => Boolean(segment));

  const filtered = segments.filter(
    (segment) => !segment.startsWith("约 ¥") && segment !== "营业待确认",
  );

  return filtered[0] ?? status.trim() ?? "建议确认";
}

function isGeneratedDayStatusLine(line: string) {
  return (
    /^已匹配 \d+\/\d+ 个点位的营业信息$/.test(line) ||
    /^\d+ 个点位营业状态待确认$/.test(line) ||
    /^营业信息暂未匹配到，建议出行前确认$/.test(line)
  );
}

function isGeneratedPlanStatusLine(line: string) {
  return (
    /^已校验 \d+\/\d+ 个点位的营业信息$/.test(line) ||
    /^营业状态未获取到可靠实时结果，建议出行前再次确认$/.test(line) ||
    /^\d+\/\d+ 个点位完成地理编码$/.test(line)
  );
}

function buildStopOperationalStatus(
  currentStatus: string,
  businessSummary: BusinessStatusSummary,
) {
  const baseStatus = sanitizeStopStatus(currentStatus);

  if (businessSummary.status === "ok") {
    return businessSummary.shortStatus;
  }

  return baseStatus.includes("待") ? baseStatus : `${baseStatus} / 营业待确认`;
}

function extractDestinationHints(destination: string): string[] {
  const hints = new Set<string>();
  const push = (value: string) => {
    const trimmed = value.trim();
    if (trimmed.length >= 2 && trimmed.length <= 16) {
      hints.add(trimmed);
    }
  };

  push(destination);

  // Split on CJK / ascii punctuation and brackets to surface sub-cities.
  const parts = destination
    .replace(/[（(]/g, " ")
    .replace(/[)）]/g, " ")
    .split(/[、，,\s/|]+/);
  parts.forEach(push);

  return Array.from(hints);
}

/** 供高德公交/地铁换乘 `city` 参数；取目的地拆解后的首个短词，否则截断整串。 */
function transitCityHintFromDestination(destination: string): string | undefined {
  const hints = extractDestinationHints(destination);
  const hit = hints.find((h) => h.trim().length >= 2);
  if (hit) return hit.trim();
  const t = destination.trim();
  return t.length >= 2 ? t.slice(0, 24) : undefined;
}

const STOP_TITLE_LEAD_RE =
  /^(抵达|到达|出发前往|驱车前往|前往|赶往|返回|返程|入住|退房|游览|参观|打卡|探访|欣赏|品尝|享用|体验|漫步|骑行|乘坐|搭乘|乘车|自驾|早餐|午餐|晚餐|享用早餐|享用午餐|享用晚餐|用餐|晚间|夜游|夜赏|上午|下午|晚上|可选|备选|于|在)/u;
const STOP_TITLE_TAIL_RE =
  /(附近用晚餐|附近用午餐|附近的午餐|附近的晚餐|附近午餐|附近晚餐|用午餐|用晚餐|一日游|半日游|夜游|打卡|商业区|景区内|景区|附近|酒店休息|酒店寄存行李|寄存行李)$/u;

/**
 * Titles that are too generic to geocode meaningfully (would return random
 * results). When the simplifier reduces to one of these we skip geocoding.
 */
const GENERIC_STOP_TITLE_BLOCKLIST = new Set([
  "活动",
  "午餐",
  "晚餐",
  "早餐",
  "用餐",
  "酒店",
  "酒店休息",
  "商场",
  "景区",
  "市区",
  "自由活动",
  "购物",
  "休息",
]);

function stripStopFillers(value: string): string {
  let current = value.trim();
  for (let iteration = 0; iteration < 4; iteration += 1) {
    const before = current;
    current = current.replace(STOP_TITLE_LEAD_RE, "").trim();
    current = current.replace(STOP_TITLE_TAIL_RE, "").trim();
    if (current === before) {
      break;
    }
  }
  return current;
}

/**
 * Build an ordered list of POI-name candidates from a stop title. Examples:
 * - "抵达三亚凤凰国际机场"           -> ["三亚凤凰国际机场"]
 * - "入住经济型酒店（三亚湾附近）"     -> ["三亚湾", "经济型酒店"]
 * - "漫步三亚湾与椰梦长廊"           -> ["三亚湾与椰梦长廊", "三亚湾", "椰梦长廊"]
 * - "游览西岛渔村与海滩或天涯海角石刻"  -> ["西岛渔村与海滩或天涯海角石刻", "西岛渔村", ... "天涯海角石刻"]
 */
function deriveStopCandidates(
  title: string,
  stopKind: "sight" | "food" | "hotel" | "transport",
): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const push = (value: string) => {
    const cleaned = stripStopFillers(value);
    if (!cleaned || cleaned.length < 2) return;
    if (GENERIC_STOP_TITLE_BLOCKLIST.has(cleaned)) return;
    if (seen.has(cleaned)) return;
    seen.add(cleaned);
    candidates.push(cleaned);
  };

  const parenHints = [...title.matchAll(/[（(]([^）)]+)[）)]/g)].map((match) => match[1]);
  const stripped = stripStopFillers(title.replace(/[（(][^）)]*[）)]/g, ""));
  const tokensFromStripped = stripped
    ? stripped.split(/[与和及或、,，/\s]+/).filter((t) => t.trim().length >= 2)
    : [];

  /**
   * 景点括号里经常是「西门 / 北门」等精确口，优先尝试括号内容合理。
   * 餐饮、住宿括号里多是「某湾附近 / 第一市场周边」等区位，若排在店名之前，
   * 会先用 types=美食/酒店 去搜纯地名，高德会返回该片区任意一家店，坐标就偏了。
   */
  if (stopKind === "food" || stopKind === "hotel") {
    push(stripped);
    tokensFromStripped.forEach((token) => push(token));
    parenHints.forEach((hint) => push(hint));
    push(title);
    return candidates;
  }

  parenHints.forEach((hint) => push(hint));
  push(stripped);
  tokensFromStripped.forEach((token) => push(token));
  push(title);

  return candidates;
}

type PlanGeocodeContext = {
  destinationHints: string[];
  destinationCenter: GeoPoint | null;
};

async function resolvePlanStopGeocodeDetail(
  title: string,
  stopKind: "sight" | "food" | "hotel" | "transport",
  ctx: PlanGeocodeContext,
): Promise<GeocodePoiDetail | null> {
  type Attempt = {
    query: string;
    matchTerm: string;
    maxDistanceKm: number;
    withBias: boolean;
  };
  const attempts: Attempt[] = [];
  const seen = new Set<string>();
  const addAttempt = (attempt: Attempt) => {
    const trimmed = attempt.query.trim();
    if (!trimmed || trimmed.length < 2 || seen.has(trimmed)) return;
    seen.add(trimmed);
    attempts.push({ ...attempt, query: trimmed });
  };

  const candidates = deriveStopCandidates(title, stopKind);
  if (candidates.length === 0) {
    return null;
  }

  for (const candidate of candidates) {
    addAttempt({ query: candidate, matchTerm: candidate, maxDistanceKm: 120, withBias: true });
  }
  for (const hint of ctx.destinationHints) {
    for (const candidate of candidates) {
      addAttempt({
        query: `${candidate} ${hint}`,
        matchTerm: candidate,
        maxDistanceKm: 180,
        withBias: true,
      });
    }
  }
  for (const candidate of candidates) {
    addAttempt({ query: candidate, matchTerm: candidate, maxDistanceKm: 500, withBias: false });
  }

  const amapCity = ctx.destinationHints[0];

  for (const attempt of attempts) {
    const detail = await geocodePoiDetailed({
      title: attempt.query,
      matchTerm: attempt.matchTerm,
      destinationCenter: attempt.withBias ? ctx.destinationCenter : null,
      maxDistanceKm: attempt.maxDistanceKm,
      amapCity,
      stopKind,
    });
    if (detail) {
      return detail;
    }
  }

  return null;
}

async function injectRealStopLocations(plan: StructuredTravelPlan) {
  const destinationLocation = await geocodeDestination(plan.destination);
  const destinationHints = extractDestinationHints(plan.destination);
  const destinationCenter = destinationLocation
    ? {
        latitude: destinationLocation.latitude,
        longitude: destinationLocation.longitude,
      }
    : null;

  const geoCtx: PlanGeocodeContext = { destinationHints, destinationCenter };

  let totalStops = 0;
  let geocodedStops = 0;

  const enrichedDays = await Promise.all(
    plan.days.map(async (day) => {
      const stops = await Promise.all(
        day.stops.map(async (stop) => {
          totalStops += 1;
          if (stop.location) {
            geocodedStops += 1;
            return stop;
          }

          const resolved = await resolvePlanStopGeocodeDetail(stop.title, stop.type, geoCtx);
          if (!resolved) {
            return stop;
          }

          geocodedStops += 1;
          return {
            ...stop,
            location: resolved.wgs,
            ...(resolved.amapPoiId ? { amapPoiId: resolved.amapPoiId } : {}),
            ...(resolved.locationGcj ? { locationGcj: resolved.locationGcj } : {}),
          };
        }),
      );

      return { ...day, stops };
    }),
  );

  const preservedPlanStatus = plan.liveStatus.filter((line) => !isGeneratedPlanStatusLine(line));
  const statusLines: string[] = [];
  if (totalStops > 0) {
    statusLines.push(`${geocodedStops}/${totalStops} 个点位完成地理编码`);
  } else {
    statusLines.push("点位地理编码暂无数据");
  }

  return {
    ...plan,
    days: enrichedDays,
    liveStatus: mergeStatusLines([...statusLines, ...preservedPlanStatus]),
  };
}

async function injectInitialRoutesIntoPlan(
  plan: StructuredTravelPlan,
  defaultProfile: TrafficProfile = "driving",
): Promise<StructuredTravelPlan> {
  const enrichedDays = await Promise.all(
    plan.days.map(async (day) => {
      const profile = day.routeMeta?.profile ?? defaultProfile;
      const legProfiles = recommendedLegProfilesForDay(day, undefined);
      const recomputed = await recomputeDayRoute({
        day,
        profile,
        legProfiles,
        transitCityHint: transitCityHintFromDestination(plan.destination),
      });
      return recomputed.day;
    }),
  );

  const okDayCount = enrichedDays.filter((day) => day.routeMeta?.status === "ok").length;
  const preservedStatus = plan.liveStatus.filter(
    (line) => !line.endsWith("天完成路线计算") && !line.endsWith("天路线待 OSRM 完成"),
  );

  const routeStatusLine =
    okDayCount > 0
      ? `${okDayCount}/${enrichedDays.length} 天完成路线计算`
      : `${enrichedDays.length} 天路线待 OSRM 完成`;

  return {
    ...plan,
    days: enrichedDays,
    liveStatus: mergeStatusLines([routeStatusLine, ...preservedStatus]),
  };
}

async function injectBusinessIntoPlan(plan: StructuredTravelPlan) {
  const enrichedDays = await Promise.all(
    plan.days.map(async (day) => {
      const businessSummaries = await Promise.all(
        day.stops.map((stop) =>
          getBusinessStatusForStop({
            title: stop.title,
            stopType: stop.type,
            location: stop.location ?? null,
          }),
        ),
      );

      const okBusinessCount = businessSummaries.filter((summary) => summary.status === "ok").length;
      const degradedBusinessCount = businessSummaries.length - okBusinessCount;
      const preservedDayStatus = day.liveStatus.filter((line) => !isGeneratedDayStatusLine(line));

      return {
        ...day,
        liveStatus: mergeStatusLines([
          okBusinessCount > 0
            ? `已匹配 ${okBusinessCount}/${businessSummaries.length} 个点位的营业信息`
            : "营业信息暂未匹配到，建议出行前确认",
          degradedBusinessCount > 0 ? `${degradedBusinessCount} 个点位营业状态待确认` : null,
          ...preservedDayStatus,
        ]),
        stops: day.stops.map((stop, index) => ({
          ...stop,
          status: buildStopOperationalStatus(stop.status, businessSummaries[index]),
        })),
      };
    }),
  );

  const totalStops = enrichedDays.reduce((total, day) => total + day.stops.length, 0);
  const businessMatchedCount = enrichedDays.reduce(
    (total, day) =>
      total +
      day.stops.filter((stop) => stop.status.includes("营业时间") || stop.status.includes("24 小时")).length,
    0,
  );
  const preservedPlanStatus = plan.liveStatus.filter((line) => !isGeneratedPlanStatusLine(line));

  return {
    ...plan,
    days: enrichedDays,
    liveStatus: mergeStatusLines([
      businessMatchedCount > 0
        ? `已校验 ${businessMatchedCount}/${totalStops} 个点位的营业信息`
        : "营业状态未获取到可靠实时结果，建议出行前再次确认",
      ...preservedPlanStatus,
    ]),
  };
}

function buildPlanSummary(plan: StructuredTravelPlan) {
  return {
    days: plan.days.length,
    budget: plan.budget,
    style: plan.style,
    highlights: plan.highlights,
    generatedSummary: plan.summary,
  };
}

function getPlanDir(planId: string) {
  return path.join(PLANS_DIR, planId);
}

function getPlanVersionPath(planId: string, version = 1) {
  return path.join(getPlanDir(planId), `version-${version}.json`);
}

function getLatestPlanVersion(planId: string) {
  const planDir = getPlanDir(planId);
  if (!existsSync(planDir)) {
    return 1;
  }

  const versions = readdirSync(planDir)
    .map((filename) => filename.match(/^version-(\d+)\.json$/)?.[1])
    .filter((value): value is string => Boolean(value))
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value));

  return versions.length > 0 ? Math.max(...versions) : 1;
}

function persistPlanRecord(params: {
  sessionId: string;
  title: string;
  destination: string;
  structuredPlan: StructuredTravelPlan;
}) {
  const db = getDb();
  const id = createId("plan");
  const now = nowIso();
  const summary = buildPlanSummary(params.structuredPlan);

  db.prepare(
    `INSERT INTO trip_plans (id, session_id, title, destination, summary_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(id, params.sessionId, params.title, params.destination, JSON.stringify(summary), now, now);

  const planDir = getPlanDir(id);
  mkdirSync(planDir, { recursive: true });
  writeFileSync(
    getPlanVersionPath(id),
    JSON.stringify(
      {
        id,
        sessionId: params.sessionId,
        version: 1,
        title: params.title,
        destination: params.destination,
        summary,
        plan: params.structuredPlan,
        createdAt: now,
        updatedAt: now,
      },
      null,
      2,
    ),
    "utf8",
  );

  return {
    id,
    sessionId: params.sessionId,
    title: params.title,
    destination: params.destination,
    summary,
    plan: params.structuredPlan,
    createdAt: now,
    updatedAt: now,
  } satisfies StoredPlanRecord;
}

function loadStoredPlan(planId: string) {
  try {
    return JSON.parse(
      readFileSync(getPlanVersionPath(planId, getLatestPlanVersion(planId)), "utf8"),
    ) as StoredPlanFile;
  } catch {
    return null;
  }
}

function writeStoredPlanFile(file: StoredPlanFile) {
  mkdirSync(getPlanDir(file.id), { recursive: true });
  writeFileSync(getPlanVersionPath(file.id, file.version), JSON.stringify(file, null, 2), "utf8");
}

function persistPlanVersion(params: {
  planId: string;
  sessionId: string;
  title: string;
  destination: string;
  createdAt: string;
  structuredPlan: StructuredTravelPlan;
}) {
  const db = getDb();
  const now = nowIso();
  const summary = buildPlanSummary(params.structuredPlan);
  const nextVersion = getLatestPlanVersion(params.planId) + 1;

  db.prepare(
    `UPDATE trip_plans
     SET title = ?, destination = ?, summary_json = ?, updated_at = ?
     WHERE id = ?`
  ).run(params.title, params.destination, JSON.stringify(summary), now, params.planId);

  writeStoredPlanFile({
    id: params.planId,
    sessionId: params.sessionId,
    version: nextVersion,
    title: params.title,
    destination: params.destination,
    summary,
    plan: params.structuredPlan,
    createdAt: params.createdAt,
    updatedAt: now,
  });

  return {
    id: params.planId,
    sessionId: params.sessionId,
    title: params.title,
    destination: params.destination,
    summary,
    plan: params.structuredPlan,
    createdAt: params.createdAt,
    updatedAt: now,
  } satisfies StoredPlanRecord;
}

function isGeoPoint(value: unknown): value is GeoPoint {
  return Boolean(
    value &&
      typeof value === "object" &&
      "latitude" in value &&
      "longitude" in value &&
      typeof (value as GeoPoint).latitude === "number" &&
      typeof (value as GeoPoint).longitude === "number",
  );
}

function resolveStopLocation(
  stop: StructuredTravelPlan["days"][number]["stops"][number],
  coordinatesByStopId?: Record<string, GeoPoint>,
) {
  const mapped = stop.id ? coordinatesByStopId?.[stop.id] : undefined;
  if (mapped && isGeoPoint(mapped)) {
    return mapped;
  }

  return stop.location && isGeoPoint(stop.location) ? stop.location : null;
}

function buildDayWaypoints(
  day: StructuredTravelPlan["days"][number],
  coordinatesByStopId?: Record<string, GeoPoint>,
): TrafficRouteWaypoint[] {
  return day.stops
    .map((stop) => {
      const location = resolveStopLocation(stop, coordinatesByStopId);
      if (!location) {
        return null;
      }
      return {
        latitude: location.latitude,
        longitude: location.longitude,
        name: stop.title,
      };
    })
    .filter((value): value is TrafficRouteWaypoint => Boolean(value));
}

function recommendedLegProfilesForDay(
  day: StructuredTravelPlan["days"][number],
  coordinatesByStopId?: Record<string, GeoPoint>,
): TrafficProfile[] | undefined {
  const w = buildDayWaypoints(day, coordinatesByStopId);
  if (w.length < 2) {
    return undefined;
  }
  return recommendLegProfilesForWaypoints(w);
}

function haversineMetersPlan(a: GeoPoint, b: GeoPoint): number {
  const R = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.sin(dLon / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function stripDayRoutes(day: StructuredTravelPlan["days"][number]): StructuredTravelPlan["days"][number] {
  return { ...day, routeMeta: undefined };
}

function shouldSkipAutoRoutePlanning(plan: StructuredTravelPlan): boolean {
  return plan.locationPlanConfirmed !== true;
}

function withConfirmationResetIfNeeded(plan: StructuredTravelPlan): StructuredTravelPlan {
  if (plan.locationPlanConfirmed === true) {
    let next: StructuredTravelPlan = {
      ...plan,
      locationPlanConfirmed: false,
      liveStatus: mergeStatusLines([
        "地点方案已变更，请重新确认后再生成路线规划。",
        ...plan.liveStatus,
      ]),
    };
    if (next.days.length > 1) {
      next = collapseStructuredPlanToSingleDay(next);
    }
    return next;
  }
  return plan;
}

/** 以当日首个有坐标点为锚，对其余有坐标点做最近邻贪心排序；无坐标点保持原顺序接在后面。 */
function reorderStopsNearestNeighbor(
  stops: StructuredTravelPlan["days"][number]["stops"],
): StructuredTravelPlan["days"][number]["stops"] {
  type Stop = StructuredTravelPlan["days"][number]["stops"][number];
  const withLoc = stops.filter((s) => s.location && isGeoPoint(s.location));
  const withoutLoc = stops.filter((s) => !s.location || !isGeoPoint(s.location));
  if (withLoc.length <= 1) {
    return stops;
  }
  const remaining: Stop[] = [...withLoc];
  const ordered: Stop[] = [];
  let current = remaining.shift()!;
  ordered.push(current);
  while (remaining.length > 0) {
    let bestI = 0;
    let bestD = Infinity;
    for (let i = 0; i < remaining.length; i += 1) {
      const d = haversineMetersPlan(current.location!, remaining[i]!.location!);
      if (d < bestD) {
        bestD = d;
        bestI = i;
      }
    }
    current = remaining.splice(bestI, 1)[0]!;
    ordered.push(current);
  }
  return [...ordered, ...withoutLoc];
}

function minutesToClock(mins: number): string {
  const h = Math.floor(mins / 60) % 24;
  const m = Math.round(mins % 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/** 在 09:00–18:00 窗口内按 stop 数量均分时刻（粗排期）。 */
function assignRoughTimesForDay(day: StructuredTravelPlan["days"][number]): StructuredTravelPlan["days"][number] {
  const n = day.stops.length;
  if (n === 0) {
    return day;
  }
  const start = 9 * 60;
  const end = 18 * 60;
  const step = Math.max(45, Math.floor((end - start) / Math.max(1, n)));
  return {
    ...day,
    stops: day.stops.map((stop, i) => ({
      ...stop,
      time: minutesToClock(start + step * i),
    })),
  };
}

function parseTargetDayCountFromDuration(duration: string, fallback: number): number {
  const match = duration.match(/(\d+)\s*天/);
  if (match) {
    const n = Number(match[1]);
    if (Number.isFinite(n) && n >= 1) {
      return Math.min(14, Math.max(1, Math.round(n)));
    }
  }
  return Math.min(7, Math.max(1, Math.round(fallback)));
}

function chunkStopsIntoDaysEvenly<T>(items: T[], dayCount: number): T[][] {
  if (items.length === 0) {
    return [];
  }
  const n = Math.min(Math.max(1, dayCount), items.length);
  const chunks: T[][] = [];
  const base = Math.floor(items.length / n);
  const rem = items.length % n;
  let start = 0;
  for (let i = 0; i < n; i += 1) {
    const len = base + (i < rem ? 1 : 0);
    chunks.push(items.slice(start, start + len));
    start += len;
  }
  return chunks;
}

/**
 * 地点方案阶段：合并为单日「全部地点」池，清除路段元数据，便于用户不按天编辑。
 * 确认地点后再 {@link redistributeStopsIntoCalendarDays} 拆天。
 */
function collapseStructuredPlanToSingleDay(plan: StructuredTravelPlan): StructuredTravelPlan {
  if (plan.days.length <= 1) {
    const only = plan.days[0]!;
    const cleared = stripDayRoutes(only);
    return {
      ...plan,
      days: [
        {
          ...cleared,
          id: cleared.id && cleared.id.length > 0 ? cleared.id : createId("day"),
          dayLabel: "全部地点",
          theme: "地点方案（确认前不分天）",
          route: "确认后将按行程天数智能分天并编排游览顺序",
          area: plan.destination || cleared.area,
        },
      ],
    };
  }
  const allStops = plan.days.flatMap((d) => d.stops);
  const first = plan.days[0]!;
  return {
    ...plan,
    days: [
      {
        ...stripDayRoutes(first),
        id: createId("day"),
        dayLabel: "全部地点",
        theme: "地点方案（确认前不分天）",
        route: "确认后将按行程天数智能分天并编排游览顺序",
        area: plan.destination || first.area,
        stops: allStops,
        weather: first.weather,
        estimatedCost: first.estimatedCost,
        liveStatus: first.liveStatus,
      },
    ],
  };
}

/** 确认后：整体顺路排序，再按目标天数切成多天（粗分天，时间与路网在路线规划流水线中写入）。 */
function redistributeStopsIntoCalendarDays(params: {
  plan: StructuredTravelPlan;
  /** 目标天数（建议由 {@link parseTargetDayCountFromDuration} 结合行程时长得到） */
  targetDayCount: number;
  weatherTemplates: Array<StructuredTravelPlan["days"][number]["weather"]>;
}): StructuredTravelPlan["days"] {
  const { plan, targetDayCount, weatherTemplates } = params;
  const merged = plan.days.flatMap((d) => d.stops);
  if (merged.length === 0) {
    return plan.days;
  }
  const ordered = reorderStopsNearestNeighbor(merged);
  const n = Math.min(Math.max(1, targetDayCount), ordered.length);
  const chunks = chunkStopsIntoDaysEvenly(ordered, n);
  const tpl = plan.days[0]!;
  return chunks.map((chunk, i) => {
    const w = weatherTemplates[i] ?? weatherTemplates[weatherTemplates.length - 1] ?? tpl.weather;
    return {
      id: createId("day"),
      dayLabel: `Day ${i + 1}`,
      date: undefined,
      theme:
        i === 0 ? "出发与首日游览" : i === chunks.length - 1 ? "返程与收尾" : "核心游览日",
      area: plan.destination || tpl.area,
      route:
        chunk.length === 0
          ? "待定"
          : `${chunk
              .slice(0, 4)
              .map((s) => s.title)
              .join(" → ")}${chunk.length > 4 ? "…" : ""}`,
      estimatedCost: tpl.estimatedCost,
      liveStatus: tpl.liveStatus,
      weather: w,
      stops: chunk,
    };
  });
}

function createDegradedRoute(profile: TrafficProfile, reason: string, waypoints: Array<{
  latitude: number;
  longitude: number;
  name: string;
}>): TrafficRoute {
  return {
    provider: "osrm",
    status: "degraded",
    profile,
    distanceMeters: null,
    durationSeconds: null,
    geometry: null,
    legs: [],
    waypoints,
    generatedAt: nowIso(),
    unavailableReason: reason,
  };
}

function withRouteMeta(
  day: StructuredTravelPlan["days"][number],
  route: TrafficRoute,
  profile: TrafficProfile,
) {
  return {
    ...day,
    route: summarizeTrafficRoute(route),
    routeMeta: {
      profile,
      distanceMeters: route.distanceMeters,
      durationSeconds: route.durationSeconds,
      geometry: route.geometry,
      legs: route.legs,
      status: route.status,
      unavailableReason: route.unavailableReason,
    },
  };
}

async function generatePlanWithLlm(prompt: string, weatherPromptSnippet?: string) {
  const systemPrompt = [
    "你是资深旅游规划 Agent。",
    "根据用户需求输出一个可直接给前端消费的旅游方案 JSON。",
    "必须平衡时间、路线、预算和体验密度。",
    "不要编造实时交通、天气、营业中的确定值；不确定时用“待确认”、“待校验”表达。",
    "days 至少 1 天，每天必须包含可展示 stops。",
    "输出字段必须包含：title,destination,duration,budget,travelers,style,summary,highlights,liveStatus,days。",
    "stops[].type 只能是 sight,food,hotel,transport。",
  ].join("");

  const userPrompt = [
    "用户旅行需求如下：",
    prompt,
    weatherPromptSnippet ? `天气与实时约束参考：${weatherPromptSnippet}` : "",
    "",
    "请直接输出 JSON，字段要求：",
    JSON.stringify(
      {
        title: "string",
        destination: "string",
        duration: "string",
        budget: "string",
        travelers: "string",
        style: "string",
        summary: "string",
        highlights: ["string"],
        liveStatus: ["string"],
        days: [
          {
            dayLabel: "string",
            date: "string optional",
            theme: "string",
            area: "string",
            route: "string",
            estimatedCost: "string",
            weather: {
              label: "string",
              temperature: "string",
              risk: "string",
            },
            stops: [
              {
                time: "string",
                title: "string",
                type: "sight|food|hotel|transport",
                description: "string",
                status: "string",
              },
            ],
          },
        ],
      },
      null,
      2,
    ),
  ].join("\n");

  return generateStructuredObject({
    systemPrompt,
    userPrompt,
    schema: structuredPlanSchema,
  });
}

export function listPlans(sessionId?: string) {
  const db = getDb();
  const rows = sessionId
    ? ((db
        .prepare("SELECT * FROM trip_plans WHERE session_id = ? ORDER BY datetime(updated_at) DESC")
        .all(sessionId) as Record<string, unknown>[]))
    : ((db
        .prepare("SELECT * FROM trip_plans ORDER BY datetime(updated_at) DESC")
        .all() as Record<string, unknown>[]));

  return rows.map(mapPlan);
}

export function getPlanById(planId: string) {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM trip_plans WHERE id = ?")
    .get(planId) as Record<string, unknown> | undefined;

  if (!row) {
    return null;
  }

  const plan = mapPlan(row) as StoredPlanRecord;
  const stored = loadStoredPlan(planId);

  if (stored?.plan) {
    plan.plan = stored.plan;
  }

  return plan;
}

export async function recomputeDayRoute(params: {
  day: StructuredTravelPlan["days"][number];
  coordinatesByStopId?: Record<string, GeoPoint>;
  profile?: TrafficProfile;
  legProfiles?: Array<TrafficProfile | null | undefined>;
  /** 高德换乘规划必填城市提示，通常传方案 `destination` 的简写 */
  transitCityHint?: string;
}) {
  const profile = params.profile ?? "driving";
  const waypoints = params.day.stops
    .map((stop) => {
      const location = resolveStopLocation(stop, params.coordinatesByStopId);
      if (!location) {
        return null;
      }

      return {
        latitude: location.latitude,
        longitude: location.longitude,
        name: stop.title,
      };
    })
    .filter((value): value is { latitude: number; longitude: number; name: string } => Boolean(value));

  const routeContext: TrafficRouteContext | undefined = params.transitCityHint
    ? { transitCity: params.transitCityHint }
    : undefined;

  const route =
    waypoints.length >= 2
      ? await getTrafficRouteWithLegProfiles(waypoints, profile, params.legProfiles, routeContext)
      : createDegradedRoute(profile, "insufficient waypoint coordinates", waypoints);

  return {
    route,
    day: withRouteMeta(params.day, route, profile),
  };
}

export async function reorderPlanDay(params: {
  planId: string;
  dayId?: string;
  dayIndex?: number;
  stopIds: string[];
  coordinatesByStopId?: Record<string, GeoPoint>;
  profile?: TrafficProfile;
  legProfiles?: Array<TrafficProfile | null | undefined>;
}) {
  const storedPlan = getPlanById(params.planId);
  if (!storedPlan?.plan || typeof storedPlan.plan !== "object" || Array.isArray(storedPlan.plan)) {
    return null;
  }

  const structuredPlan = normalizeStructuredPlan(storedPlan.plan, storedPlan.title);
  const targetIndex =
    typeof params.dayIndex === "number"
      ? params.dayIndex
      : structuredPlan.days.findIndex((day) => day.id === params.dayId);

  if (targetIndex < 0 || targetIndex >= structuredPlan.days.length) {
    return null;
  }

  const originalDay = structuredPlan.days[targetIndex];
  const stopById = new Map(
    originalDay.stops
      .filter((stop) => Boolean(stop.id))
      .map((stop) => [stop.id as string, stop]),
  );

  const reorderedStops = params.stopIds
    .map((stopId) => stopById.get(stopId))
    .filter((stop): stop is (typeof originalDay.stops)[number] => Boolean(stop));

  if (reorderedStops.length === 0) {
    return null;
  }

  const remainingStops = originalDay.stops.filter((stop) => !stop.id || !params.stopIds.includes(stop.id));
  const dayForRoute = {
    ...originalDay,
    stops: [...reorderedStops, ...remainingStops],
  };
  const legProfiles =
    params.legProfiles && params.legProfiles.length > 0
      ? params.legProfiles
      : recommendedLegProfilesForDay(dayForRoute, params.coordinatesByStopId);

  let nextDay: StructuredTravelPlan["days"][number];
  if (shouldSkipAutoRoutePlanning(structuredPlan)) {
    nextDay = stripDayRoutes(dayForRoute);
  } else {
    const recomputed = await recomputeDayRoute({
      day: dayForRoute,
      coordinatesByStopId: params.coordinatesByStopId,
      profile: params.profile,
      legProfiles,
      transitCityHint: transitCityHintFromDestination(structuredPlan.destination),
    });
    nextDay = recomputed.day;
  }

  const shouldSkipRoutePlanning = shouldSkipAutoRoutePlanning(structuredPlan);
  const basePlan = structuredPlan;
  const updatedPlan: StructuredTravelPlan = {
    ...basePlan,
    liveStatus: Array.from(
      new Set([
        shouldSkipRoutePlanning
          ? "已调整当日点位顺序（路线待生成）"
          : "已按最新顺序与交通方式自动重算路线",
        ...basePlan.liveStatus,
      ]),
    ).slice(0, 8),
    days: structuredPlan.days.map((day, index) => (index === targetIndex ? nextDay : day)),
  };

  return persistPlanVersion({
    planId: storedPlan.id,
    sessionId: storedPlan.sessionId,
    title: updatedPlan.title,
    destination: updatedPlan.destination,
    createdAt: storedPlan.createdAt,
    structuredPlan: updatedPlan,
  });
}

export async function mutatePlanStops(params: {
  planId: string;
  dayId: string;
  action: "insert" | "remove" | "update" | "move" | "apply_poi";
  targetDayId?: string;
  targetStopId?: string;
  stopId?: string;
  stop?: {
    time: string;
    title: string;
    type: "sight" | "food" | "hotel" | "transport";
    description: string;
  };
  /** apply_poi：用搜索结果直接写入坐标（插入或覆盖已有 stop） */
  poi?: {
    name: string;
    latitude: number;
    longitude: number;
    amapPoiId?: string;
    locationGcj?: { latitude: number; longitude: number };
    type?: "sight" | "food" | "hotel" | "transport";
    description?: string;
  };
}) {
  const storedPlan = getPlanById(params.planId);
  if (!storedPlan?.plan || typeof storedPlan.plan !== "object" || Array.isArray(storedPlan.plan)) {
    return null;
  }

  const structuredPlan = normalizeStructuredPlan(storedPlan.plan, storedPlan.title);
  const sourceDayIndex = structuredPlan.days.findIndex((day) => day.id === params.dayId);
  if (sourceDayIndex < 0) {
    return null;
  }

  const sourceDay = structuredPlan.days[sourceDayIndex];
  let nextStops = [...sourceDay.stops];

  if (params.action === "remove") {
    nextStops = nextStops.filter((stop) => stop.id !== params.stopId);
    if (nextStops.length === 0) {
      return null;
    }
  }

  if (params.action === "insert") {
    if (!params.stop) {
      return null;
    }

    const insertTitle = params.stop.title.trim() || "自定义点位";
    const destinationCenter = await geocodeDestination(structuredPlan.destination);
    const insertHints = extractDestinationHints(structuredPlan.destination);
    const geocoded = await geocodePoiDetailed({
      title: `${insertTitle} ${structuredPlan.destination}`.trim(),
      destinationCenter: destinationCenter
        ? {
            latitude: destinationCenter.latitude,
            longitude: destinationCenter.longitude,
          }
        : null,
      amapCity: insertHints[0],
      stopKind: params.stop.type,
    });
    const insertedStop = {
      id: createId("stop"),
      time: params.stop.time || "待定",
      title: insertTitle,
      type: params.stop.type,
      description: params.stop.description.trim() || insertTitle || "自定义插入点位",
      status: "待确认",
      location: geocoded
        ? { latitude: geocoded.wgs.latitude, longitude: geocoded.wgs.longitude }
        : undefined,
      ...(geocoded?.amapPoiId ? { amapPoiId: geocoded.amapPoiId } : {}),
      ...(geocoded?.locationGcj ? { locationGcj: geocoded.locationGcj } : {}),
      priceLabel: undefined,
    };

    const targetIndexInStops = params.targetStopId
      ? nextStops.findIndex((stop) => stop.id === params.targetStopId)
      : -1;

    if (targetIndexInStops >= 0) {
      nextStops.splice(targetIndexInStops, 0, insertedStop);
    } else {
      nextStops.push(insertedStop);
    }
  }

  if (params.action === "update") {
    if (!params.stopId || !params.stop) {
      return null;
    }

    const stopIndex = nextStops.findIndex((stop) => stop.id === params.stopId);
    if (stopIndex < 0) {
      return null;
    }

    nextStops[stopIndex] = {
      ...nextStops[stopIndex],
      time: params.stop.time || nextStops[stopIndex].time,
      title: params.stop.title.trim() || nextStops[stopIndex].title,
      type: params.stop.type,
      description:
        params.stop.description.trim() ||
        params.stop.title.trim() ||
        nextStops[stopIndex].description,
      status: sanitizeStopStatus(nextStops[stopIndex].status),
    };
  }

  if (params.action === "apply_poi") {
    if (!params.poi) {
      return null;
    }
    const p = params.poi;
    const title = typeof p.name === "string" ? p.name.trim() : "";
    if (!title || !Number.isFinite(p.latitude) || !Number.isFinite(p.longitude)) {
      return null;
    }
    const kind = p.type ?? "sight";
    const desc = (typeof p.description === "string" && p.description.trim()) || title;
    if (params.stopId) {
      const idx = nextStops.findIndex((s) => s.id === params.stopId);
      if (idx < 0) {
        return null;
      }
      nextStops[idx] = {
        ...nextStops[idx],
        title,
        type: kind,
        description: desc,
        location: { latitude: p.latitude, longitude: p.longitude },
        ...(p.amapPoiId ? { amapPoiId: p.amapPoiId } : {}),
        ...(p.locationGcj ? { locationGcj: p.locationGcj } : {}),
        status: "待确认",
      };
    } else {
      const insertedStop = {
        id: createId("stop"),
        time: "待定",
        title,
        type: kind,
        description: desc,
        status: "待确认" as const,
        location: { latitude: p.latitude, longitude: p.longitude },
        ...(p.amapPoiId ? { amapPoiId: p.amapPoiId } : {}),
        ...(p.locationGcj ? { locationGcj: p.locationGcj } : {}),
        priceLabel: undefined,
      };
      const targetIndexInStops = params.targetStopId
        ? nextStops.findIndex((stop) => stop.id === params.targetStopId)
        : -1;
      if (targetIndexInStops >= 0) {
        nextStops.splice(targetIndexInStops, 0, insertedStop);
      } else {
        nextStops.push(insertedStop);
      }
    }
  }

  if (params.action === "move") {
    if (!params.stopId || !params.targetDayId || params.targetDayId === params.dayId) {
      return null;
    }

    const targetDayIndex = structuredPlan.days.findIndex((day) => day.id === params.targetDayId);
    if (targetDayIndex < 0) {
      return null;
    }

    const movingStop = nextStops.find((stop) => stop.id === params.stopId);
    if (!movingStop) {
      return null;
    }

    const sourceStops = nextStops.filter((stop) => stop.id !== params.stopId);
    if (sourceStops.length === 0) {
      return null;
    }

    const targetDay = structuredPlan.days[targetDayIndex];
    const targetStops = [...targetDay.stops];
    const targetIndexInStops = params.targetStopId
      ? targetStops.findIndex((stop) => stop.id === params.targetStopId)
      : -1;

    if (targetIndexInStops >= 0) {
      targetStops.splice(targetIndexInStops, 0, movingStop);
    } else {
      targetStops.push(movingStop);
    }

    const sourceDayPatched = stripDayRoutes({ ...sourceDay, stops: sourceStops });
    const targetDayPatched = stripDayRoutes({ ...targetDay, stops: targetStops });

    let updatedPlan: StructuredTravelPlan;

    if (shouldSkipAutoRoutePlanning(structuredPlan)) {
      const base = withConfirmationResetIfNeeded(structuredPlan);
      updatedPlan = {
        ...base,
        liveStatus: mergeStatusLines([
          `已将点位移动到 ${targetDay.dayLabel}`,
          ...base.liveStatus,
        ]),
        days: structuredPlan.days.map((day, index) => {
          if (index === sourceDayIndex) {
            return sourceDayPatched;
          }
          if (index === targetDayIndex) {
            return targetDayPatched;
          }
          return day;
        }),
      };
    } else {
      const [recomputedSourceDay, recomputedTargetDay] = await Promise.all([
        recomputeDayRoute({
          day: sourceDayPatched,
          profile: sourceDay.routeMeta?.profile ?? "driving",
          legProfiles: recommendedLegProfilesForDay(sourceDayPatched, undefined),
          transitCityHint: transitCityHintFromDestination(structuredPlan.destination),
        }),
        recomputeDayRoute({
          day: targetDayPatched,
          profile: targetDay.routeMeta?.profile ?? "driving",
          legProfiles: recommendedLegProfilesForDay(targetDayPatched, undefined),
          transitCityHint: transitCityHintFromDestination(structuredPlan.destination),
        }),
      ]);
      const base = withConfirmationResetIfNeeded(structuredPlan);
      updatedPlan = {
        ...base,
        liveStatus: mergeStatusLines([
          `已将点位移动到 ${recomputedTargetDay.day.dayLabel}`,
          ...base.liveStatus,
        ]),
        days: structuredPlan.days.map((day, index) => {
          if (index === sourceDayIndex) {
            return recomputedSourceDay.day;
          }
          if (index === targetDayIndex) {
            return recomputedTargetDay.day;
          }
          return day;
        }),
      };
    }

    const enrichedMovedPlan = await injectBusinessIntoPlan(updatedPlan);

    return persistPlanVersion({
      planId: storedPlan.id,
      sessionId: storedPlan.sessionId,
      title: enrichedMovedPlan.title,
      destination: enrichedMovedPlan.destination,
      createdAt: storedPlan.createdAt,
      structuredPlan: enrichedMovedPlan,
    });
  }

  const dayPatched = { ...sourceDay, stops: nextStops };
  let nextDay: StructuredTravelPlan["days"][number];

  if (shouldSkipAutoRoutePlanning(structuredPlan)) {
    nextDay = stripDayRoutes(dayPatched);
  } else {
    const recomputed = await recomputeDayRoute({
      day: dayPatched,
      profile: sourceDay.routeMeta?.profile ?? "driving",
      legProfiles: recommendedLegProfilesForDay(dayPatched, undefined),
      transitCityHint: transitCityHintFromDestination(structuredPlan.destination),
    });
    nextDay = recomputed.day;
  }

  const statusLine =
    params.action === "insert"
      ? "已插入点位"
      : params.action === "remove"
        ? "已删除点位"
        : params.action === "apply_poi"
          ? "已从搜索更新地点"
          : "已更新点位";

  const baseAfterMutate = withConfirmationResetIfNeeded(structuredPlan);
  const updatedPlan: StructuredTravelPlan = {
    ...baseAfterMutate,
    liveStatus: mergeStatusLines([statusLine, ...baseAfterMutate.liveStatus]),
    days: structuredPlan.days.map((day, index) => (index === sourceDayIndex ? nextDay : day)),
  };

  const enrichedPlan = await injectBusinessIntoPlan(updatedPlan);

  return persistPlanVersion({
    planId: storedPlan.id,
    sessionId: storedPlan.sessionId,
    title: enrichedPlan.title,
    destination: enrichedPlan.destination,
    createdAt: storedPlan.createdAt,
    structuredPlan: enrichedPlan,
  });
}

/** 仅 LLM 结构 + 天气注入，不含地理编码 / 营业 / 路线。 */
async function buildStructuredPlanWithWeather(prompt: string): Promise<StructuredTravelPlan | null> {
  const destination = extractDestination(prompt);
  const weatherContext = await buildWeatherPlanningSnippet(destination, {
    forecastDays: extractDurationDays(prompt),
  });

  const generated = await generatePlanWithLlm(prompt, weatherContext.promptSnippet);
  if (!generated) {
    return null;
  }

  let structuredPlan = normalizeStructuredPlan(generated, prompt);

  structuredPlan = injectWeatherIntoPlan(
    structuredPlan,
    weatherContext.summary.summaryText,
    weatherContext.summary.days,
  );

  return structuredPlan;
}

/** 会话内按 `updated_at` 最新的一条方案 id，供工具省略 plan_id 时使用。 */
export function getLatestPlanIdForSession(sessionId: string): string | null {
  const rows = listPlans(sessionId);
  return rows[0]?.id ?? null;
}

/**
 * 草稿：结构化行程 + 天气，落盘；各 stop 尚无可靠坐标。
 * 后续可链式调用 enrich_trip_plan_stops → enrich_trip_plan_business → compute_trip_plan_routes。
 */
export async function draftTripPlanFromPrompt(params: { sessionId: string; prompt: string }) {
  let structuredPlan = await buildStructuredPlanWithWeather(params.prompt);
  if (!structuredPlan) {
    throw new Error("LLM_NOT_CONFIGURED");
  }

  structuredPlan = collapseStructuredPlanToSingleDay(structuredPlan);

  const withHint = {
    ...structuredPlan,
    locationPlanConfirmed: false,
    liveStatus: mergeStatusLines([
      "草稿已保存（尚无地理坐标），地点已合并为「全部地点」不分天；确认方案后将按天数智能分天。下一步：enrich_trip_plan_stops → enrich_trip_plan_business；也可一键 create_trip_plan。",
      ...structuredPlan.liveStatus,
    ]),
  };

  return persistPlanRecord({
    sessionId: params.sessionId,
    title: withHint.title,
    destination: withHint.destination,
    structuredPlan: withHint,
  });
}

/** 为已有方案写入 stop 坐标（高德/Photon 地理编码）。 */
export async function enrichTripPlanStopLocations(planId: string) {
  const stored = getPlanById(planId);
  if (!stored?.plan || typeof stored.plan !== "object" || Array.isArray(stored.plan)) {
    return null;
  }

  let structuredPlan = normalizeStructuredPlan(stored.plan, stored.title);
  structuredPlan = await injectRealStopLocations(structuredPlan);

  if (shouldSkipAutoRoutePlanning(structuredPlan) && structuredPlan.days.length > 1) {
    structuredPlan = collapseStructuredPlanToSingleDay(structuredPlan);
  }

  return persistPlanVersion({
    planId: stored.id,
    sessionId: stored.sessionId,
    title: structuredPlan.title,
    destination: structuredPlan.destination,
    createdAt: stored.createdAt,
    structuredPlan,
  });
}

/** 为已有方案拉取营业状态摘要并写回各 stop.status。 */
export async function enrichTripPlanBusinessHours(planId: string) {
  const stored = getPlanById(planId);
  if (!stored?.plan || typeof stored.plan !== "object" || Array.isArray(stored.plan)) {
    return null;
  }

  let structuredPlan = normalizeStructuredPlan(stored.plan, stored.title);
  structuredPlan = await injectBusinessIntoPlan(structuredPlan);

  if (shouldSkipAutoRoutePlanning(structuredPlan) && structuredPlan.days.length > 1) {
    structuredPlan = collapseStructuredPlanToSingleDay(structuredPlan);
  }

  return persistPlanVersion({
    planId: stored.id,
    sessionId: stored.sessionId,
    title: structuredPlan.title,
    destination: structuredPlan.destination,
    createdAt: stored.createdAt,
    structuredPlan,
  });
}

/** 一键：与分步链路等价（地理编码 + 营业 + 地图前提示），不落路线几何（路线仍由工作台「生成路线」）。 */
export async function createGeneratedPlan(params: {
  sessionId: string;
  prompt: string;
}) {
  let structuredPlan = await buildStructuredPlanWithWeather(params.prompt);
  if (!structuredPlan) {
    throw new Error("LLM_NOT_CONFIGURED");
  }

  structuredPlan = await injectRealStopLocations(structuredPlan);
  structuredPlan = await injectBusinessIntoPlan(structuredPlan);
  structuredPlan = collapseStructuredPlanToSingleDay(structuredPlan);
  structuredPlan = {
    ...structuredPlan,
    locationPlanConfirmed: false,
    liveStatus: mergeStatusLines([
      "地点方案已就绪（全部地点合并为一天，不含路线）。请在地图核对或搜索调整点位，点击「确认地点方案」后将按行程天数智能分天并顺路排序，再点「生成路线规划」划分时间并生成路网。",
      ...structuredPlan.liveStatus,
    ]),
  };

  return persistPlanRecord({
    sessionId: params.sessionId,
    title: structuredPlan.title,
    destination: structuredPlan.destination,
    structuredPlan,
  });
}

/** 用户确认当前地点列表无误：智能分天 + 顺路排序，并解锁「生成路线规划」。 */
export async function confirmLocationPlan(planId: string) {
  const stored = getPlanById(planId);
  if (!stored?.plan || typeof stored.plan !== "object" || Array.isArray(stored.plan)) {
    return null;
  }

  let structuredPlan = normalizeStructuredPlan(stored.plan, stored.title);
  const weatherTemplates = structuredPlan.days.map((d) => d.weather);
  structuredPlan = collapseStructuredPlanToSingleDay(structuredPlan);
  const fallbackDays = Math.max(1, Math.min(weatherTemplates.length, 7));
  const targetDayCount = parseTargetDayCountFromDuration(
    String(structuredPlan.duration),
    fallbackDays,
  );
  const newDays = redistributeStopsIntoCalendarDays({
    plan: structuredPlan,
    targetDayCount,
    weatherTemplates,
  });
  structuredPlan = {
    ...structuredPlan,
    days: newDays,
    locationPlanConfirmed: true,
    liveStatus: mergeStatusLines([
      `地点方案已确认：已智能分为 ${newDays.length} 天并完成顺路排序。请点击「生成路线规划」划分到点时间并生成路网。`,
      ...structuredPlan.liveStatus,
    ]),
  };

  return persistPlanVersion({
    planId: stored.id,
    sessionId: stored.sessionId,
    title: structuredPlan.title,
    destination: structuredPlan.destination,
    createdAt: stored.createdAt,
    structuredPlan,
  });
}

/** 用户主动返回地点方案：折回「全部地点」单日池，并清除路线规划结果。 */
export async function reopenLocationPlan(planId: string) {
  const stored = getPlanById(planId);
  if (!stored?.plan || typeof stored.plan !== "object" || Array.isArray(stored.plan)) {
    return null;
  }

  const structuredPlan = normalizeStructuredPlan(stored.plan, stored.title);
  const reopenedPlan = withConfirmationResetIfNeeded(structuredPlan);

  return persistPlanVersion({
    planId: stored.id,
    sessionId: stored.sessionId,
    title: reopenedPlan.title,
    destination: reopenedPlan.destination,
    createdAt: stored.createdAt,
    structuredPlan: reopenedPlan,
  });
}

/**
 * 在 locationPlanConfirmed 为 true 时：按距离重排各天有坐标点顺序、粗分时间、再写入路网。
 */
export async function runRoutePlanningPipeline(planId: string) {
  const stored = getPlanById(planId);
  if (!stored?.plan || typeof stored.plan !== "object" || Array.isArray(stored.plan)) {
    return null;
  }

  let structuredPlan = normalizeStructuredPlan(stored.plan, stored.title);
  if (structuredPlan.locationPlanConfirmed !== true) {
    return null;
  }

  const newDays = structuredPlan.days.map((day) => {
    const reorderedStops = reorderStopsNearestNeighbor(day.stops);
    const cleared = stripDayRoutes({ ...day, stops: reorderedStops });
    return assignRoughTimesForDay(cleared);
  });

  structuredPlan = {
    ...structuredPlan,
    days: newDays,
    liveStatus: mergeStatusLines([
      "已按距离重排顺序并划分到点时间，正在生成路网…",
      ...structuredPlan.liveStatus,
    ]),
  };

  await persistPlanVersion({
    planId: stored.id,
    sessionId: stored.sessionId,
    title: structuredPlan.title,
    destination: structuredPlan.destination,
    createdAt: stored.createdAt,
    structuredPlan,
  });

  return computePersistedPlanRoutes(planId);
}

/** 在地点已就绪后，为方案内各天生成路线（每段按直线距离推荐出行方式）。 */
export async function computePersistedPlanRoutes(planId: string) {
  const storedPlan = getPlanById(planId);
  if (!storedPlan?.plan || typeof storedPlan.plan !== "object" || Array.isArray(storedPlan.plan)) {
    return null;
  }

  const structuredPlan = normalizeStructuredPlan(storedPlan.plan, storedPlan.title);
  let next = await injectInitialRoutesIntoPlan(structuredPlan);
  next = {
    ...next,
    liveStatus: mergeStatusLines([
      "已根据当前坐标生成路线（各段为距离推荐出行方式，可在地图详情中微调）。",
      ...next.liveStatus,
    ]),
  };

  return persistPlanVersion({
    planId: storedPlan.id,
    sessionId: storedPlan.sessionId,
    title: next.title,
    destination: next.destination,
    createdAt: storedPlan.createdAt,
    structuredPlan: next,
  });
}

/** 按当前标题/类型重新地理编码单个 stop，并清除该天路线以便重新「生成路线」。 */
export async function refreshStopGeocode(params: {
  planId: string;
  dayId: string;
  stopId: string;
}) {
  const storedPlan = getPlanById(params.planId);
  if (!storedPlan?.plan || typeof storedPlan.plan !== "object" || Array.isArray(storedPlan.plan)) {
    return null;
  }

  const structuredPlan = normalizeStructuredPlan(storedPlan.plan, storedPlan.title);
  const dayIndex = structuredPlan.days.findIndex((d) => d.id === params.dayId);
  if (dayIndex < 0) {
    return null;
  }

  const day = structuredPlan.days[dayIndex];
  const stop = day.stops.find((s) => s.id === params.stopId);
  if (!stop) {
    return null;
  }

  const destinationLocation = await geocodeDestination(structuredPlan.destination);
  const destinationHints = extractDestinationHints(structuredPlan.destination);
  const destinationCenter = destinationLocation
    ? {
        latitude: destinationLocation.latitude,
        longitude: destinationLocation.longitude,
      }
    : null;
  const geoCtx: PlanGeocodeContext = { destinationHints, destinationCenter };

  const detail = await resolvePlanStopGeocodeDetail(stop.title, stop.type, geoCtx);
  if (!detail) {
    return null;
  }

  const nextStops = day.stops.map((s) =>
    s.id === params.stopId
      ? {
          ...s,
          location: { latitude: detail.wgs.latitude, longitude: detail.wgs.longitude },
          ...(detail.amapPoiId ? { amapPoiId: detail.amapPoiId } : {}),
          ...(detail.locationGcj ? { locationGcj: detail.locationGcj } : {}),
        }
      : s,
  );

  const clearedDay = {
    ...day,
    stops: nextStops,
    routeMeta: undefined,
  };

  let updatedPlan: StructuredTravelPlan = {
    ...structuredPlan,
    liveStatus: mergeStatusLines([
      "已刷新该点坐标；待确认地点方案后可点击「生成路线规划」更新路网。",
      ...structuredPlan.liveStatus,
    ]),
    days: structuredPlan.days.map((d, i) => (i === dayIndex ? clearedDay : d)),
  };
  updatedPlan = withConfirmationResetIfNeeded(updatedPlan);

  const enriched = await injectBusinessIntoPlan(updatedPlan);

  return persistPlanVersion({
    planId: params.planId,
    sessionId: storedPlan.sessionId,
    title: enriched.title,
    destination: enriched.destination,
    createdAt: storedPlan.createdAt,
    structuredPlan: enriched,
  });
}

/** 按当前标题/类型重新地理编码全计划所有 stop，并清除旧路线以便重新确认/生成路线。 */
export async function refreshAllStopGeocodes(planId: string) {
  const storedPlan = getPlanById(planId);
  if (!storedPlan?.plan || typeof storedPlan.plan !== "object" || Array.isArray(storedPlan.plan)) {
    return null;
  }

  const structuredPlan = normalizeStructuredPlan(storedPlan.plan, storedPlan.title);
  const destinationLocation = await geocodeDestination(structuredPlan.destination);
  const destinationHints = extractDestinationHints(structuredPlan.destination);
  const destinationCenter = destinationLocation
    ? {
        latitude: destinationLocation.latitude,
        longitude: destinationLocation.longitude,
      }
    : null;
  const geoCtx: PlanGeocodeContext = { destinationHints, destinationCenter };

  let refreshedCount = 0;
  let changedCount = 0;

  const nextDays = await Promise.all(
    structuredPlan.days.map(async (day) => {
      const nextStops = await Promise.all(
        day.stops.map(async (stop) => {
          const detail = await resolvePlanStopGeocodeDetail(stop.title, stop.type, geoCtx);
          if (!detail) {
            return stop;
          }

          refreshedCount += 1;
          const nextLocation = { latitude: detail.wgs.latitude, longitude: detail.wgs.longitude };
          const locationChanged =
            !stop.location ||
            Math.abs(stop.location.latitude - nextLocation.latitude) > 0.00001 ||
            Math.abs(stop.location.longitude - nextLocation.longitude) > 0.00001;
          const gcjChanged =
            !stop.locationGcj ||
            !detail.locationGcj ||
            Math.abs(stop.locationGcj.latitude - detail.locationGcj.latitude) > 0.00001 ||
            Math.abs(stop.locationGcj.longitude - detail.locationGcj.longitude) > 0.00001;
          if (locationChanged || gcjChanged) {
            changedCount += 1;
          }

          return {
            ...stop,
            location: nextLocation,
            ...(detail.amapPoiId ? { amapPoiId: detail.amapPoiId } : {}),
            ...(detail.locationGcj ? { locationGcj: detail.locationGcj } : {}),
          };
        }),
      );

      return {
        ...day,
        stops: nextStops,
        routeMeta: undefined,
      };
    }),
  );

  let updatedPlan: StructuredTravelPlan = {
    ...structuredPlan,
    liveStatus: mergeStatusLines([
      changedCount > 0
        ? `已全局刷新坐标：${refreshedCount} 个点位重查，${changedCount} 个点位坐标发生变化。`
        : `已全局刷新坐标：${refreshedCount} 个点位重查，坐标未变化。`,
      "坐标刷新后建议重新确认地点方案并重新生成路线。",
      ...structuredPlan.liveStatus,
    ]),
    days: nextDays,
  };
  updatedPlan = withConfirmationResetIfNeeded(updatedPlan);

  const enriched = await injectBusinessIntoPlan(updatedPlan);

  return persistPlanVersion({
    planId,
    sessionId: storedPlan.sessionId,
    title: enriched.title,
    destination: enriched.destination,
    createdAt: storedPlan.createdAt,
    structuredPlan: enriched,
  });
}

export function createPlan(params: {
  sessionId: string;
  title: string;
  summary: string;
  plan: Record<string, unknown>;
}) {
  const normalized = normalizeStructuredPlan(
    {
      title: params.title,
      summary: params.summary,
      ...(params.plan ?? {}),
    },
    params.summary || params.title,
  );

  return persistPlanRecord({
    sessionId: params.sessionId,
    title: normalized.title,
    destination: normalized.destination,
    structuredPlan: normalized,
  });
}

export function reorderPlanDayStops(params: {
  planId: string;
  dayId: string;
  stopIds: string[];
  routeSummary?: string;
  liveStatus?: string[];
}) {
  const stored = loadStoredPlan(params.planId);
  if (!stored?.plan) {
    return null;
  }

  const nextPlan = structuredPlanSchema.parse({
    ...stored.plan,
    liveStatus:
      params.liveStatus && params.liveStatus.length > 0
        ? params.liveStatus
        : stored.plan.liveStatus,
    days: stored.plan.days.map((day) => {
      if (day.id !== params.dayId) {
        return day;
      }

      const stopById = new Map(day.stops.map((stop) => [stop.id, stop]));
      const reordered = params.stopIds
        .map((stopId) => stopById.get(stopId))
        .filter((stop): stop is NonNullable<typeof stop> => Boolean(stop));
      const untouched = day.stops.filter((stop) => !params.stopIds.includes(stop.id ?? ""));
      const mergedStops = [...reordered, ...untouched];

      return {
        ...day,
        route:
          params.routeSummary ||
          mergedStops.map((stop) => stop.title).join(" -> ") ||
          day.route,
        stops: mergedStops,
      };
    }),
  });

  const now = nowIso();
  const summary = buildPlanSummary(nextPlan);
  const nextVersion = stored.version + 1;
  const nextFile: StoredPlanFile = {
    ...stored,
    version: nextVersion,
    summary,
    plan: nextPlan,
    updatedAt: now,
  };

  writeStoredPlanFile(nextFile);

  const db = getDb();
  db.prepare(
    `UPDATE trip_plans SET summary_json = ?, updated_at = ? WHERE id = ?`,
  ).run(JSON.stringify(summary), now, params.planId);

  return {
    id: nextFile.id,
    sessionId: nextFile.sessionId,
    title: nextFile.title,
    destination: nextFile.destination,
    summary,
    plan: nextFile.plan,
    createdAt: nextFile.createdAt,
    updatedAt: nextFile.updatedAt,
  } satisfies StoredPlanRecord;
}
