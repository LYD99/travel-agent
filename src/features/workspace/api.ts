import type {
  ChatMessage,
  ConversationSession,
  EditableStopDraft,
  PoiApplyPayload,
  PoiSearchHit,
  SendMessageResult,
  StreamEvent,
  TrafficProfile,
} from "@/features/workspace/types";

type SendPayload = {
  sessionId: string;
  content: string;
};

type ReorderPlanPayload = {
  planId: string;
  dayId: string;
  orderedStopIds: string[];
  coordinatesByStopId?: Record<string, { latitude: number; longitude: number }>;
  profile?: TrafficProfile;
  legProfiles?: Array<TrafficProfile | null>;
};

type MutateStopPayload = {
  planId: string;
  dayId: string;
  action: "insert" | "remove" | "update" | "move" | "apply_poi";
  targetDayId?: string;
  targetStopId?: string;
  stopId?: string;
  stop?: EditableStopDraft;
  poi?: PoiApplyPayload;
};

type BackendSession = {
  id: string;
  title: string;
  status: string;
  lastMessageAt: string | null;
  messageCount: number;
};

type BackendMessage = {
  id: string;
  seq: number;
  role: "user" | "assistant" | "tool" | "system";
  segmentType: string;
  payload: Record<string, unknown>;
};

function buildCallSummaryFromPayload(
  toolName: string | undefined,
  payload: Record<string, unknown>,
): string {
  if (typeof payload.callSummary === "string" && payload.callSummary.trim()) {
    return payload.callSummary;
  }
  const input = (payload.input as Record<string, unknown> | undefined) ?? {};
  if (toolName === "web_search" && typeof input.query === "string") {
    return `联网搜索：${input.query.slice(0, 60)}`;
  }
  if (toolName === "amap_poi_search") {
    const kw = typeof input.keywords === "string" ? input.keywords.slice(0, 40) : "";
    const city = typeof input.city === "string" ? `（${input.city}）` : "";
    return `高德 POI：${kw}${city}`;
  }
  if (toolName === "draft_trip_plan") {
    return "生成行程草稿（结构+天气）…";
  }
  if (toolName === "create_trip_plan") {
    return "一键生成行程（坐标+营业）…";
  }
  if (toolName === "enrich_trip_plan_stops") {
    return "写入地点坐标…";
  }
  if (toolName === "enrich_trip_plan_business") {
    return "写入营业信息…";
  }
  if (toolName === "compute_trip_plan_routes") {
    return "生成路线几何…";
  }
  return toolName ? `调用 ${toolName}` : "工具调用";
}

function buildResultSummaryFromPayload(
  toolName: string | undefined,
  payload: Record<string, unknown>,
): string {
  if (typeof payload.resultSummary === "string" && payload.resultSummary.trim()) {
    return payload.resultSummary;
  }
  const content = typeof payload.content === "string" ? payload.content : "";
  if (content.length > 0 && content.length <= 200) {
    return content;
  }
  if (content.length > 200) {
    return `${content.slice(0, 120)}…`;
  }
  return toolName ? `${toolName} 已完成` : "完成";
}

function mergeToolRunPair(left: ChatMessage, right: ChatMessage): ChatMessage {
  const first = left.seq <= right.seq ? left : right;
  const second = left.seq <= right.seq ? right : left;
  const failed =
    second.toolRunStatus === "error" ||
    /Tool execution failed|工具失败|失败：/i.test(second.toolResultSummary ?? "") ||
    /Tool execution failed|工具失败|失败：/i.test(second.content ?? "");
  return {
    ...second,
    id: first.id,
    seq: Math.min(left.seq, right.seq),
    role: "assistant",
    toolName: second.toolName ?? first.toolName,
    toolCallId: first.toolCallId ?? second.toolCallId,
    toolSummary: first.toolSummary ?? second.toolSummary,
    toolResultSummary: second.toolResultSummary ?? first.toolResultSummary,
    toolRunStatus: failed ? "error" : "success",
    status: failed ? "error" : "complete",
    content: "",
  };
}

function foldToolRunMessages(messages: ChatMessage[]): ChatMessage[] {
  const sorted = [...messages].sort((a, b) => a.seq - b.seq);
  const out: ChatMessage[] = [];
  const indexById = new Map<string, number>();

  for (const m of sorted) {
    if (!m.id.startsWith("tool-run-")) {
      out.push(m);
      continue;
    }
    const idx = indexById.get(m.id);
    if (idx === undefined) {
      indexById.set(m.id, out.length);
      out.push(m);
    } else {
      out[idx] = mergeToolRunPair(out[idx]!, m);
    }
  }
  return out;
}

