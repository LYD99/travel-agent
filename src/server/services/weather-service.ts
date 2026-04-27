import { nowIso } from "@/server/utils";
import type { WeatherDaySummary, WeatherLocation, WeatherSummary } from "@/server/types";
import {
  amapGeocode,
  amapWeather,
  isAmapConfigured,
  type AmapWeather,
  type AmapWeatherForecastEntry,
} from "@/server/services/amap-service";

const GEOCODING_API_URL = "https://geocoding-api.open-meteo.com/v1/search";
const FORECAST_API_URL = "https://api.open-meteo.com/v1/forecast";
const PHOTON_API_URL = "https://photon.komoot.io/api/";
const DEFAULT_FORECAST_DAYS = 3;
const REQUEST_TIMEOUT_MS = 6000;

type OpenMeteoGeocodingResponse = {
  results?: Array<{
    id?: number;
    name?: string;
    latitude?: number;
    longitude?: number;
    country?: string;
    country_code?: string;
    admin1?: string;
    timezone?: string;
    population?: number;
  }>;
};

type OpenMeteoForecastResponse = {
  current?: {
    temperature_2m?: number;
    weather_code?: number;
    is_day?: number;
  };
  daily?: {
    time?: string[];
    weather_code?: number[];
    temperature_2m_min?: number[];
    temperature_2m_max?: number[];
    precipitation_probability_max?: number[];
    wind_speed_10m_max?: number[];
  };
};

type PhotonResponse = {
  features?: Array<{
    properties?: {
      osm_id?: number;
      type?: string;
      name?: string;
      city?: string;
      county?: string;
      state?: string;
      country?: string;
      countrycode?: string;
    };
    geometry?: {
      coordinates?: [number, number];
    };
  }>;
};

function normalizeQuery(query: string) {
  return query.trim().toLowerCase().replace(/\s+/g, "");
}

