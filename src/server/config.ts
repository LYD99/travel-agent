import path from "node:path";
import fs from "node:fs";

import { DATA_DIR } from "@/server/fs";

const DATA_ROOT = DATA_DIR;
const RUNTIME_CONFIG_PATH = path.join(DATA_ROOT, "runtime-config.json");

export type LlmProviderName =
  | "anthropic"
  | "deepseek"
  | "openai"
  | "openai-compatible";

export const LLM_PROVIDER_NAMES: readonly LlmProviderName[] = [
  "anthropic",
  "deepseek",
  "openai",
  "openai-compatible",
];

/**
 * Anthropic 允许的模型；UI 下拉三选一，业务里不放开自由输入。
 * 若官方发布了新模型，只需更新这个列表。
 */
export const ANTHROPIC_MODEL_OPTIONS = [
  "claude-sonnet-4-5",
  "claude-opus-4-5",
  "claude-haiku-4-5",
] as const;
export type AnthropicModel = (typeof ANTHROPIC_MODEL_OPTIONS)[number];

export const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com";
export const ANTHROPIC_DEFAULT_MODEL: AnthropicModel = "claude-sonnet-4-5";
export type TrafficProfileName =
  | "driving"
  | "walking"
  | "cycling"
  | "bus"
  | "rail"
  | "metro"
  | "flight";

const TRAFFIC_PROFILE_NAMES: readonly TrafficProfileName[] = [
  "driving",
  "walking",
  "cycling",
  "bus",
  "rail",
  "metro",
  "flight",
];

export type RuntimeConfig = {
  llm: {
    provider: LlmProviderName;
    anthropic: { apiKey: string; baseUrl: string; model: string };
    deepseek: { apiKey: string; baseUrl: string; model: string };
    openai: { apiKey: string; baseUrl: string; model: string };
    openaiCompatible: { apiKey: string; baseUrl: string; model: string };
  };
  integrations: {
    osrmBaseUrl: string;
    /**
     * Tavily Web Search API key, used by the `web_search` tool that the
     * travel agent can optionally call to look up real-time info (weather,
     * attraction details, opening hours, current events…). Empty string
     * disables the tool — the agent will then answer without web access.
     */
    tavilyApiKey: string;
    /**
     * 高德开放平台 Web 服务 API Key (申请时选 "Web 服务" 平台)。
     * - 配置后作为国内场景的数据首选：POI 搜索、地理编码、天气均优先走高德；
     *   海外或失败时自动回退到 Photon / open-meteo。
     * - 同时注册一个 `amap_poi_search` LLM 工具让 agent 直接用。
     * - 坐标会由 coord-convert 从 GCJ-02 转为 WGS-84，与现有地图对齐。
     */
    amapApiKey: string;
  };
  map: {
    /**
     * 用户选择：`amap`=高德底图且国内路径优先高德；`osm`=免费 OSM 底图 + OSRM 路径。
     * 选高德但未配 Key 时仍保留为 `amap`（便于设置页提示），瓦片会降级为 OSM。
     */
    basemap: "osm" | "amap";
    tileUrl: string;
    tileAttribution: string;
    tileSubdomains: string;
    maxZoom: number;
    defaultCenter: { latitude: number; longitude: number };
    defaultZoom: number;
    /** `basemap===amap"` 且已配 `amapApiKey` 时为 true；驾车/步行/骑行/公交等优先走高德路径。 */
    useAmapRouting?: boolean;
  };
  workspace: {
    defaultTrafficProfile: TrafficProfileName;
  };
};

const DEFAULT_CONFIG: RuntimeConfig = {
  llm: {
    provider: "deepseek",
    anthropic: {
      apiKey: "",
      baseUrl: ANTHROPIC_DEFAULT_BASE_URL,
      model: ANTHROPIC_DEFAULT_MODEL,
    },
    deepseek: {
      apiKey: "",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-chat",
    },
    openai: {
      apiKey: "",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
    },
    openaiCompatible: {
      apiKey: "",
      baseUrl: "",
      model: "",
    },
  },
  integrations: {
    osrmBaseUrl: "https://router.project-osrm.org",
    tavilyApiKey: "",
    amapApiKey: "",
  },
  map: {
    basemap: "osm",
    tileUrl: "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
    tileAttribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    tileSubdomains: "abc",
    maxZoom: 19,
    defaultCenter: { latitude: 30.2741, longitude: 120.1551 },
    defaultZoom: 11,
  },
  workspace: {
    defaultTrafficProfile: "driving",
  },
};

function env(key: string) {
  const value = process.env[key];
  return typeof value === "string" && value.length > 0 ? value : "";
}