type BackendPlan = {
  id: string;
  title: string;
  destination: string;
  summary: {
    days?: number;
    budget?: string;
    style?: string;
    highlights?: string[];
    generatedSummary?: string;
  };
  plan?: {
    travelers?: string;
    liveStatus?: string[];
    locationPlanConfirmed?: boolean;
    days?: Array<{
      id?: string;
      dayLabel?: string;
      area?: string;
      route?: string;
      estimatedCost?: string;
      weather?: {
        label?: string;
        temperature?: string;
        risk?: string;
      };
      routeMeta?: {
        profile?: TrafficProfile;
        distanceMeters?: number | null;
        durationSeconds?: number | null;
        geometry?: string | null;
        legs?: Array<{
          distanceMeters?: number;
          durationSeconds?: number;
          fromIndex?: number;
          toIndex?: number;
          profile?: TrafficProfile;
          geometry?: string | null;
        }>;
        status?: "ok" | "degraded";
        unavailableReason?: string | null;
      };
      stops?: Array<{
        id?: string;
        time?: string;
        title?: string;
        type?: "sight" | "food" | "hotel" | "transport";
        description?: string;
        status?: string;
        location?: {
          latitude?: number;
          longitude?: number;
        };
        amapPoiId?: string;
        locationGcj?: {
          latitude?: number;
          longitude?: number;
        };
        priceLabel?: string;
      }>;
    }>;
  };
};

function mapPlan(plan?: BackendPlan | null): ConversationSession["plan"] {
  const highlights = plan?.summary.highlights ?? ["等待对话生成方案"];
  const planDays = plan?.plan?.days;

  return {
    id: plan?.id ?? "plan-empty",
    title: plan?.title ?? "等待生成方案",
    destination: plan?.destination ?? "待确认目的地",
    duration: `${plan?.summary.days ?? 0} 天`,
    budget: plan?.summary.budget ?? "待估算",
    travelers: plan?.plan?.travelers ?? "待确认同行人",
    liveStatus: plan?.plan?.liveStatus ?? (plan ? ["已持久化", "可继续对话调整"] : ["尚未生成"]),
    locationPlanConfirmed: plan?.plan?.locationPlanConfirmed === true,
    days:
      planDays && planDays.length > 0
        ? planDays.map((day, index) => ({
            id: day.id ?? `day-${index + 1}`,
            dayLabel: day.dayLabel ?? `Day ${index + 1}`,
            area: day.area ?? plan?.destination ?? "待规划",
            route: day.route ?? highlights.join(" / "),
            estimatedCost: day.estimatedCost ?? plan?.summary.budget ?? "待估算",
            weather: {
              label: day.weather?.label ?? "待接入",
              temperature: day.weather?.temperature ?? "--",
              risk: day.weather?.risk ?? "待校验",
            },
            routeMeta: day.routeMeta
              ? {
                  profile: day.routeMeta.profile ?? "driving",
                  distanceMeters: day.routeMeta.distanceMeters ?? null,
                  durationSeconds: day.routeMeta.durationSeconds ?? null,
                  geometry: day.routeMeta.geometry ?? null,
                  legs:
                    day.routeMeta.legs?.map((leg) => ({
                      distanceMeters: leg.distanceMeters ?? 0,
                      durationSeconds: leg.durationSeconds ?? 0,
                      fromIndex: leg.fromIndex ?? 0,
                      toIndex: leg.toIndex ?? 0,
                      profile: leg.profile ?? day.routeMeta?.profile ?? "driving",
                      geometry: leg.geometry ?? null,
                    })) ?? [],
                  status: day.routeMeta.status ?? "degraded",
                  unavailableReason: day.routeMeta.unavailableReason ?? null,
                }
              : undefined,
            stops:
              day.stops?.map((stop, stopIndex) => ({
                id: stop.id ?? `stop-${stopIndex + 1}`,
                time: stop.time ?? `${10 + stopIndex}:00`,
                title: stop.title ?? `节点 ${stopIndex + 1}`,
                type: stop.type ?? "sight",
                description: stop.description ?? stop.title ?? "待补充描述",
                status: stop.status ?? "已生成",
                location:
                  typeof stop.location?.latitude === "number" &&
                  typeof stop.location?.longitude === "number"
                    ? {
                        latitude: stop.location.latitude,
                        longitude: stop.location.longitude,
                      }
                    : undefined,
                priceLabel:
                  typeof stop.priceLabel === "string" ? stop.priceLabel : undefined,
                amapPoiId: typeof stop.amapPoiId === "string" ? stop.amapPoiId : undefined,
                locationGcj:
                  typeof stop.locationGcj?.latitude === "number" &&
                  typeof stop.locationGcj?.longitude === "number"
                    ? {
                        latitude: stop.locationGcj.latitude,
                        longitude: stop.locationGcj.longitude,
                      }
                    : undefined,
              })) ??
              highlights.slice(0, 4).map((item, stopIndex) => ({
                id: `stop-${stopIndex + 1}`,
                time: `${10 + stopIndex}:00`,
                title: item,
                type: "sight" as const,
                description: item,
                status: "已生成",
                location: undefined,
                priceLabel: undefined,
              })),
          }))
        : [
            {
              id: "day-1",
              dayLabel: "Day 1",
              area: plan?.destination ?? "待规划",
              route: highlights.join(" / "),
              estimatedCost: plan?.summary.budget ?? "待估算",
              weather: {
                label: "待接入",
                temperature: "--",
                risk: "待校验",
              },
              routeMeta: undefined,
              stops: highlights.slice(0, 4).map((item, index) => ({
                id: `stop-${index + 1}`,
                time: `${10 + index}:00`,
                title: item,
                type: "sight",
                description: item,
                status: "已生成",
                location: undefined,
                priceLabel: undefined,
              })),
            },
          ],
  };
}

