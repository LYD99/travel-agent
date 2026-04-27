import { getSessionById } from "@/server/services/session-service";
import { createMessageSegment, getNextMessageSeq } from "@/server/services/message-service";
import {
  computePersistedPlanRoutes,
  createGeneratedPlan,
  draftTripPlanFromPrompt,
  enrichTripPlanBusinessHours,
  enrichTripPlanStopLocations,
  getLatestPlanIdForSession,
} from "@/server/services/plan-service";
import {
  getCurrentLlmProviderName,
  isRealLlmEnabled,
  streamAgentTurn,
  type ToolDefinition,
  type ToolExecutor,
} from "@/server/services/llm-service";
import {
  formatTavilyResultForLlm,
  isTavilyConfigured,
  tavilySearch,
  type TavilySearchDepth,
  type TavilyTopic,
} from "@/server/services/search-service";
import {
  amapPoiAroundSearch,
  amapPoiTextSearch,
  formatPoisForLlm,
  isAmapConfigured,
} from "@/server/services/amap-service";
import { formatAgentClockContext } from "@/server/utils";

export const runtime = "nodejs";

function formatSse(event: string, data: unknown) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

const TOOL_CREATE_TRIP_PLAN = "create_trip_plan";
const TOOL_DRAFT_TRIP_PLAN = "draft_trip_plan";
const TOOL_ENRICH_TRIP_STOPS = "enrich_trip_plan_stops";
const TOOL_ENRICH_TRIP_BUSINESS = "enrich_trip_plan_business";
const TOOL_COMPUTE_TRIP_ROUTES = "compute_trip_plan_routes";
const WEB_SEARCH_TOOL_NAME = "web_search";
const AMAP_POI_TOOL_NAME = "amap_poi_search";

/** create_trip_plan / draft_trip_plan 共用的 prompt 入参（宽松 optional）。 */
const TRIP_PLAN_PROMPT_INPUT_SCHEMA: ToolDefinition["inputSchema"] = {
  type: "object",
  properties: {
    prompt: {
      type: "string",
      description:
        "完整且自然语言化的规划请求，用于天气与 LLM grounding。" +
        "通常就是用户最新一句话本身；若 LLM 觉得有补充信息可以合并进来。",
    },
    destination: {
      type: "string",
      description: "目的地（省/市/景区名），如：三亚 / 杭州西湖 / 京都。可选。",
    },
    duration_days: {
      type: "integer",
      minimum: 1,
      maximum: 7,
      description: "计划天数，1-7 天。可选。",
    },
    budget: {
      type: "string",
      description: "人均或总预算的自然语言描述，如 '人均 3000 元' / '总预算 5000'。可选。",
    },
    travelers: {
      type: "string",
      description: "同行人描述，如 '2 大 1 小' / '情侣'。可选。",
    },
    style: {
      type: "string",
      description: "偏好或主题，如 '亲子 / 美食 / Citywalk / 小众'。可选。",
    },
  },
  required: ["prompt"],
  additionalProperties: false,
};

const DRAFT_TRIP_PLAN_TOOL: ToolDefinition = {
  name: TOOL_DRAFT_TRIP_PLAN,
  description:
    "第一步（可选）：根据需求生成 **结构化行程草稿** 并落盘：LLM 方案 + 天气摘要写入各天。" +
    "不写地理坐标、不写营业、不算路线几何。适合先出稿再分步富化，或在中途改 prompt 重新起草。" +
    "返回 `planId`，后续用 enrich_trip_plan_stops / enrich_trip_plan_business / compute_trip_plan_routes 链式处理同一 planId。",
  inputSchema: TRIP_PLAN_PROMPT_INPUT_SCHEMA,
};

