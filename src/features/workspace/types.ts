export type SessionStatus = "idle" | "streaming" | "error";

export type StreamEvent =
  | {
      type: "assistant_delta";
      seq: number;
      chunkIndex: number;
      content: string;
    }
  | {
      type: "assistant_segment";
      seq: number;
      chunkIndex: number;
      content: string;
    }
  | {
      type: "tool_call";
      seq: number;
      chunkIndex: number;
      toolCallId?: string;
      toolName: string;
      summary: string;
    }
  | {
      type: "tool_result";
      seq: number;
      chunkIndex: number;
      toolCallId?: string;
      toolName: string;
      summary: string;
    }
  | {
      type: "done";
      seq: number;
      chunkIndex: number;
    }
  | {
      type: "error";
      seq: number;
      chunkIndex: number;
      message: string;
    };

export type ChatMessageRole = "user" | "assistant" | "tool";

export type ChatMessageStatus = "complete" | "streaming" | "error";

export type ChatMessage = {
  id: string;
  role: ChatMessageRole;
  content: string;
  seq: number;
  chunkIndex?: number;
  status: ChatMessageStatus;
  toolName?: string;
  /** 同一工具调用与结果合并为一条 UI 消息时使用 */
  toolCallId?: string;
  toolSummary?: string;
  toolResultSummary?: string;
  toolRunStatus?: "running" | "success" | "error";
};

export type WeatherSummary = {
  label: string;
  temperature: string;
  risk: string;
};

export type PlanStop = {
  id: string;
  time: string;
  title: string;
  type: "sight" | "food" | "hotel" | "transport";
  description: string;
  status: string;
  location?: {
    latitude: number;
    longitude: number;
  };
  /** 高德 POI id，与存库 WGS 地理编码同源 */
  amapPoiId?: string;
  /** GCJ-02，与高德底图一致；存在时不再依赖客户端 place/text 二次检索 */
  locationGcj?: {
    latitude: number;
    longitude: number;
  };
  priceLabel?: string;
};

export type EditableStopDraft = {
  time: string;
  title: string;
  type: "sight" | "food" | "hotel" | "transport";
  description: string;
};

export type DayPlan = {
  id: string;
  dayLabel: string;
  area: string;
  route: string;
  estimatedCost: string;
  weather: WeatherSummary;
  stops: PlanStop[];
  routeMeta?: {
    profile: TrafficProfile;
    distanceMeters: number | null;
    durationSeconds: number | null;
    geometry: string | null;
    legs: Array<{
      distanceMeters: number;
      durationSeconds: number;
      fromIndex: number;
      toIndex: number;
      profile?: TrafficProfile;
      geometry?: string | null;
    }>;
    status: "ok" | "degraded";
    unavailableReason: string | null;
  };
};

export type TrafficProfile =
  | "driving"
  | "walking"
  | "cycling"
  | "bus"
  | "rail"
  | "metro"
  | "flight";

/** 高德 POI 搜索命中（WGS 存库坐标 + 可选 GCJ 叠标） */
export type PoiSearchHit = {
  id: string;
  name: string;
  address?: string;
  latitude: number;
  longitude: number;
  locationGcj?: { latitude: number; longitude: number };
};

/** apply_poi 写入 payload */
export type PoiApplyPayload = {
  name: string;
  latitude: number;
  longitude: number;
  amapPoiId?: string;
  locationGcj?: { latitude: number; longitude: number };
  type?: PlanStop["type"];
  description?: string;
};

export type PlanSummary = {
  id: string;
  title: string;
  destination: string;
  duration: string;
  budget: string;
  travelers: string;
  liveStatus: string[];
  /** 为 true 表示用户已确认地点清单，可执行路线规划流水线 */
  locationPlanConfirmed: boolean;
  days: DayPlan[];
};

export type ConversationSession = {
  id: string;
  title: string;
  subtitle: string;
  updatedAt: string;
  unread: number;
  status: SessionStatus;
  messages: ChatMessage[];
  plan: PlanSummary;
};

export type SendMessageResult = {
  streamUrl?: string;
};