function mapMessage(message: BackendMessage): ChatMessage {
  const payload = message.payload ?? {};
  const segmentType = message.segmentType ?? "";

  if (segmentType === "assistant_tool_call_segment") {
    const toolName = typeof payload.toolName === "string" ? payload.toolName : undefined;
    const toolCallId =
      typeof payload.toolCallId === "string" && payload.toolCallId
        ? payload.toolCallId
        : `legacy-${message.id}`;
    return {
      id: `tool-run-${toolCallId}`,
      role: "assistant",
      content: "",
      seq: message.seq,
      status: "complete",
      toolName,
      toolCallId: typeof payload.toolCallId === "string" ? payload.toolCallId : undefined,
      toolSummary: buildCallSummaryFromPayload(toolName, payload),
      toolRunStatus: "running",
    };
  }

  if (segmentType === "tool_result_segment") {
    const toolName = typeof payload.toolName === "string" ? payload.toolName : undefined;
    const toolCallId =
      typeof payload.toolCallId === "string" && payload.toolCallId
        ? payload.toolCallId
        : `legacy-${message.id}`;
    const toolResultSummary = buildResultSummaryFromPayload(toolName, payload);
    const err = typeof payload.error === "string" ? payload.error : "";
    const body = typeof payload.content === "string" ? payload.content : "";
    const isFail =
      Boolean(err) || /Tool execution failed|工具失败|失败：/i.test(body) || /工具失败：/i.test(toolResultSummary);
    return {
      id: `tool-run-${toolCallId}`,
      role: "assistant",
      content: "",
      seq: message.seq,
      status: isFail ? "error" : "complete",
      toolName,
      toolCallId: typeof payload.toolCallId === "string" ? payload.toolCallId : undefined,
      toolResultSummary,
      toolRunStatus: isFail ? "error" : "success",
    };
  }

  const content =
    typeof payload.content === "string"
      ? payload.content
      : typeof payload.toolName === "string"
        ? payload.toolName
        : "";

  return {
    id: message.id,
    role: message.role === "system" ? "assistant" : message.role,
    content,
    seq: message.seq,
    status: "complete" as const,
    toolName: typeof payload.toolName === "string" ? payload.toolName : undefined,
  };
}

function mapSnapshot(snapshot: {
  session: BackendSession;
  messages: BackendMessage[];
  latestPlan: BackendPlan | null;
}): ConversationSession {
  return {
    id: snapshot.session.id,
    title: snapshot.session.title,
    subtitle:
      snapshot.latestPlan?.summary.generatedSummary ??
      `${snapshot.session.messageCount} 条消息`,
    updatedAt: snapshot.session.lastMessageAt ?? "刚刚",
    unread: 0,
    status: snapshot.session.status === "active" ? "idle" : "streaming",
    messages: foldToolRunMessages(snapshot.messages.map(mapMessage)),
    plan: mapPlan(snapshot.latestPlan),
  };
}