const ENRICH_TRIP_STOPS_TOOL: ToolDefinition = {
  name: TOOL_ENRICH_TRIP_STOPS,
  description:
    "第二步（可选）：对 **已有 plan** 批量地理编码，为各 stop 写入 WGS 坐标（及高德命中时的 POI 锚点）。" +
    "耗时可与 stop 数量成正比。`plan_id` 可省略，此时默认本会话 `updated_at` 最新的一条方案。",
  inputSchema: {
    type: "object",
    properties: {
      plan_id: {
        type: "string",
        description: "目标方案 id（draft_trip_plan / create_trip_plan 的返回里会有）。省略则用本会话最新方案。",
      },
    },
    additionalProperties: false,
  },
};

const ENRICH_TRIP_BUSINESS_TOOL: ToolDefinition = {
  name: TOOL_ENRICH_TRIP_BUSINESS,
  description:
    "第三步（可选）：对 **已有 plan** 拉取各 stop 营业状态摘要并写回 status 文案。" +
    "`plan_id` 可省略，默认本会话最新方案。通常在 enrich_trip_plan_stops 之后调用（无坐标时效果差）。",
  inputSchema: {
    type: "object",
    properties: {
      plan_id: {
        type: "string",
        description: "目标方案 id。省略则用本会话最新方案。",
      },
    },
    additionalProperties: false,
  },
};

const COMPUTE_TRIP_ROUTES_TOOL: ToolDefinition = {
  name: TOOL_COMPUTE_TRIP_ROUTES,
  description:
    "第四步（可选）：在地点坐标已就绪的前提下，为各天生成 **路段几何与耗时**（每段按直线距离推荐出行方式）。" +
    "等价于工作台「根据地点生成路线」。`plan_id` 可省略，默认本会话最新方案。",
  inputSchema: {
    type: "object",
    properties: {
      plan_id: {
        type: "string",
        description: "目标方案 id。省略则用本会话最新方案。",
      },
    },
    additionalProperties: false,
  },
};

const CREATE_TRIP_PLAN_TOOL: ToolDefinition = {
  name: TOOL_CREATE_TRIP_PLAN,
  description:
    "一键生成：等价于 **draft（结构+天气）→ 地理编码 → 营业富化** 后落盘；**不包含** 路线几何（用户在工作台点「生成路线」）。" +
    "当用户要完整新方案且不需要中途拆步时用；若需先审草稿、或中间插入 web_search/amap_poi_search，请改用 draft_trip_plan + 链式 enrich / compute。",
  inputSchema: TRIP_PLAN_PROMPT_INPUT_SCHEMA,
};

function tripPlanToolCallSummary(toolName: string): string | undefined {
  switch (toolName) {
    case TOOL_DRAFT_TRIP_PLAN:
      return "生成行程草稿（结构+天气）…";
    case TOOL_CREATE_TRIP_PLAN:
      return "一键生成行程（坐标+营业）…";
    case TOOL_ENRICH_TRIP_STOPS:
      return "写入地点坐标…";
    case TOOL_ENRICH_TRIP_BUSINESS:
      return "写入营业信息…";
    case TOOL_COMPUTE_TRIP_ROUTES:
      return "生成路线几何…";
    default:
      return undefined;
  }
}

function tripPlanToolResultSummary(toolName: string): string | undefined {
  switch (toolName) {
    case TOOL_DRAFT_TRIP_PLAN:
      return "行程草稿已保存";
    case TOOL_CREATE_TRIP_PLAN:
      return "行程已生成并保存";
    case TOOL_ENRICH_TRIP_STOPS:
      return "地点坐标已更新";
    case TOOL_ENRICH_TRIP_BUSINESS:
      return "营业信息已更新";
    case TOOL_COMPUTE_TRIP_ROUTES:
      return "路线已计算并保存";
    default:
      return undefined;
  }
}

