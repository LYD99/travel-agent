import { NextResponse } from "next/server";
import { z } from "zod";
import {
  getRuntimeConfig,
  mergeRuntimeConfigShell,
  readRuntimeOverrides,
  writeRuntimeOverrides,
  ANTHROPIC_MODEL_OPTIONS,
  type RuntimeConfig,
} from "@/server/config";

export const runtime = "nodejs";

const SECRET_PATHS: Array<readonly string[]> = [
  ["llm", "anthropic", "apiKey"],
  ["llm", "deepseek", "apiKey"],
  ["llm", "openai", "apiKey"],
  ["llm", "openaiCompatible", "apiKey"],
  ["integrations", "tavilyApiKey"],
  ["integrations", "amapApiKey"],
];

const SECRET_PATH_SET = new Set(SECRET_PATHS.map((p) => p.join(".")));

function maskSecret(value: string) {
  if (!value) {
    return { configured: false, hint: "" };
  }
  const tail = value.slice(-4);
  return { configured: true, hint: `****${tail}` };
}

function maskRuntimeConfig(config: RuntimeConfig) {
  return {
    ...config,
    llm: {
      ...config.llm,
      anthropic: { ...config.llm.anthropic, apiKey: maskSecret(config.llm.anthropic.apiKey) },
      deepseek: { ...config.llm.deepseek, apiKey: maskSecret(config.llm.deepseek.apiKey) },
      openai: { ...config.llm.openai, apiKey: maskSecret(config.llm.openai.apiKey) },
      openaiCompatible: {
        ...config.llm.openaiCompatible,
        apiKey: maskSecret(config.llm.openaiCompatible.apiKey),
      },
    },
    integrations: {
      ...config.integrations,
      tavilyApiKey: maskSecret(config.integrations.tavilyApiKey),
      amapApiKey: maskSecret(config.integrations.amapApiKey),
    },
  };
}

const providerSchema = z.enum([
  "anthropic",
  "deepseek",
  "openai",
  "openai-compatible",
]);
const anthropicModelSchema = z.enum(
  ANTHROPIC_MODEL_OPTIONS as unknown as [string, ...string[]],
);
const profileSchema = z.enum([
  "driving",
  "walking",
  "cycling",
  "bus",
  "rail",
  "metro",
  "flight",
]);
const stringOrNull = z.union([z.string(), z.null()]);
const configUpdateSchema = z
  .object({
    llm: z
      .object({
        provider: providerSchema.optional(),
        anthropic: z
          .object({
            apiKey: stringOrNull.optional(),
            baseUrl: z.string().optional(),
            model: anthropicModelSchema.optional(),
          })
          .partial()
          .optional(),
        deepseek: z
          .object({
            apiKey: stringOrNull.optional(),
            baseUrl: z.string().optional(),
            model: z.string().optional(),
          })
          .partial()
          .optional(),
        openai: z
          .object({
            apiKey: stringOrNull.optional(),
            baseUrl: z.string().optional(),
            model: z.string().optional(),
          })
          .partial()
          .optional(),
        openaiCompatible: z
          .object({
            apiKey: stringOrNull.optional(),
            baseUrl: z.string().optional(),
            model: z.string().optional(),
          })
          .partial()
          .optional(),
      })
      .partial()
      .optional(),
    integrations: z
      .object({
        osrmBaseUrl: z.string().optional(),
        tavilyApiKey: stringOrNull.optional(),
        amapApiKey: stringOrNull.optional(),
      })
      .partial()
      .optional(),
    map: z
      .object({
        basemap: z.enum(["osm", "amap"]).optional(),
        tileUrl: z.string().optional(),
        tileAttribution: z.string().optional(),
        tileSubdomains: z.string().optional(),
        maxZoom: z.number().int().min(1).max(22).optional(),
        defaultCenter: z
          .object({
            latitude: z.number(),
            longitude: z.number(),
          })
          .optional(),
        defaultZoom: z.number().int().min(1).max(22).optional(),
      })
      .partial()
      .optional(),
    workspace: z
      .object({
        defaultTrafficProfile: profileSchema.optional(),
      })
      .partial()
      .optional(),
  })
  .partial();

type ConfigUpdate = z.infer<typeof configUpdateSchema>;

function setDeep(
  target: Record<string, unknown>,
  path: readonly string[],
  value: unknown,
) {
  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < path.length - 1; i += 1) {
    const key = path[i];
    const next = cursor[key];
    if (!next || typeof next !== "object") {
      cursor[key] = {};
    }
    cursor = cursor[key] as Record<string, unknown>;
  }
  cursor[path[path.length - 1]] = value;
}

function deleteDeep(target: Record<string, unknown>, path: readonly string[]) {
  let cursor: Record<string, unknown> | undefined = target;
  for (let i = 0; i < path.length - 1; i += 1) {
    const next = cursor?.[path[i]];
    if (!next || typeof next !== "object") {
      return;
    }
    cursor = next as Record<string, unknown>;
  }
  if (cursor) {
    delete cursor[path[path.length - 1]];
  }
}

function walk(
  source: Record<string, unknown> | undefined,
  current: readonly string[],
  visitor: (path: readonly string[], value: unknown) => void,
) {
  if (!source || typeof source !== "object") {
    return;
  }
  for (const [key, value] of Object.entries(source)) {
    const next = [...current, key];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      walk(value as Record<string, unknown>, next, visitor);
    } else {
      visitor(next, value);
    }
  }
}

function applyConfigPutPayloadToOverrides(
  payload: ConfigUpdate,
  overrides: Record<string, unknown>,
) {
  walk(payload as Record<string, unknown>, [], (path, value) => {
    const joined = path.join(".");
    const isSecret = SECRET_PATH_SET.has(joined);

    if (isSecret) {
      if (value === null) {
        deleteDeep(overrides, path);
        return;
      }
      if (typeof value !== "string" || value.length === 0) {
        return;
      }
      setDeep(overrides, path, value);
      return;
    }

    if (value === null) {
      deleteDeep(overrides, path);
      return;
    }

    if (value === undefined) {
      return;
    }

    setDeep(overrides, path, value);
  });
}

export async function GET() {
  const config = getRuntimeConfig();
  return NextResponse.json({ config: maskRuntimeConfig(config) });
}

export async function PUT(request: Request) {
  let payload: ConfigUpdate;
  try {
    const body = await request.json();
    payload = configUpdateSchema.parse(body);
  } catch (error) {
    return NextResponse.json(
      { error: "INVALID_CONFIG", message: (error as Error).message },
      { status: 400 },
    );
  }

  const overrides = readRuntimeOverrides() as Record<string, unknown>;
  const draft = JSON.parse(JSON.stringify(overrides)) as Record<string, unknown>;
  applyConfigPutPayloadToOverrides(payload, draft);
  const probe = mergeRuntimeConfigShell(draft);
  const wantAmapBasemap = (probe.map?.basemap ?? "osm") === "amap";
  if (wantAmapBasemap && !probe.integrations?.amapApiKey?.trim()) {
    return NextResponse.json(
      {
        error: "AMAP_KEY_REQUIRED",
        message: "已选择「高德地图」，必须配置高德 Web 服务 API Key 后才能保存。",
      },
      { status: 400 },
    );
  }

  applyConfigPutPayloadToOverrides(payload, overrides);

  writeRuntimeOverrides(overrides as Partial<RuntimeConfig>);

  const next = getRuntimeConfig();
  return NextResponse.json({ config: maskRuntimeConfig(next) });
}