/** 环境变量显式覆盖底图偏好；未设置则默认 OSM（在 /settings 选择高德并填 Key）。 */
function mapBasemapFromEnv(): "osm" | "amap" {
  const raw = env("MAP_BASEMAP").toLowerCase();
  if (raw === "osm" || raw === "openstreetmap") return "osm";
  if (raw === "amap" || raw === "gaode" || raw === "autonavi") return "amap";
  return "osm";
}

function buildEnvConfig(): RuntimeConfig {
  const providerRaw = env("LLM_PROVIDER") || DEFAULT_CONFIG.llm.provider;
  const provider: LlmProviderName = (
    LLM_PROVIDER_NAMES as readonly string[]
  ).includes(providerRaw)
    ? (providerRaw as LlmProviderName)
    : DEFAULT_CONFIG.llm.provider;
  const sharedModel = env("LLM_MODEL");

  const anthropicModelEnv = env("ANTHROPIC_MODEL");
  const anthropicModel =
    (ANTHROPIC_MODEL_OPTIONS as readonly string[]).includes(anthropicModelEnv)
      ? (anthropicModelEnv as AnthropicModel)
      : (ANTHROPIC_MODEL_OPTIONS as readonly string[]).includes(sharedModel)
        ? (sharedModel as AnthropicModel)
        : DEFAULT_CONFIG.llm.anthropic.model;

  return {
    ...DEFAULT_CONFIG,
    map: {
      ...DEFAULT_CONFIG.map,
      basemap: mapBasemapFromEnv(),
    },
    llm: {
      provider,
      anthropic: {
        apiKey: env("ANTHROPIC_API_KEY"),
        baseUrl: env("ANTHROPIC_BASE_URL") || DEFAULT_CONFIG.llm.anthropic.baseUrl,
        model: anthropicModel,
      },
      deepseek: {
        apiKey: env("DEEPSEEK_API_KEY"),
        baseUrl: env("DEEPSEEK_BASE_URL") || DEFAULT_CONFIG.llm.deepseek.baseUrl,
        model: sharedModel || DEFAULT_CONFIG.llm.deepseek.model,
      },
      openai: {
        apiKey: env("OPENAI_API_KEY"),
        baseUrl: env("OPENAI_BASE_URL") || DEFAULT_CONFIG.llm.openai.baseUrl,
        model: sharedModel || env("OPENAI_MODEL") || DEFAULT_CONFIG.llm.openai.model,
      },
      openaiCompatible: {
        apiKey: env("OPENAI_COMPATIBLE_API_KEY"),
        baseUrl: env("OPENAI_COMPATIBLE_BASE_URL"),
        model: sharedModel || env("OPENAI_COMPATIBLE_MODEL"),
      },
    },
    integrations: {
      osrmBaseUrl: env("OSRM_BASE_URL") || DEFAULT_CONFIG.integrations.osrmBaseUrl,
      tavilyApiKey: env("TAVILY_API_KEY") || DEFAULT_CONFIG.integrations.tavilyApiKey,
      amapApiKey: env("AMAP_API_KEY") || DEFAULT_CONFIG.integrations.amapApiKey,
    },
    workspace: {
      defaultTrafficProfile: (() => {
        const raw = env("DEFAULT_TRAFFIC_PROFILE");
        return (TRAFFIC_PROFILE_NAMES as readonly string[]).includes(raw)
          ? (raw as TrafficProfileName)
          : DEFAULT_CONFIG.workspace.defaultTrafficProfile;
      })(),
    },
  };
}

function deepMerge<T>(base: T, override: unknown): T {
  if (override === undefined || override === null) {
    return base;
  }
  if (Array.isArray(base) || typeof base !== "object" || base === null) {
    return (override as T) ?? base;
  }
  if (typeof override !== "object") {
    return base;
  }
  const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const key of Object.keys(override as Record<string, unknown>)) {
    const nextOverride = (override as Record<string, unknown>)[key];
    const nextBase = (base as Record<string, unknown>)[key];
    if (
      nextOverride &&
      typeof nextOverride === "object" &&
      !Array.isArray(nextOverride) &&
      nextBase &&
      typeof nextBase === "object"
    ) {
      result[key] = deepMerge(nextBase as object, nextOverride as object);
    } else if (nextOverride !== undefined) {
      result[key] = nextOverride;
    }
  }
  return result as T;
}

export function readRuntimeOverrides(): Partial<RuntimeConfig> {
  try {
    const raw = fs.readFileSync(RUNTIME_CONFIG_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Partial<RuntimeConfig>) : {};
  } catch {
    return {};
  }
}

