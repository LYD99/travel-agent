export type MessageRole = "system" | "user" | "assistant" | "tool";
export type MessageKind = "text" | "tool_call" | "tool_result";

export interface JsonObject {
  [key: string]: JsonValue;
}

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonObject
  | JsonValue[];

export interface MessageSegment {
  id: string;
  sessionId: string;
  seq: number;
  role: MessageRole;
  kind: MessageKind;
  content: string | null;
  toolName: string | null;
  toolCallId: string | null;
  payload: JsonValue | null;
  createdAt: string;
}

export interface ChatSession {
  id: string;
  title: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface TravelPlan {
  id: string;
  sessionId: string;
  version: number;
  status: string;
  title: string;
  summary: string | null;
  plan: JsonValue;
  createdAt: string;
  updatedAt: string;
}

export interface SessionSnapshot {
  session: ChatSession;
  messages: MessageSegment[];
  latestPlan: TravelPlan | null;
}

export interface WeatherLocation {
  id: number | null;
  name: string;
  latitude: number;
  longitude: number;
  country: string | null;
  countryCode: string | null;
  admin1: string | null;
  timezone: string | null;
}

export interface WeatherDaySummary {
  date: string;
  weatherCode: number | null;
  condition: string;
  temperatureMin: number | null;
  temperatureMax: number | null;
  precipitationProbabilityMax: number | null;
  windSpeedMax: number | null;
}

export interface WeatherSummary {
  provider: "open-meteo" | "amap";
  status: "ok" | "degraded";
  destinationQuery: string;
  location: WeatherLocation | null;
  summaryText: string;
  generatedAt: string;
  current: {
    temperature: number | null;
    weatherCode: number | null;
    condition: string | null;
    isDay: boolean | null;
  } | null;
  days: WeatherDaySummary[];
  unavailableReason: string | null;
}

export interface GeoPoint {
  latitude: number;
  longitude: number;
}

export type TrafficProfile =
  | "driving"
  | "walking"
  | "cycling"
  | "bus"
  | "rail"
  | "metro"
  | "flight";

/**
 * 可以被 OSRM 精确规划路径的出行方式。其他（rail/metro/flight）在服务端走
 * 直线 + 均速估算，返回 geometry 为起止两点的直线 polyline。
 */
export const OSRM_TRAFFIC_PROFILES = ["driving", "walking", "cycling"] as const;
export type OsrmTrafficProfile = (typeof OSRM_TRAFFIC_PROFILES)[number];

export function isOsrmTrafficProfile(
  profile: TrafficProfile,
): profile is OsrmTrafficProfile {
  return (OSRM_TRAFFIC_PROFILES as readonly string[]).includes(profile);
}

export interface TrafficRouteWaypoint extends GeoPoint {
  name?: string | null;
}

export interface TrafficRouteLeg {
  distanceMeters: number;
  durationSeconds: number;
  fromIndex: number;
  toIndex: number;
  profile?: TrafficProfile;
  geometry?: string | null;
}

export interface TrafficRoute {
  /** `osrm`：OSRM；`amap`：高德路径/换乘；`synthetic`：大圆+均速估算（公交/高铁等兜底） */
  provider: "osrm" | "amap" | "synthetic";
  status: "ok" | "degraded";
  profile: TrafficProfile;
  distanceMeters: number | null;
  durationSeconds: number | null;
  geometry: string | null;
  legs: TrafficRouteLeg[];
  waypoints: TrafficRouteWaypoint[];
  generatedAt: string;
  unavailableReason: string | null;
}

export interface BusinessStatusSummary {
  provider: "overpass";
  status: "ok" | "degraded";
  stopTitle: string;
  matchedName: string | null;
  category: string | null;
  openingHours: string | null;
  fee: string | null;
  summaryText: string;
  shortStatus: string;
  generatedAt: string;
  unavailableReason: string | null;
}

