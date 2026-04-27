import { getRuntimeConfig } from "@/server/config";

const TAVILY_SEARCH_URL = "https://api.tavily.com/search";
const REQUEST_TIMEOUT_MS = 15_000;

export type TavilySearchDepth = "basic" | "advanced";
export type TavilyTopic = "general" | "news";

export type TavilySearchParams = {
  query: string;
  searchDepth?: TavilySearchDepth;
  topic?: TavilyTopic;
  maxResults?: number;
  /** Restrict to these domains, e.g. ["weather.com", "mafengwo.cn"]. */
  includeDomains?: string[];
  /** Exclude these domains. */
  excludeDomains?: string[];
  /** Number of days back to include for the "news" topic. */
  days?: number;
};

export type TavilySearchResultEntry = {
  title: string;
  url: string;
  content: string;
  score: number;
  publishedDate?: string;
};

export type TavilySearchSuccess = {
  status: "ok";
  query: string;
  answer: string | null;
  results: TavilySearchResultEntry[];
  responseTimeMs: number;
};

export type TavilySearchError = {
  status: "error";
  reason: "missing_api_key" | "timeout" | "http_error" | "unknown";
  message: string;
};

export type TavilySearchResult = TavilySearchSuccess | TavilySearchError;

type TavilyApiResponse = {
  query?: string;
  answer?: string | null;
  response_time?: number;
  results?: Array<{
    title?: string;
    url?: string;
    content?: string;
    score?: number;
    published_date?: string;
  }>;
};

export function isTavilyConfigured(): boolean {
  const key = getRuntimeConfig().integrations.tavilyApiKey?.trim();
  return Boolean(key);
}

function resolveApiKey(): string | null {
  const key = getRuntimeConfig().integrations.tavilyApiKey?.trim();
  return key && key.length > 0 ? key : null;
}

function clampMaxResults(value: number | undefined) {
  if (!Number.isFinite(value)) return 5;
  const n = Math.round(value as number);
  if (n < 1) return 1;
  if (n > 10) return 10;
  return n;
}

/**
 * Call Tavily's `/search` endpoint. Returns a structured result so that the
 * caller (typically an LLM tool executor) can surface either the answer and
 * hit list to the model, or a clear "unconfigured/failed" signal.
 */
export async function tavilySearch(
  params: TavilySearchParams,
): Promise<TavilySearchResult> {
  const apiKey = resolveApiKey();
  if (!apiKey) {
    return {
      status: "error",
      reason: "missing_api_key",
      message:
        "Tavily API Key 尚未配置。请在 /settings 的『网络搜索 (Tavily)』里填入 Key，或设置环境变量 TAVILY_API_KEY。",
    };
  }

  const body: Record<string, unknown> = {
    api_key: apiKey,
    query: params.query,
    search_depth: params.searchDepth ?? "basic",
    topic: params.topic ?? "general",
    max_results: clampMaxResults(params.maxResults),
    include_answer: true,
    include_images: false,
  };
  if (params.includeDomains && params.includeDomains.length > 0) {
    body.include_domains = params.includeDomains;
  }
  if (params.excludeDomains && params.excludeDomains.length > 0) {
    body.exclude_domains = params.excludeDomains;
  }
  if (params.topic === "news" && typeof params.days === "number") {
    body.days = Math.max(1, Math.min(30, Math.round(params.days)));
  }

  try {
    const response = await fetch(TAVILY_SEARCH_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        // Newer Tavily API also accepts Bearer auth; we send both so that
        // either auth style works regardless of backend version.
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      return {
        status: "error",
        reason: "http_error",
        message: `Tavily HTTP ${response.status}: ${text.slice(0, 300) || response.statusText}`,
      };
    }

    const json = (await response.json()) as TavilyApiResponse;
    const results: TavilySearchResultEntry[] = (json.results ?? [])
      .filter((r) => typeof r.url === "string" && r.url.length > 0)
      .map((r) => ({
        title: (r.title ?? "").toString().slice(0, 240),
        url: r.url as string,
        content: (r.content ?? "").toString().slice(0, 1200),
        score: typeof r.score === "number" ? r.score : 0,
        publishedDate: r.published_date,
      }));

    return {
      status: "ok",
      query: json.query ?? params.query,
      answer: json.answer ?? null,
      results,
      responseTimeMs: Math.round((json.response_time ?? 0) * 1000),
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      return {
        status: "error",
        reason: "timeout",
        message: `Tavily 搜索超时 (>${REQUEST_TIMEOUT_MS / 1000}s)`,
      };
    }
    const reason = error instanceof Error ? error.message : String(error);
    return {
      status: "error",
      reason: "unknown",
      message: `Tavily 搜索失败：${reason}`,
    };
  }
}

/**
 * Compact the raw Tavily result into a plain-text block that can be fed back
 * into the LLM as a `tool_result`. Keeps answer, top hits, and trims content
 * so we do not blow the context window.
 */
export function formatTavilyResultForLlm(
  result: TavilySearchResult,
  params: TavilySearchParams,
): string {
  if (result.status === "error") {
    return `web_search failed: ${result.message}`;
  }

  const lines: string[] = [
    `web_search ok (query="${params.query}", depth=${params.searchDepth ?? "basic"}, results=${result.results.length}, elapsed=${result.responseTimeMs}ms)`,
  ];
  if (result.answer) {
    lines.push(`answer: ${result.answer.slice(0, 800)}`);
  }
  result.results.slice(0, 8).forEach((entry, index) => {
    const title = entry.title || "(untitled)";
    const snippet = entry.content ? entry.content.replace(/\s+/g, " ").slice(0, 400) : "";
    lines.push(
      `#${index + 1} [${title}] ${entry.url}${
        entry.publishedDate ? ` (published ${entry.publishedDate})` : ""
      }${snippet ? `\n   ${snippet}` : ""}`,
    );
  });
  return lines.join("\n");
}
