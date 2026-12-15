import * as fs from "fs";
import * as path from "path";
import { cacheDir } from "./appCache";

type SqliteDb = {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...args: unknown[]): any[];
    get(...args: unknown[]): any;
    run(...args: unknown[]): any;
  };
  close(): void;
};

let db: SqliteDb | null = null;

function getDb(): SqliteDb {
  if (db) return db;
  const dir = cacheDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "settings.db");
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const BetterSqlite3 = require("better-sqlite3");
  const conn = new BetterSqlite3(file) as SqliteDb;
  conn.exec(`
    CREATE TABLE IF NOT EXISTS agent_manual_models (
      agent_id TEXT NOT NULL,
      model TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(agent_id, model)
    );
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  db = conn;
  return conn;
}

function normAgent(agentId: string): string {
  return String(agentId || "").trim();
}

function normModel(model: string): string {
  return String(model || "").trim();
}

export function listManualModels(agentId: string): string[] {
  const agent = normAgent(agentId);
  if (!agent) return [];
  try {
    const rows = getDb().prepare(
      "SELECT model FROM agent_manual_models WHERE agent_id = ? ORDER BY created_at DESC, model ASC"
    ).all(agent) as Array<{ model: string }>;
    return rows.map(r => normModel(r.model)).filter(Boolean);
  } catch {
    return [];
  }
}

export function addManualModel(agentId: string, model: string): string[] {
  const agent = normAgent(agentId);
  const m = normModel(model);
  if (!agent || !m) return listManualModels(agentId);
  try {
    getDb().prepare(
      "INSERT OR IGNORE INTO agent_manual_models(agent_id, model, created_at) VALUES (?, ?, ?)"
    ).run(agent, m, Date.now());
  } catch { /* ignore */ }
  return listManualModels(agent);
}

export function removeManualModel(agentId: string, model: string): string[] {
  const agent = normAgent(agentId);
  const m = normModel(model);
  if (!agent || !m) return listManualModels(agentId);
  try {
    getDb().prepare(
      "DELETE FROM agent_manual_models WHERE agent_id = ? AND model = ?"
    ).run(agent, m);
  } catch { /* ignore */ }
  return listManualModels(agent);
}

export function getSetting(key: string): string | null {
  const k = String(key || "").trim();
  if (!k) return null;
  try {
    const row = getDb().prepare("SELECT value FROM app_settings WHERE key = ?").get(k) as { value?: string } | undefined;
    return typeof row?.value === "string" ? row.value : null;
  } catch {
    return null;
  }
}

export function setSetting(key: string, value: string): void {
  const k = String(key || "").trim();
  if (!k) return;
  try {
    getDb().prepare(
      "INSERT INTO app_settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(k, String(value ?? ""));
  } catch { /* ignore */ }
}

export function closeSettingsStore(): void {
  try { db?.close(); } catch { /* ignore */ }
  db = null;
}
