import fs from "node:fs";
import path from "node:path";
import { getDb } from "@/server/db/client";
import type { ConversationSession } from "@/server/db/types";
import { PLANS_DIR, SESSIONS_DIR } from "@/server/fs";
import { createId, nowIso } from "@/server/utils";
import { listMessages } from "@/server/services/message-service";
import { getPlanById, listPlans } from "@/server/services/plan-service";

function mapSession(row: Record<string, unknown>): ConversationSession {
  return {
    id: String(row.id),
    title: String(row.title),
    status: String(row.status),
    jsonlPath: String(row.jsonl_path),
    messageCount: Number(row.message_count),
    currentTurnId: row.current_turn_id ? String(row.current_turn_id) : null,
    lastMessageAt: row.last_message_at ? String(row.last_message_at) : null,
    createdAt: String(row.created_at),
  };
}

/** 未传标题时使用的默认会话名（本地时间，便于在列表中区分）。 */
function autoSessionTitle() {
  const d = new Date();
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const h = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `新会话 · ${month}月${day}日 ${h}:${min}`;
}

export function createSession(title?: string) {
  const db = getDb();
  const id = createId("sess");
  const now = nowIso();
  const jsonlPath = path.join(SESSIONS_DIR, `${id}.jsonl`);
  const resolvedTitle = title?.trim() || autoSessionTitle();

  db.prepare(
    `INSERT INTO conversation_sessions (
      id, title, status, jsonl_path, message_count, created_at
    ) VALUES (?, ?, 'active', ?, 0, ?)`
  ).run(id, resolvedTitle, jsonlPath, now);

  const row = db
    .prepare("SELECT * FROM conversation_sessions WHERE id = ?")
    .get(id) as Record<string, unknown>;

  return mapSession(row);
}

export function listSessions() {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT * FROM conversation_sessions
       ORDER BY datetime(COALESCE(last_message_at, created_at)) DESC`,
    )
    .all() as Record<string, unknown>[];

  return rows.map(mapSession);
}

export function renameSession(sessionId: string, title: string) {
  const db = getDb();
  const trimmed = title.trim();
  if (!trimmed) {
    return null;
  }

  const exists = db
    .prepare("SELECT id FROM conversation_sessions WHERE id = ?")
    .get(sessionId);
  if (!exists) {
    return null;
  }

  db.prepare(
    `UPDATE conversation_sessions SET title = ? WHERE id = ?`,
  ).run(trimmed, sessionId);

  return getSession(sessionId);
}

export function deleteSession(sessionId: string) {
  const db = getDb();
  const session = getSession(sessionId);
  if (!session) {
    return false;
  }

  const planIds = (db
    .prepare("SELECT id FROM trip_plans WHERE session_id = ?")
    .all(sessionId) as Array<{ id: string }>).map((row) => row.id);

  db.prepare("DELETE FROM trip_plans WHERE session_id = ?").run(sessionId);
  db.prepare("DELETE FROM conversation_turns WHERE session_id = ?").run(sessionId);
  db.prepare("DELETE FROM conversation_sessions WHERE id = ?").run(sessionId);

  try {
    fs.rmSync(session.jsonlPath, { force: true });
  } catch {
    // best-effort cleanup
  }

  for (const planId of planIds) {
    try {
      fs.rmSync(path.join(PLANS_DIR, planId), { recursive: true, force: true });
    } catch {
      // ignore cleanup failure
    }
  }

  return true;
}

export function getSession(sessionId: string) {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM conversation_sessions WHERE id = ?")
    .get(sessionId) as Record<string, unknown> | undefined;

  return row ? mapSession(row) : null;
}

export const getSessionById = getSession;

export function updateSessionActivity(
  sessionId: string,
  params: { messageCount?: number; currentTurnId?: string | null }
) {
  const db = getDb();
  db.prepare(
    `UPDATE conversation_sessions
     SET message_count = COALESCE(?, message_count),
         current_turn_id = ?,
         last_message_at = ?
     WHERE id = ?`
  ).run(params.messageCount ?? null, params.currentTurnId ?? null, nowIso(), sessionId);
}

export function getSessionSnapshot(sessionId: string) {
  const session = getSession(sessionId);
  if (!session) {
    return null;
  }

  const messages = listMessages(sessionId);
  const latestPlanSummary = listPlans(sessionId)[0] ?? null;
  const latestPlan = latestPlanSummary ? getPlanById(latestPlanSummary.id) : null;

  return {
    session,
    messages,
    latestPlan,
  };
}
