export type StreamStatus = "pending" | "streaming" | "completed" | "aborted" | "error";

export type SegmentType =
  | "user"
  | "assistant_text_segment"
  | "assistant_tool_call_segment"
  | "tool_result_segment"
  | "system_event";

export type MessageRole = "user" | "assistant" | "tool" | "system";

export type JsonlMessage = {
  id: string;
  sessionId: string;
  turnId?: string;
  seq: number;
  role: MessageRole;
  segmentType: SegmentType;
  payload: Record<string, unknown>;
  streamStatus?: StreamStatus;
  createdAt: string;
};

export type ConversationSession = {
  id: string;
  title: string;
  status: string;
  jsonlPath: string;
  messageCount: number;
  currentTurnId: string | null;
  lastMessageAt: string | null;
  createdAt: string;
};

export type TripPlan = {
  id: string;
  sessionId: string;
  title: string;
  destination: string;
  summary: {
    days: number;
    budget: string;
    style: string;
    highlights: string[];
  };
  createdAt: string;
  updatedAt: string;
};