export async function getSessionSnapshot(sessionId: string): Promise<ConversationSession | null> {
  try {
    const response = await fetch(`/api/chat/sessions/${sessionId}`, {
      method: "GET",
      cache: "no-store",
    });

    if (!response.ok) {
      return null;
    }

    return mapSnapshot(
      (await response.json()) as {
        session: BackendSession;
        messages: BackendMessage[];
        latestPlan: BackendPlan | null;
      },
    );
  } catch {
    return null;
  }
}

export async function listSessions(): Promise<ConversationSession[]> {
  try {
    const response = await fetch("/api/chat/sessions", {
      method: "GET",
      cache: "no-store",
    });

    if (!response.ok) {
      throw new Error(`list sessions failed: ${response.status}`);
    }

    const payload = (await response.json()) as { sessions: BackendSession[] };
    const sessions = await Promise.all(
      payload.sessions.map(async (session) => {
        const snapshotResponse = await fetch(`/api/chat/sessions/${session.id}`, {
          method: "GET",
          cache: "no-store",
        });

        if (!snapshotResponse.ok) {
          return {
            id: session.id,
            title: session.title,
            subtitle: `${session.messageCount} 条消息`,
            updatedAt: session.lastMessageAt ?? "刚刚",
            unread: 0,
            status: "idle" as const,
            messages: [],
            plan: mapPlan(null),
          };
        }

        return mapSnapshot(
          (await snapshotResponse.json()) as {
            session: BackendSession;
            messages: BackendMessage[];
            latestPlan: BackendPlan | null;
          },
        );
      }),
    );

    return sessions;
  } catch {
    return [];
  }
}

export async function renameSession(
  sessionId: string,
  title: string,
): Promise<boolean> {
  try {
    const response = await fetch(`/api/chat/sessions/${sessionId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function deleteSession(sessionId: string): Promise<boolean> {
  try {
    const response = await fetch(`/api/chat/sessions/${sessionId}`, {
      method: "DELETE",
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function createSession(): Promise<ConversationSession> {
  try {
    const response = await fetch("/api/chat/sessions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });

    if (!response.ok) {
      throw new Error(`create session failed: ${response.status}`);
    }

    const payload = (await response.json()) as { session: BackendSession };
    return {
      id: payload.session.id,
      title: payload.session.title,
      subtitle: "等待输入旅行需求",
      updatedAt: payload.session.lastMessageAt ?? "刚刚",
      unread: 0,
      status: "idle",
      messages: [],
      plan: mapPlan(null),
    };
  } catch (error) {
    throw error instanceof Error ? error : new Error("create session failed");
  }
}

export async function sendMessage(
  payload: SendPayload,
): Promise<SendMessageResult> {
  try {
    const response = await fetch(
      `/api/chat/sessions/${payload.sessionId}/messages`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ content: payload.content }),
      },
    );

    if (!response.ok) {
      throw new Error(`send message failed: ${response.status}`);
    }

    const result = (await response.json()) as { streamUrl?: string };
    return result;
  } catch (error) {
    throw error instanceof Error ? error : new Error("send message failed");
  }
}

async function* streamFromSseEndpoint(url: string): AsyncGenerator<StreamEvent> {
  const response = await fetch(url, {
    method: "GET",
    headers: {
      Accept: "text/event-stream",
    },
    cache: "no-store",
  });

  if (!response.ok || !response.body) {
    throw new Error(`stream failed: ${response.status}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    buffer += decoder.decode(value, { stream: true });
    buffer = buffer.replace(/\r\n/g, "\n");
    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";

    for (const frame of frames) {
      const dataLine = frame
        .split("\n")
        .find((line) => line.startsWith("data:"));

      if (!dataLine) {
        continue;
      }

      const payload = dataLine.slice(5).trim();
      if (!payload) {
        continue;
      }

      const parsed = JSON.parse(payload) as StreamEvent;
      yield parsed;
    }
  }
}

export async function* streamConversation(
  streamUrl?: string,
): AsyncGenerator<StreamEvent> {
  if (!streamUrl) {
    yield {
      type: "error",
      seq: 0,
      chunkIndex: 0,
      message: "后端未返回流地址，无法建立实时会话。",
    };
    yield { type: "done", seq: 1, chunkIndex: 0 };
    return;
  }

  yield* streamFromSseEndpoint(streamUrl);
}

export async function reorderPlanStops(
  payload: ReorderPlanPayload,
): Promise<ConversationSession["plan"]> {
  const response = await fetch(`/api/plans/${payload.planId}/reorder`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      dayId: payload.dayId,
      stopIds: payload.orderedStopIds,
      coordinatesByStopId: payload.coordinatesByStopId,
      profile: payload.profile,
      legProfiles: payload.legProfiles,
    }),
  });

  if (!response.ok) {
    throw new Error(`reorder plan failed: ${response.status}`);
  }

  const result = (await response.json()) as { plan?: BackendPlan | null };

  if (!result.plan) {
    throw new Error("reorder plan returned empty payload");
  }

  return mapPlan(result.plan);
}