export function writeRuntimeOverrides(overrides: Partial<RuntimeConfig>) {
  try {
    fs.mkdirSync(DATA_ROOT, { recursive: true });
  } catch {
    // ignore
  }
  fs.writeFileSync(RUNTIME_CONFIG_PATH, JSON.stringify(overrides, null, 2), "utf8");
}

function isAmapRasterTileUrl(tileUrl: string | undefined): boolean {
  if (!tileUrl) return false;
  const u = tileUrl.toLowerCase();
  return u.includes("autonavi.com") || u.includes("amap.com") || u.includes("gaode");
}

function applyBasemapTileDefaults(cfg: RuntimeConfig): RuntimeConfig["map"] {
  const m = cfg.map ?? DEFAULT_CONFIG.map;
  const hasAmapKey = Boolean(cfg.integrations?.amapApiKey?.trim());
  const userWantsAmapBasemap = m.basemap === "amap";
  const useAmapTiles = userWantsAmapBasemap && hasAmapKey;

  if (useAmapTiles) {
    return {
      ...m,
      basemap: "amap",
      tileUrl:
        "https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}",
      tileAttribution:
        '&copy; <a href="https://lbs.amap.com/">高德地图</a>（GCJ-02 瓦片）',
      tileSubdomains: "1234",
      maxZoom: Math.min(m.maxZoom ?? 18, 18),
    };
  }

  return {
    ...m,
    basemap: m.basemap,
    tileUrl: isAmapRasterTileUrl(m.tileUrl) ? DEFAULT_CONFIG.map.tileUrl : m.tileUrl,
    tileAttribution: isAmapRasterTileUrl(m.tileUrl)
      ? DEFAULT_CONFIG.map.tileAttribution
      : m.tileAttribution,
    tileSubdomains: isAmapRasterTileUrl(m.tileUrl)
      ? DEFAULT_CONFIG.map.tileSubdomains
      : m.tileSubdomains,
    maxZoom: isAmapRasterTileUrl(m.tileUrl) ? DEFAULT_CONFIG.map.maxZoom : m.maxZoom,
  };
}

/** 合并 env 默认值与 runtime overrides（不套用瓦片解析），供 /api/config PUT 校验等。 */
export function mergeRuntimeConfigShell(overrides: unknown): RuntimeConfig {
  return deepMerge(buildEnvConfig(), overrides);
}

export function getRuntimeConfig(): RuntimeConfig {
  const envConfig = buildEnvConfig();
  const overrides = readRuntimeOverrides();
  const merged = deepMerge(envConfig, overrides);
  const mapLayer = applyBasemapTileDefaults(merged);
  const userBasemap = merged.map?.basemap ?? DEFAULT_CONFIG.map.basemap;
  const hasAmapKey = Boolean(merged.integrations?.amapApiKey?.trim());
  const useAmapRouting = userBasemap === "amap" && hasAmapKey;

  return {
    ...merged,
    map: {
      ...mapLayer,
      useAmapRouting,
    },
  };
}

export function getServerConfig() {
  const runtime = getRuntimeConfig();
  return {
    dataRoot: DATA_ROOT,
    sqlitePath: process.env.SQLITE_PATH ?? path.join(DATA_ROOT, "app.db"),
    conversationsDir: path.join(DATA_ROOT, "conversations"),
    exportsDir: path.join(DATA_ROOT, "exports"),
    llm: {
      provider: runtime.llm.provider,
      model:
        runtime.llm.provider === "anthropic"
          ? runtime.llm.anthropic.model
          : runtime.llm.provider === "deepseek"
            ? runtime.llm.deepseek.model
            : runtime.llm.provider === "openai"
              ? runtime.llm.openai.model
              : runtime.llm.openaiCompatible.model,
      anthropic: runtime.llm.anthropic,
      deepseek: runtime.llm.deepseek,
      openai: runtime.llm.openai,
      openaiCompatible: runtime.llm.openaiCompatible,
    },
    integrations: runtime.integrations,
    map: runtime.map,
    workspace: runtime.workspace,
  };
}

/**
 * Back-compat proxy so existing `import { serverConfig }` call sites keep
 * working and always read the freshest merged config (env + runtime overrides).
 */
export const serverConfig = new Proxy({} as ReturnType<typeof getServerConfig>, {
  get(_target, prop) {
    const snapshot = getServerConfig();
    return (snapshot as unknown as Record<string | symbol, unknown>)[
      prop as string
    ];
  },
  has(_target, prop) {
    const snapshot = getServerConfig();
    return prop in (snapshot as unknown as Record<string, unknown>);
  },
});
