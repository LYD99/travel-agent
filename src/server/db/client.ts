import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { DATA_DIR, ensureDataDirs } from "@/server/fs";

declare global {
  var __travelAgentDb: DatabaseSync | undefined;
}

function resolveSqlitePath() {
  const override = process.env.SQLITE_PATH;
  if (override && override.trim().length > 0) {
    return path.isAbsolute(override) ? override : path.join(process.cwd(), override);
  }
  return path.join(DATA_DIR, "app.db");
}

function createDb() {
  ensureDataDirs();
  const dbPath = resolveSqlitePath();
  const db = new DatabaseSync(dbPath);

  db.exec(`
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS conversation_sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      jsonl_path TEXT NOT NULL,
      message_count INTEGER NOT NULL DEFAULT 0,
      current_turn_id TEXT,
      last_message_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversation_turns (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      turn_index INTEGER NOT NULL,
      stream_status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      FOREIGN KEY(session_id) REFERENCES conversation_sessions(id)
    );

    CREATE TABLE IF NOT EXISTS trip_plans (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      title TEXT NOT NULL,
      destination TEXT NOT NULL,
      summary_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(session_id) REFERENCES conversation_sessions(id)
    );
  `);

  return db;
}

export function getDb() {
  if (!globalThis.__travelAgentDb) {
    globalThis.__travelAgentDb = createDb();
  }

  return globalThis.__travelAgentDb;
}