/** 确认地点后：重排顺序、划分时间并生成路网（完整流水线） */
export async function runPlanRoutePlanning(planId: string): Promise<ConversationSession["plan"]> {
  const response = await fetch(`/api/plans/${planId}/route-planning`, {
    method: "POST",
  });

  if (!response.ok) {
    throw new Error(`route planning failed: ${response.status}`);
  }

  const result = (await response.json()) as { plan?: BackendPlan | null };
  if (!result.plan) {
    throw new Error("route planning returned empty payload");
  }

  return mapPlan(result.plan);
}

/** 与 `runPlanRoutePlanning` 相同；保留旧代码对 `computePlanRoutes` 的导入 */
export const computePlanRoutes = runPlanRoutePlanning;

export async function confirmPlanLocations(planId: string): Promise<ConversationSession["plan"]> {
  const response = await fetch(`/api/plans/${planId}/confirm-locations`, {
    method: "POST",
  });

  if (!response.ok) {
    throw new Error(`confirm locations failed: ${response.status}`);
  }

  const result = (await response.json()) as { plan?: BackendPlan | null };
  if (!result.plan) {
    throw new Error("confirm locations returned empty payload");
  }

  return mapPlan(result.plan);
}

export async function reopenPlanLocations(planId: string): Promise<ConversationSession["plan"]> {
  const response = await fetch(`/api/plans/${planId}/reopen-locations`, {
    method: "POST",
  });

  if (!response.ok) {
    throw new Error(`reopen locations failed: ${response.status}`);
  }

  const result = (await response.json()) as { plan?: BackendPlan | null };
  if (!result.plan) {
    throw new Error("reopen locations returned empty payload");
  }

  return mapPlan(result.plan);
}

export async function searchMapPois(params: {
  keywords: string;
  city?: string;
  limit?: number;
}): Promise<PoiSearchHit[]> {
  const response = await fetch("/api/map/poi-search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      keywords: params.keywords,
      city: params.city,
      limit: params.limit ?? 12,
    }),
  });

  if (!response.ok) {
    const err = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error ?? `poi search failed: ${response.status}`);
  }

  const result = (await response.json()) as { pois?: PoiSearchHit[] };
  return result.pois ?? [];
}

export async function refreshStopLocation(
  planId: string,
  dayId: string,
  stopId: string,
): Promise<ConversationSession["plan"]> {
  const response = await fetch(`/api/plans/${planId}/stops/${stopId}/regeocode`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ dayId }),
  });

  if (!response.ok) {
    throw new Error(`refresh stop location failed: ${response.status}`);
  }

  const result = (await response.json()) as { plan?: BackendPlan | null };
  if (!result.plan) {
    throw new Error("refresh stop location returned empty payload");
  }

  return mapPlan(result.plan);
}

export async function refreshAllStopLocations(
  planId: string,
): Promise<ConversationSession["plan"]> {
  const response = await fetch(`/api/plans/${planId}/regeocode`, {
    method: "POST",
  });

  if (!response.ok) {
    throw new Error(`refresh all stop locations failed: ${response.status}`);
  }

  const result = (await response.json()) as { plan?: BackendPlan | null };
  if (!result.plan) {
    throw new Error("refresh all stop locations returned empty payload");
  }

  return mapPlan(result.plan);
}

export async function mutatePlanStops(
  payload: MutateStopPayload,
): Promise<ConversationSession["plan"]> {
  const response = await fetch(`/api/plans/${payload.planId}/stops`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new Error(`mutate stops failed: ${response.status}`);
  }

  const result = (await response.json()) as { plan?: BackendPlan | null };
  if (!result.plan) {
    throw new Error("mutate stops returned empty payload");
  }

  return mapPlan(result.plan);
}
