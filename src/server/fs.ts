import { mkdirSync } from "node:fs";
import path from "node:path";

export const ROOT_DIR = process.cwd();

function resolveDataRoot() {
  const override = process.env.STORAGE_ROOT_DIR;
  if (override && override.trim().length > 0) {
    return path.isAbsolute(override) ? override : path.join(ROOT_DIR, override);
  }
  return path.join(ROOT_DIR, "data");
}

export const DATA_DIR = resolveDataRoot();
export const SESSIONS_DIR = path.join(DATA_DIR, "sessions");
export const PLANS_DIR = path.join(DATA_DIR, "plans");

export function ensureDataDirs() {
  mkdirSync(DATA_DIR, { recursive: true });
  mkdirSync(SESSIONS_DIR, { recursive: true });
  mkdirSync(PLANS_DIR, { recursive: true });
}