function hasNonAsciiCharacters(value: string) {
  return /[^\x00-\x7F]/.test(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function createUnavailableSummary(destinationQuery: string, reason: string): WeatherSummary {
  return {
    provider: "open-meteo",
    status: "degraded",
    destinationQuery,
    location: null,
    summaryText: "天气信息暂不可用，本轮规划不注入实时天气约束，建议出行前再次确认。",
    generatedAt: nowIso(),
    current: null,
    days: [],
    unavailableReason: reason,
  };
}

function weatherCodeToCondition(code: number | null | undefined) {
  if (code === null || code === undefined) {
    return "未知";
  }

  if (code === 0) {
    return "晴";
  }

  if ([1, 2].includes(code)) {
    return "多云";
  }

  if (code === 3) {
    return "阴";
  }

  if ([45, 48].includes(code)) {
    return "雾";
  }

  if ([51, 53, 55, 56, 57].includes(code)) {
    return "毛毛雨";
  }

  if ([61, 63, 65, 66, 67, 80, 81, 82].includes(code)) {
    return "雨";
  }

  if ([71, 73, 75, 77, 85, 86].includes(code)) {
    return "雪";
  }

  if ([95, 96, 99].includes(code)) {
    return "雷暴";
  }

  return "天气变化";
}

function rankLocationMatch(
  candidate: NonNullable<OpenMeteoGeocodingResponse["results"]>[number],
  query: string,
) {
  const normalizedQuery = normalizeQuery(query);
  const normalizedName = normalizeQuery(candidate.name ?? "");
  const normalizedAdmin = normalizeQuery(candidate.admin1 ?? "");
  const scoreBase =
    normalizedName === normalizedQuery
      ? 1000
      : normalizedName.includes(normalizedQuery) || normalizedAdmin.includes(normalizedQuery)
        ? 500
        : 0;

  return scoreBase + Math.min(candidate.population ?? 0, 100_000_000) / 100_000;
}

async function fetchJson<T>(url: string, searchParams: Record<string, string>) {
  const requestUrl = new URL(url);
  for (const [key, value] of Object.entries(searchParams)) {
    requestUrl.searchParams.set(key, value);
  }

  const response = await fetch(requestUrl, {
    headers: {
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Request failed: ${response.status} ${response.statusText}`);
  }

  return (await response.json()) as T;
}

async function fetchPhotonJson<T>(url: string, searchParams: Record<string, string>) {
  const requestUrl = new URL(url);
  for (const [key, value] of Object.entries(searchParams)) {
    requestUrl.searchParams.set(key, value);
  }

  const response = await fetch(requestUrl, {
    headers: {
      Accept: "application/json",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.7",
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Request failed: ${response.status} ${response.statusText}`);
  }

  return (await response.json()) as T;
}

function toWeatherLocation(candidate: NonNullable<OpenMeteoGeocodingResponse["results"]>[number]): WeatherLocation | null {
  if (!isFiniteNumber(candidate.latitude) || !isFiniteNumber(candidate.longitude) || !candidate.name) {
    return null;
  }

  return {
    id: isFiniteNumber(candidate.id) ? candidate.id : null,
    name: candidate.name,
    latitude: candidate.latitude,
    longitude: candidate.longitude,
    country: candidate.country ?? null,
    countryCode: candidate.country_code ?? null,
    admin1: candidate.admin1 ?? null,
    timezone: candidate.timezone ?? null,
  };
}

function buildDaySummaries(forecast: OpenMeteoForecastResponse, days: number): WeatherDaySummary[] {
  const daily = forecast.daily;
  if (!daily?.time?.length) {
    return [];
  }

  return daily.time.slice(0, days).map((date, index) => {
    const weatherCode = daily.weather_code?.[index] ?? null;
    return {
      date,
      weatherCode,
      condition: weatherCodeToCondition(weatherCode),
      temperatureMin: daily.temperature_2m_min?.[index] ?? null,
      temperatureMax: daily.temperature_2m_max?.[index] ?? null,
      precipitationProbabilityMax: daily.precipitation_probability_max?.[index] ?? null,
      windSpeedMax: daily.wind_speed_10m_max?.[index] ?? null,
    };
  });
}

function rankPhotonFeature(feature: NonNullable<PhotonResponse["features"]>[number], query: string) {
  const properties = feature.properties ?? {};
  const normalizedQuery = normalizeQuery(query);
  const primaryName = normalizeQuery(properties.city ?? properties.county ?? properties.name ?? "");
  const placeType = properties.type ?? "";
  const typeScore =
    placeType === "city"
      ? 100
      : placeType === "county"
        ? 80
        : placeType === "district"
          ? 60
          : placeType === "locality"
            ? 40
            : 0;
  const matchScore =
    primaryName === normalizedQuery ? 1000 : primaryName.includes(normalizedQuery) ? 500 : 0;
  return matchScore + typeScore;
}

function parsePhotonLocation(feature: NonNullable<PhotonResponse["features"]>[number]): WeatherLocation | null {
  const coordinates = feature.geometry?.coordinates;
  if (!coordinates || !isFiniteNumber(coordinates[0]) || !isFiniteNumber(coordinates[1])) {
    return null;
  }

  const properties = feature.properties ?? {};
  const name = properties.city ?? properties.county ?? properties.name;

  if (!name) {
    return null;
  }

  return {
    id: isFiniteNumber(properties.osm_id) ? properties.osm_id : null,
    name,
    latitude: coordinates[1],
    longitude: coordinates[0],
    country: properties.country ?? null,
    countryCode: properties.countrycode?.toUpperCase() ?? null,
    admin1: properties.state ?? null,
    timezone: null,
  };
}

function buildSummaryText(displayName: string, daySummaries: WeatherDaySummary[]) {
  if (daySummaries.length === 0) {
    return `${displayName}天气信息暂不完整，本轮规划不注入实时天气约束，建议出行前再次确认。`;
  }

  const riskDays = daySummaries.filter((day) => {
    const precipitation = day.precipitationProbabilityMax ?? 0;
    return precipitation >= 50 || ["雨", "雪", "雷暴"].includes(day.condition);
  });

  const headline = daySummaries
    .map((day) => {
      const tempMin = day.temperatureMin === null ? "-" : `${Math.round(day.temperatureMin)}°C`;
      const tempMax = day.temperatureMax === null ? "-" : `${Math.round(day.temperatureMax)}°C`;
      return `${day.date.slice(5)} ${day.condition} ${tempMin}-${tempMax}`;
    })
    .join("；");

  if (riskDays.length === 0) {
    return `${displayName}未来${daySummaries.length}天天气整体平稳。${headline}。`;
  }

  const riskSummary = riskDays
    .map((day) => `${day.date.slice(5)} ${day.condition}${day.precipitationProbabilityMax ? `，降水概率${day.precipitationProbabilityMax}%` : ""}`)
    .join("；");

  return `${displayName}未来${daySummaries.length}天存在天气波动。${riskSummary}。其余时段：${headline}。`;
}

export async function geocodeDestination(destinationQuery: string): Promise<WeatherLocation | null> {
  const query = destinationQuery.trim();
  if (!query) {
    return null;
  }

  const tryOpenMeteo = async () => {
    const data = await fetchJson<OpenMeteoGeocodingResponse>(GEOCODING_API_URL, {
      name: query,
      count: "5",
      language: "zh",
      format: "json",
    });

    const candidates = (data.results ?? [])
      .slice()
      .sort((left, right) => rankLocationMatch(right, query) - rankLocationMatch(left, query));

    for (const candidate of candidates) {
      const location = toWeatherLocation(candidate);
      if (location) {
        return location;
      }
    }

    return null;
  };

  const tryPhoton = async () => {
    const fallbackData = await fetchPhotonJson<PhotonResponse>(PHOTON_API_URL, {
      q: query,
      limit: "5",
    });

    const fallbackCandidates = (fallbackData.features ?? [])
      .slice()
      .sort((left, right) => rankPhotonFeature(right, query) - rankPhotonFeature(left, query));

    for (const entry of fallbackCandidates) {
      const location = parsePhotonLocation(entry);
      if (location) {
        return location;
      }
    }

    return null;
  };

  const geocoderChain = hasNonAsciiCharacters(query)
    ? [tryPhoton, tryOpenMeteo]
    : [tryOpenMeteo, tryPhoton];

  for (const geocoder of geocoderChain) {
    try {
      const location = await geocoder();
      if (location) {
        return location;
      }
    } catch {
      continue;
    }
  }

  return null;
}

export async function getWeatherSummaryByLocation(
  location: WeatherLocation,
  options?: { forecastDays?: number; displayName?: string },
): Promise<WeatherSummary> {
  const forecastDays = Math.min(Math.max(options?.forecastDays ?? DEFAULT_FORECAST_DAYS, 1), 7);
  const displayName = options?.displayName?.trim() || location.name;
  const forecast = await fetchJson<OpenMeteoForecastResponse>(FORECAST_API_URL, {
    latitude: String(location.latitude),
    longitude: String(location.longitude),
    forecast_days: String(forecastDays),
    timezone: location.timezone ?? "auto",
    current: "temperature_2m,weather_code,is_day",
    daily:
      "weather_code,temperature_2m_min,temperature_2m_max,precipitation_probability_max,wind_speed_10m_max",
  });

  const days = buildDaySummaries(forecast, forecastDays);
  const currentCode = forecast.current?.weather_code ?? null;

  return {
    provider: "open-meteo",
    status: days.length > 0 ? "ok" : "degraded",
    destinationQuery: displayName,
    location,
    summaryText: buildSummaryText(displayName, days),
    generatedAt: nowIso(),
    current: forecast.current
      ? {
          temperature: forecast.current.temperature_2m ?? null,
          weatherCode: currentCode,
          condition: weatherCodeToCondition(currentCode),
          isDay: forecast.current.is_day === undefined ? null : forecast.current.is_day === 1,
        }
      : null,
    days,
    unavailableReason: days.length > 0 ? null : "forecast data missing",
  };
}

export async function getWeatherSummaryForDestination(
  destinationQuery: string,
  options?: { forecastDays?: number },
): Promise<WeatherSummary> {
  const query = destinationQuery.trim();
  if (!query) {
    return createUnavailableSummary(destinationQuery, "destination is empty");
  }

  // AMap 首选：仅当 key 已配置 + 看起来是中文目的地（AMap 只覆盖中国大陆）
  if (isAmapConfigured() && hasNonAsciiCharacters(query)) {
    try {
      const amapSummary = await tryAmapWeatherSummary(query, options);
      if (amapSummary && amapSummary.status === "ok") {
        return amapSummary;
      }
    } catch {
      // fall through to open-meteo
    }
  }

  try {
    const location = await geocodeDestination(query);
    if (!location) {
      return createUnavailableSummary(query, "destination geocoding returned no result");
    }

    return await getWeatherSummaryByLocation(location, {
      forecastDays: options?.forecastDays,
      displayName: query,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown weather provider error";
    return createUnavailableSummary(query, reason);
  }
}

/**
 * 用高德天气构造一个和 open-meteo 版一样形状的 WeatherSummary。
 * 失败/无数据时返回 null 让上层走 open-meteo 兜底。
 */
async function tryAmapWeatherSummary(
  destinationQuery: string,
  options?: { forecastDays?: number },
): Promise<WeatherSummary | null> {
  // Step 1: 高德地理编码拿 adcode + 精确坐标（WGS-84）
  const geocodes = await amapGeocode(destinationQuery);
  if (!geocodes || geocodes.length === 0) return null;
  const geo = geocodes[0];
  if (!geo.adcode) return null;

  // Step 2: 高德天气（base 实时 + all 预报合并）
  const weather = await amapWeather(geo.adcode);
  if (!weather) return null;

  const forecastDays = Math.min(Math.max(options?.forecastDays ?? DEFAULT_FORECAST_DAYS, 1), 7);
  const days = buildAmapDaySummaries(weather, forecastDays);

  if (days.length === 0 && !weather.live) return null;

  const location: WeatherLocation = {
    id: null,
    name: geo.city || geo.district || geo.province || destinationQuery,
    latitude: geo.latitude,
    longitude: geo.longitude,
    country: geo.country || "中国",
    countryCode: "CN",
    admin1: geo.province || null,
    timezone: "Asia/Shanghai",
  };

  const current = weather.live
    ? {
        temperature: Number.parseFloat(weather.live.temperature) || null,
        weatherCode: null,
        condition: weather.live.weather || null,
        isDay: null,
      }
    : null;

  return {
    provider: "amap",
    status: days.length > 0 ? "ok" : "degraded",
    destinationQuery,
    location,
    summaryText: buildAmapSummaryText(destinationQuery, weather, days),
    generatedAt: nowIso(),
    current,
    days,
    unavailableReason: days.length > 0 ? null : "amap forecast empty",
  };
}

function buildAmapDaySummaries(
  weather: AmapWeather,
  forecastDays: number,
): WeatherDaySummary[] {
  return weather.forecast.slice(0, forecastDays).map((cast) => amapCastToDaySummary(cast));
}

function amapCastToDaySummary(cast: AmapWeatherForecastEntry): WeatherDaySummary {
  const dayTemp = Number.parseFloat(cast.daytemp);
  const nightTemp = Number.parseFloat(cast.nighttemp);
  const condition = cast.dayweather || cast.nightweather || "未知";
  // AMap 不直接给降水概率；保留为 null，由 LLM 自己结合 condition 判断。
  return {
    date: cast.date,
    weatherCode: null,
    condition,
    temperatureMin: Number.isFinite(nightTemp) ? nightTemp : null,
    temperatureMax: Number.isFinite(dayTemp) ? dayTemp : null,
    precipitationProbabilityMax: null,
    windSpeedMax: null,
  };
}

function buildAmapSummaryText(
  destinationQuery: string,
  weather: AmapWeather,
  days: WeatherDaySummary[],
): string {
  const lines: string[] = [];
  if (weather.live) {
    const live = weather.live;
    lines.push(
      `${destinationQuery} 当前 ${live.weather}，${live.temperature}°C，${live.winddirection}风 ${live.windpower}，湿度 ${live.humidity}%。`,
    );
  }
  if (days.length > 0) {
    const daySnippets = days.map((d) => {
      const tempMin = d.temperatureMin === null ? "-" : `${Math.round(d.temperatureMin)}°C`;
      const tempMax = d.temperatureMax === null ? "-" : `${Math.round(d.temperatureMax)}°C`;
      return `${d.date} ${d.condition} ${tempMin}~${tempMax}`;
    });
    lines.push(`未来 ${days.length} 天：${daySnippets.join("；")}。`);
  }
  return lines.join(" ");
}

export async function buildWeatherPlanningSnippet(
  destinationQuery: string,
  options?: { forecastDays?: number },
) {
  const summary = await getWeatherSummaryForDestination(destinationQuery, options);

  if (summary.status !== "ok" || !summary.location) {
    return {
      summary,
      promptSnippet: "天气信息暂不可用，本轮规划不注入实时天气约束。",
    };
  }

  const dayLines = summary.days.map((day) => {
    const tempMin = day.temperatureMin === null ? "-" : `${Math.round(day.temperatureMin)}°C`;
    const tempMax = day.temperatureMax === null ? "-" : `${Math.round(day.temperatureMax)}°C`;
    const rain = day.precipitationProbabilityMax === null ? "未知" : `${day.precipitationProbabilityMax}%`;
    return `${day.date}: ${day.condition}，${tempMin}-${tempMax}，降水概率${rain}`;
  });

  return {
    summary,
    promptSnippet: [
      `目的地天气参考：${summary.destinationQuery}${summary.location.admin1 ? `, ${summary.location.admin1}` : ""}。`,
      summary.summaryText,
      `分日摘要：${dayLines.join("；")}`,
    ].join(" "),
  };
}