const WEB_SEARCH_TOOL: ToolDefinition = {
  name: WEB_SEARCH_TOOL_NAME,
  description:
    "通过 Tavily 搜索引擎查询实时信息。适合用来核对 **实时/易变的** 数据：" +
    "目的地当前/未来几日天气、景点营业或门票、节庆活动、新开业/关停公告、航班/车次动态、突发新闻等。" +
    "**不要**用它来做基础常识问答（例如“北京是哪个省”），也不要替代 draft_trip_plan / create_trip_plan 做整体行程起草。" +
    "每次调用成本不为 0，请先在心里判断问题是否真的需要联网才能回答；若不需要，直接用文本回答即可。",
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description:
          "自然语言搜索 query。建议带上目的地 + 时间 + 关键词（例如 '三亚 4月天气预报' / '京都清水寺 2026 开放时间'）。",
      },
      search_depth: {
        type: "string",
        enum: ["basic", "advanced"],
        description:
          "basic=快、便宜、返回精简摘要；advanced=多跳、贵、返回更长正文。默认 basic；仅在 basic 不够时才升级。",
      },
      topic: {
        type: "string",
        enum: ["general", "news"],
        description: "general=通用（默认）；news=只看近期新闻类源，并可配合 days 指定回溯天数。",
      },
      max_results: {
        type: "integer",
        minimum: 1,
        maximum: 10,
        description: "返回命中数，默认 5；只有需要多来源交叉验证时再加大。",
      },
      days: {
        type: "integer",
        minimum: 1,
        maximum: 30,
        description: "仅在 topic=news 时生效：限制近 N 天内的新闻。",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

const AMAP_POI_SEARCH_TOOL: ToolDefinition = {
  name: AMAP_POI_TOOL_NAME,
  description:
    "基于高德地图 Web 服务的 POI 搜索（能力与参数对齐官方 amap-lbs-skill / ModelScope @AMap-Web/amap-lbs-skill），仅适用于 **中国大陆** 的景点/酒店/餐饮/商圈等实体地点检索。" +
    "返回真实命中的 POI：名称、类型、地址、所在城市/区县、电话、精确 WGS-84 经纬度，以及可在高德 App 打开的 uri.amap.com 链接。" +
    "适合用来在规划前/对话中 grounding 某一类或某一名称的具体地点（比如 '三亚亚龙湾 海鲜餐厅'、'杭州西湖十景'）。" +
    "坐标是 WGS-84，可辅助行程规划或写入前的 grounding。" +
    "**不要** 用它来查天气/新闻/实时事件（那是 web_search 的事），也不要用它替代 draft_trip_plan / create_trip_plan 生成整份行程。",
  inputSchema: {
    type: "object",
    properties: {
      keywords: {
        type: "string",
        description: "POI 关键词。可以是类目（'海鲜餐厅'）或名称（'鼓浪屿钢琴博物馆'）。",
      },
      mode: {
        type: "string",
        enum: ["text", "around"],
        description:
          "text=关键字搜索（通常搭配 city）；around=周边搜索，需要 location 经纬度 + radius。默认 text。",
      },
      city: {
        type: "string",
        description: "限制搜索的城市（中文城市名或 adcode），例：'三亚' / '460200'。mode=text 时推荐填。",
      },
      types: {
        type: "string",
        description:
          "可选。高德 POI 类型编码，多个用 | 分隔。常用：风景名胜 110000、餐饮服务 050000、住宿服务 100000、购物服务 060000、交通设施服务 150000（详见高德 Web 服务 POI 分类）。",
      },
      location: {
        type: "string",
        description: "mode=around 时必填：'lng,lat'（WGS-84），例 '109.5125,18.2528'。",
      },
      radius: {
        type: "integer",
        minimum: 100,
        maximum: 50000,
        description: "mode=around 的搜索半径 (米)，默认 3000，最大 50000。",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 25,
        description: "返回条数（offset），默认 10，最大 25（与高德 place 接口上限一致）。",
      },
    },
    required: ["keywords"],
    additionalProperties: false,
  },
};

const SYSTEM_PROMPT_BASE = [
  "你是一名资深旅游规划 AI Agent，面向中文用户，回答全部使用简体中文。",
  "工作模式：",
  "1) 先用 **不超过 120 字** 的文本简短复述需求要点、给出节奏或取舍建议，支持基础 Markdown（加粗、列表、标题）；",
  "2) 行程方案有两类做法：",
  "   - **一键**：信息够用时调用 `create_trip_plan`（结构+天气+坐标+营业，一次完成；路线几何仍由用户在工作台生成）。",
  "   - **分步**（更灵活）：`draft_trip_plan` →（可选 web_search / amap_poi_search）→ `enrich_trip_plan_stops` → `enrich_trip_plan_business` → `compute_trip_plan_routes`；除 draft/create 外其余工具可省略 `plan_id` 表示「本会话最新方案」。",
  "3) 若信息不足或用户只是单点咨询（只问天气、只问开放时间），不要调用行程落盘类工具，用文本或 web_search 回答；",
  "4) 每次工具返回后，用 1-2 句话说明进度与 planId；不要重复贴出整份 JSON 行程。",
  "硬约束：不编造实时交通/天气/营业/价格的确定值。对这类问题，请自主判断是否需要调用 `web_search`；",
  "若 web_search 未配置或调用失败，再回退到 “待确认 / 待校验” 表达。",
].join("\n");

function buildSystemPrompt(flags: {
  searchEnabled: boolean;
  amapEnabled: boolean;
}): string {
  const lines: string[] = [
    formatAgentClockContext(),
    "",
    SYSTEM_PROMPT_BASE,
    "",
    "工具清单（行程类）：",
  ];
  lines.push("- draft_trip_plan：仅结构+天气草稿落盘（无坐标）。");
  lines.push("- enrich_trip_plan_stops：为已有 plan 写入坐标。");
  lines.push("- enrich_trip_plan_business：为已有 plan 写入营业摘要。");
  lines.push("- compute_trip_plan_routes：为已有 plan 生成路段几何（推荐出行方式）。");
  lines.push("- create_trip_plan：一键完成 draft+坐标+营业（不含路线几何）。");
  if (flags.searchEnabled) {
    lines.push(
      "- web_search：联网搜索实时信息（天气 / 开放时间 / 新开业 / 航班 / 新闻…）。由你自主判断何时调用。",
    );
  }
  if (flags.amapEnabled) {
    lines.push(
      "- amap_poi_search：中国大陆的 POI 精确检索（景点/酒店/餐饮/商圈），返回真实名称/地址/电话/WGS-84 经纬度。适合在规划前或闲聊里 grounding 某类或某个具体地点。",
    );
  }

  lines.push("", "典型决策：");
  if (flags.searchEnabled) {
    lines.push(
      "- 用户问「三亚这周下雨吗」 → 优先 web_search，再用文本回答；一般不需要行程落盘工具。",
    );
  }
  if (flags.amapEnabled) {
    lines.push(
      "- 用户问「亚龙湾附近的海鲜餐厅推荐」 → 先 amap_poi_search({keywords:'海鲜餐厅', mode:'around', location:'109.64,18.23'})，再根据命中结果用文本回复；不必 create_trip_plan。",
    );
  }
  lines.push(
    "- 用户问「帮我做一份三亚 3 天亲子行程」 → 可先 web_search/amap_poi_search，再 create_trip_plan；或 draft_trip_plan 后分步 enrich/compute。",
  );
  lines.push("- 用户只聊「去哪玩好」 → 用文本追问，不调用任何工具。");

  if (!flags.searchEnabled && !flags.amapEnabled) {
    lines.push(
      "",
      "注意：当前未配置 web_search / amap_poi_search 工具。对于实时信息请用 “待确认 / 待校验” 提示用户，不要编造具体值。",
    );
  } else if (!flags.searchEnabled) {
    lines.push(
      "",
      "注意：当前未配置 web_search（Tavily）。非 POI 类的实时信息请用 “待确认 / 待校验”。",
    );
  }

  return lines.join("\n");
}

export async function GET(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
) {
  const { sessionId } = await context.params;
  const session = getSessionById(sessionId);

  if (!session) {
    return new Response(JSON.stringify({ error: "Session not found" }), {
      status: 404,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  const message = new URL(request.url).searchParams.get("message")?.trim();
  if (!message) {
    return new Response(JSON.stringify({ error: "message is required" }), {
      status: 400,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  const encoder = new TextEncoder();
  const baseSeq = getNextMessageSeq(sessionId);

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (event: string, data: unknown) => {
        controller.enqueue(encoder.encode(formatSse(event, data)));
      };

      /**
       * 流式助手文本的 seq：工具调用前一段用 baseSeq；每完成一次工具后递增，
       * 保证 SSE / 客户端按 seq 排序时「工具卡片」夹在前后两段助手文字之间，
       * 而不会把工具后的总结合并进 seq 更小的气泡里排到工具前面。
       */
      let streamingAssistantSeq = baseSeq;
      /** 下一条待分配段落的 seq（从 baseSeq+1 起，预留给 tool_call / tool_result 等） */
      let nextSeq = baseSeq + 1;
      const reserveSeq = () => nextSeq++;

      const emitError = (errorSeq: number, messageText: string) => {
        emit("message", {
          type: "error",
          seq: errorSeq,
          chunkIndex: 0,
          message: messageText,
        });
        emit("message", {
          type: "done",
          seq: errorSeq + 1,
          chunkIndex: 0,
        });
        controller.close();
      };

      if (!isRealLlmEnabled()) {
        emitError(
          streamingAssistantSeq,
          "尚未配置 LLM 密钥。请先前往 /settings 配置 DeepSeek / OpenAI / Anthropic / OpenAI 兼容服务后再试。",
        );
        return;
      }

      const providerName = getCurrentLlmProviderName();

      let assistantText = "";
      let chunkIndex = 0;
      let lastPlanId: string | null = null;
      const toolSegments = new Map<
        string,
        { callSeq: number; resultSeq: number }
      >();

      const searchEnabled = isTavilyConfigured();
      const amapEnabled = isAmapConfigured();

      const executor: ToolExecutor = async ({ toolName, input }) => {
        const inbound = input as Record<string, unknown>;
        const promptArg =
          typeof inbound.prompt === "string" && inbound.prompt.trim()
            ? inbound.prompt.trim()
            : message;

        const resolvePlanId = (): string | null => {
          const raw = inbound.plan_id;
          if (typeof raw === "string" && raw.trim()) {
            return raw.trim();
          }
          return getLatestPlanIdForSession(sessionId);
        };

        const finishPlanMutation = (
          label: string,
          plan: {
            id: string;
            destination: string;
            title: string;
            summary: { highlights?: string[] };
          },
        ) => {
          lastPlanId = plan.id;
          const highlights = Array.isArray(plan.summary.highlights)
            ? plan.summary.highlights.slice(0, 3)
            : [];
          const resultText = [
            `${label} ok`,
            `planId=${plan.id}`,
            `destination=${plan.destination}`,
            `title=${plan.title}`,
            highlights.length > 0 ? `highlights=${highlights.join(" / ")}` : "",
          ]
            .filter(Boolean)
            .join("\n");
          return {
            resultText,
            resultPayload: {
              planId: plan.id,
              destination: plan.destination,
              title: plan.title,
              highlights,
            },
          };
        };

        if (toolName === TOOL_DRAFT_TRIP_PLAN) {
          const plan = await draftTripPlanFromPrompt({
            sessionId,
            prompt: promptArg,
          });
          return finishPlanMutation("draft_trip_plan", plan);
        }

        if (toolName === TOOL_CREATE_TRIP_PLAN) {
          const plan = await createGeneratedPlan({
            sessionId,
            prompt: promptArg,
          });
          return finishPlanMutation("create_trip_plan", plan);
        }

        if (toolName === TOOL_ENRICH_TRIP_STOPS) {
          const planId = resolvePlanId();
          if (!planId) {
            return {
              resultText:
                "enrich_trip_plan_stops failed: provide plan_id or create/draft a plan in this session first",
            };
          }
          const plan = await enrichTripPlanStopLocations(planId);
          if (!plan) {
            return { resultText: `enrich_trip_plan_stops failed: plan not found (${planId})` };
          }
          return finishPlanMutation("enrich_trip_plan_stops", plan);
        }

        if (toolName === TOOL_ENRICH_TRIP_BUSINESS) {
          const planId = resolvePlanId();
          if (!planId) {
            return {
              resultText:
                "enrich_trip_plan_business failed: provide plan_id or create/draft a plan in this session first",
            };
          }
          const plan = await enrichTripPlanBusinessHours(planId);
          if (!plan) {
            return { resultText: `enrich_trip_plan_business failed: plan not found (${planId})` };
          }
          return finishPlanMutation("enrich_trip_plan_business", plan);
        }

        if (toolName === TOOL_COMPUTE_TRIP_ROUTES) {
          const planId = resolvePlanId();
          if (!planId) {
            return {
              resultText:
                "compute_trip_plan_routes failed: provide plan_id or create/draft a plan in this session first",
            };
          }
          const plan = await computePersistedPlanRoutes(planId);
          if (!plan) {
            return { resultText: `compute_trip_plan_routes failed: plan not found (${planId})` };
          }
          return finishPlanMutation("compute_trip_plan_routes", plan);
        }

        if (toolName === WEB_SEARCH_TOOL_NAME) {
          const query = typeof input.query === "string" ? input.query.trim() : "";
          if (!query) {
            return { resultText: "web_search failed: query is required" };
          }
          const searchDepth =
            input.search_depth === "advanced" || input.search_depth === "basic"
              ? (input.search_depth as TavilySearchDepth)
              : "basic";
          const topic =
            input.topic === "news" || input.topic === "general"
              ? (input.topic as TavilyTopic)
              : "general";
          const maxResults =
            typeof input.max_results === "number" ? input.max_results : undefined;
          const days = typeof input.days === "number" ? input.days : undefined;

          const params = {
            query,
            searchDepth,
            topic,
            maxResults,
            days,
          };
          const searchResult = await tavilySearch(params);
          const resultText = formatTavilyResultForLlm(searchResult, params);

          const resultPayload =
            searchResult.status === "ok"
              ? {
                  query: searchResult.query,
                  answer: searchResult.answer,
                  results: searchResult.results,
                  responseTimeMs: searchResult.responseTimeMs,
                }
              : { error: searchResult.message, reason: searchResult.reason };

          return { resultText, resultPayload };
        }

        if (toolName === AMAP_POI_TOOL_NAME) {
          const keywords =
            typeof input.keywords === "string" ? input.keywords.trim() : "";
          if (!keywords) {
            return { resultText: "amap_poi_search failed: keywords is required" };
          }
          const mode = input.mode === "around" ? "around" : "text";
          const limit =
            typeof input.limit === "number"
              ? Math.min(25, Math.max(1, Math.round(input.limit)))
              : 10;
          const types =
            typeof input.types === "string" && input.types.trim().length > 0
              ? input.types.trim()
              : undefined;

          try {
            if (mode === "around") {
              const loc =
                typeof input.location === "string" ? input.location.trim() : "";
              if (!loc.includes(",")) {
                return {
                  resultText:
                    "amap_poi_search failed: mode=around 时必须提供 location='lng,lat' (WGS-84)",
                };
              }
              const [lngS, latS] = loc.split(",", 2);
              const longitude = Number.parseFloat(lngS);
              const latitude = Number.parseFloat(latS);
              if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) {
                return {
                  resultText: "amap_poi_search failed: location 经纬度无法解析",
                };
              }
              const radius =
                typeof input.radius === "number" ? input.radius : 3000;
              const pois = await amapPoiAroundSearch({
                center: { longitude, latitude },
                keywords,
                types,
                radius,
                offset: limit,
              });
              return {
                resultText: `amap_poi_search ok (mode=around, hits=${pois.length})\n${formatPoisForLlm(pois, limit)}`,
                resultPayload: { mode: "around", keywords, radius, center: { longitude, latitude }, pois },
              };
            }

            const city =
              typeof input.city === "string" ? input.city.trim() : undefined;
            const pois = await amapPoiTextSearch({
              keywords,
              types,
              city,
              cityLimit: Boolean(city),
              offset: limit,
            });
            return {
              resultText: `amap_poi_search ok (mode=text, city=${city ?? "-"}, hits=${pois.length})\n${formatPoisForLlm(pois, limit)}`,
              resultPayload: { mode: "text", keywords, city, pois },
            };
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            return {
              resultText: `amap_poi_search failed: ${reason}`,
              resultPayload: { error: reason },
            };
          }
        }

        throw new Error(`Unknown tool: ${toolName}`);
      };

      const tools: ToolDefinition[] = [
        DRAFT_TRIP_PLAN_TOOL,
        ENRICH_TRIP_STOPS_TOOL,
        ENRICH_TRIP_BUSINESS_TOOL,
        COMPUTE_TRIP_ROUTES_TOOL,
        CREATE_TRIP_PLAN_TOOL,
      ];
      if (searchEnabled) {
        tools.push(WEB_SEARCH_TOOL);
      }
      if (amapEnabled) {
        tools.push(AMAP_POI_SEARCH_TOOL);
      }
      const systemPrompt = buildSystemPrompt({ searchEnabled, amapEnabled });

      try {
        for await (const event of streamAgentTurn({
          systemPrompt,
          userMessage: message,
          tools,
          executor,
          maxIterations: 8,
        })) {
          if (event.type === "text_delta") {
            assistantText += event.text;
            emit("message", {
              type: "assistant_delta",
              seq: streamingAssistantSeq,
              chunkIndex: chunkIndex++,
              content: event.text,
              provider: providerName,
            });
          } else if (event.type === "tool_call_started") {
            // 先把 assistant 文本段固化（只要之前有累计）
            if (assistantText && !toolSegments.has(event.callId)) {
              const assistantSegment = createMessageSegment({
                sessionId,
                seq: streamingAssistantSeq,
                role: "assistant",
                kind: "text",
                content: assistantText,
              });
              emit("message", {
                type: "assistant_segment",
                seq: assistantSegment.seq,
                chunkIndex: 0,
                content: assistantSegment.payload.content,
              });
              assistantText = "";
            }

            const callSeq = reserveSeq();
            const resultSeq = reserveSeq();
            toolSegments.set(event.callId, { callSeq, resultSeq });

            const rawInput = event.input as Record<string, unknown>;
            const rawQuery =
              event.toolName === WEB_SEARCH_TOOL_NAME && typeof rawInput.query === "string"
                ? (rawInput.query as string)
                : "";
            const rawKeywords =
              event.toolName === AMAP_POI_TOOL_NAME && typeof rawInput.keywords === "string"
                ? (rawInput.keywords as string)
                : "";
            const rawAmapCity =
              event.toolName === AMAP_POI_TOOL_NAME && typeof rawInput.city === "string"
                ? (rawInput.city as string)
                : "";
            const tripCall = tripPlanToolCallSummary(event.toolName);
            const callSummary =
              tripCall ??
              (event.toolName === WEB_SEARCH_TOOL_NAME
                ? `联网搜索${rawQuery ? `：${rawQuery.slice(0, 60)}` : ""}`
                : event.toolName === AMAP_POI_TOOL_NAME
                  ? `高德 POI：${rawKeywords.slice(0, 40)}${rawAmapCity ? `（${rawAmapCity}）` : ""}`
                  : `调用 ${event.toolName}`);

            createMessageSegment({
              sessionId,
              seq: callSeq,
              role: "assistant",
              kind: "tool_call",
              toolName: event.toolName,
              toolCallId: event.callId,
              payload: { input: event.input, callSummary },
            });

            emit("message", {
              type: "tool_call",
              seq: callSeq,
              chunkIndex: 0,
              toolCallId: event.callId,
              toolName: event.toolName,
              summary: callSummary,
            });
          } else if (event.type === "tool_call_completed") {
            const segInfo = toolSegments.get(event.callId);
            const resultSeq = segInfo?.resultSeq ?? reserveSeq();

            const payload = event.resultPayload as
              | { results?: Array<unknown>; pois?: Array<unknown>; error?: string }
              | null
              | undefined;
            const searchHitCount = Array.isArray(payload?.results)
              ? payload.results.length
              : 0;
            const amapHitCount = Array.isArray(payload?.pois)
              ? payload.pois.length
              : 0;
            const tripResult = tripPlanToolResultSummary(event.toolName);
            const resultSummary =
              tripResult ??
              (event.toolName === WEB_SEARCH_TOOL_NAME
                ? payload?.error
                  ? `联网搜索失败：${payload.error}`
                  : `联网搜索完成，${searchHitCount} 条结果`
                : event.toolName === AMAP_POI_TOOL_NAME
                  ? payload?.error
                    ? `高德 POI 失败：${payload.error}`
                    : `高德 POI 完成，${amapHitCount} 条结果`
                  : `${event.toolName} 已完成`);

            createMessageSegment({
              sessionId,
              seq: resultSeq,
              role: "tool",
              kind: "tool_result",
              toolName: event.toolName,
              toolCallId: event.callId,
              content: event.resultText,
              payload: {
                ...(payload && typeof payload === "object" ? payload : {}),
                resultSummary,
              },
            });

            emit("message", {
              type: "tool_result",
              seq: resultSeq,
              chunkIndex: 0,
              toolCallId: event.callId,
              toolName: event.toolName,
              summary: resultSummary,
            });
            streamingAssistantSeq = reserveSeq();
          } else if (event.type === "tool_call_failed") {
            const segInfo = toolSegments.get(event.callId);
            const resultSeq = segInfo?.resultSeq ?? reserveSeq();

            const failSummary = `工具失败：${event.error}`;
            createMessageSegment({
              sessionId,
              seq: resultSeq,
              role: "tool",
              kind: "tool_result",
              toolName: event.toolName,
              toolCallId: event.callId,
              content: `Tool execution failed: ${event.error}`,
              payload: { error: event.error, resultSummary: failSummary },
            });

            emit("message", {
              type: "tool_result",
              seq: resultSeq,
              chunkIndex: 0,
              toolCallId: event.callId,
              toolName: event.toolName,
              summary: failSummary,
            });
            streamingAssistantSeq = reserveSeq();
          }
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        emitError(
          reserveSeq(),
          reason === "LLM_NOT_CONFIGURED"
            ? "尚未配置 LLM，无法生成方案。请在 /settings 填写 API Key 后重试。"
            : `LLM 调用失败：${reason}`,
        );
        return;
      }

      // 收尾：如果最后还有未固化的 assistant 文本（通常是 tool 后的总结），写盘
      if (assistantText) {
        const assistantSegment = createMessageSegment({
          sessionId,
          seq: streamingAssistantSeq,
          role: "assistant",
          kind: "text",
          content: assistantText,
        });
        emit("message", {
          type: "assistant_segment",
          seq: assistantSegment.seq,
          chunkIndex: 0,
          content: assistantSegment.payload.content,
        });
      }

      emit("message", {
        type: "done",
        seq: reserveSeq(),
        chunkIndex: 0,
        planId: lastPlanId ?? undefined,
      });
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    },
  });
}
