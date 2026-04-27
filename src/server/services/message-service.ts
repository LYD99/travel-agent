import path from "node:path";
import { getDb } from "@/server/db/client";
import type { JsonlMessage, SegmentType } from "@/server/db/types";
import { readJsonl, appendJsonl } from "@/server/jsonl";
import { getSession, updateSessionActivity } from "@/server/services/session-service";
import { createId, nowIso } from "@/server/utils";

export function listMessages(sessionId: string) {
  const session = getSession(sessionId);
  if (!session) {
    return [];
  }

  return readJsonl<JsonlMessage>(session.jsonlPath).sort((a, b) => a.seq - b.seq);
}

function nextSeq(sessionId: string) {
  const messages = listMessages(sessionId);
  return (messages.at(-1)?.seq ?? 0) + 1;
}

export const getNextMessageSeq = nextSeq;
export const listMessagesBySession = listMessages;

export function createTurn(sessionId: string) {
  const db = getDb();
  const id = createId("turn");
  const turnIndex = Number(
    (
      db
        .prepare("SELECT COUNT(*) as count FROM conversation_turns WHERE session_id = ?")
        .get(sessionId) as { count: number }
    ).count
  );

  db.prepare(
    `INSERT INTO conversation_turns (id, session_id, turn_index, stream_status, created_at)
     VALUES (?, ?, ?, 'streaming', ?)`
  ).run(id, sessionId, turnIndex + 1, nowIso());

  updateSessionActivity(sessionId, { currentTurnId: id });

  return id;
}

export function completeTurn(sessionId: string, turnId: string, status: "completed" | "aborted" | "error") {
  const db = getDb();
  db.prepare(
    `UPDATE conversation_turns
     SET stream_status = ?, completed_at = ?
     WHERE id = ?`
  ).run(status, nowIso(), turnId);

  updateSessionActivity(sessionId, { currentTurnId: null });
}

export function persistSegment(params: {
  sessionId: string;
  turnId?: string;
  role: JsonlMessage["role"];
  segmentType: SegmentType;
  payload: Record<string, unknown>;
  streamStatus?: JsonlMessage["streamStatus"];
}) {
  const session = getSession(params.sessionId);
  if (!session) {
    throw new Error("Session not found");
  }

  const message: JsonlMessage = {
    id: createId("msg"),
    sessionId: params.sessionId,
    turnId: params.turnId,
    seq: nextSeq(params.sessionId),
    role: params.role,
    segmentType: params.segmentType,
    payload: params.payload,
    streamStatus: params.streamStatus,
    createdAt: nowIso(),
  };

  appendJsonl(session.jsonlPath, message);
  updateSessionActivity(params.sessionId, { messageCount: message.seq });

  return message;
}

export function createUserMessage(sessionId: string, content: string) {
  return persistSegment({
    sessionId,
    role: "user",
    segmentType: "user",
    payload: { content },
    streamStatus: "completed",
  });
}

export function createMessageSegment(params: {
  sessionId: string;
  seq?: number;
  role: JsonlMessage["role"];
  kind: "text" | "tool_call" | "tool_result";
  content?: string | null;
  toolName?: string | null;
  toolCallId?: string | null;
  payload?: Record<string, unknown> | null;
}) {
  const segmentType =
    params.kind === "text"
      ? "assistant_text_segment"
      : params.kind === "tool_call"
        ? "assistant_tool_call_segment"
        : "tool_result_segment";

  const session = getSession(params.sessionId);
  if (!session) {
    throw new Error("Session not found");
  }

  const message: JsonlMessage = {
    id: createId("msg"),
    sessionId: params.sessionId,
    seq: params.seq ?? nextSeq(params.sessionId),
    role: params.role,
    segmentType,
    payload: {
      content: params.content ?? null,
      toolName: params.toolName ?? null,
      toolCallId: params.toolCallId ?? null,
      ...(params.payload ?? {}),
    },
    streamStatus: "completed",
    createdAt: nowIso(),
  };

  appendJsonl(session.jsonlPath, message);
  updateSessionActivity(params.sessionId, { messageCount: message.seq });

  return message;
}

export function getSessionFilePath(sessionId: string) {
  const session = getSession(sessionId);
  if (!session) {
    return path.join(process.cwd(), "data", "sessions", `${sessionId}.jsonl`);
  }

  return session.jsonlPath;
}
