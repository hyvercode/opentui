import * as fs from "fs";
import * as path from "path";
import { getDbConfig, sqlitePathFor } from "./config";
import { cacheDir } from "../appCache";

export type DriverKind = "sqlite" | "postgres" | "mysql" | "mongo";

export interface QueryResult { rows: any[]; changes?: number }

export interface DbDriver {
  kind: DriverKind;
  init(): Promise<void>;
  close(): Promise<void>;
  /** SQL backends: run query. Mongo backend: not used. */
  query(sql: string, params?: any[]): Promise<QueryResult>;
  /** Mongo helpers (no-op/throw on SQL backends) */
  collection(name: string): any;
}

class SqliteDriver implements DbDriver {
  kind: DriverKind = "sqlite";
  private db: any = null;
  constructor(private file: string, private migrations: string[]) {}
  async init(): Promise<void> {
    if (this.db) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const BetterSqlite3 = require("better-sqlite3");
    this.db = new BetterSqlite3(this.file);
    try { this.db.pragma("journal_mode = WAL"); } catch {}
    this.db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)`);
    const has = this.db.prepare("SELECT id FROM schema_migrations WHERE id=?");
    const ins = this.db.prepare("INSERT INTO schema_migrations(id, applied_at) VALUES (?, ?)");
    for (let i = 0; i < this.migrations.length; i++) {
      const id = String(i + 1).padStart(3, "0");
      if (has.get(id)) continue;
      this.db.exec("BEGIN");
      try { this.db.exec(this.migrations[i]); ins.run(id, Date.now()); this.db.exec("COMMIT"); }
      catch (e) { try { this.db.exec("ROLLBACK"); } catch {} throw e; }
    }
  }
  async close(): Promise<void> { try { this.db?.close(); } catch {} this.db = null; }
  async query(sql: string, params: any[] = []): Promise<QueryResult> {
    if (!this.db) await this.init();
    const s = sql.trim().toLowerCase();
    const stmt = this.db.prepare(sql);
    if (s.startsWith("select") || s.startsWith("with") || s.startsWith("pragma")) {
      return { rows: stmt.all(...params) };
    }
    const info = stmt.run(...params);
    return { rows: [], changes: info?.changes ?? 0 };
  }
  collection(): any { throw new Error("Mongo collection not available for sqlite driver"); }
}

class PostgresDriver implements DbDriver {
  kind: DriverKind = "postgres";
  private pool: any = null;
  constructor(private cfg = getDbConfig(), private migrations: string[]) {}
  async init(): Promise<void> {
    if (this.pool) return;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Pool } = require("pg");
    this.pool = new Pool(this.cfg.url ? { connectionString: this.cfg.url, ssl: this.cfg.ssl ? { rejectUnauthorized: false } : undefined }
      : { host: this.cfg.host, port: Number(this.cfg.port || 5432), database: this.cfg.name, user: this.cfg.user, password: this.cfg.password, ssl: this.cfg.ssl ? { rejectUnauthorized: false } : undefined });
    await this.pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)`);
    for (let i = 0; i < this.migrations.length; i++) {
      const id = String(i + 1).padStart(3, "0");
      const r = await this.pool.query("SELECT id FROM schema_migrations WHERE id=$1", [id]);
      if (r.rows?.length) continue;
      const client = await this.pool.connect();
      try { await client.query("BEGIN"); await client.query(this.migrations[i]); await client.query("INSERT INTO schema_migrations(id, applied_at) VALUES ($1,$2)", [id, Date.now()]); await client.query("COMMIT"); }
      catch (e) { try { await client.query("ROLLBACK"); } catch {} throw e; }
      finally { client.release(); }
    }
  }
  async close(): Promise<void> { try { await this.pool?.end(); } catch {} this.pool = null; }
  private toPg(sql: string): string {
    // convert ? placeholders to $1..$n
    let i = 0; return sql.replace(/\?/g, () => `$${++i}`);
  }
  async query(sql: string, params: any[] = []): Promise<QueryResult> {
    if (!this.pool) await this.init();
    const r = await this.pool.query(this.toPg(sql), params);
    return { rows: r.rows || [], changes: r.rowCount ?? 0 };
  }
  collection(): any { throw new Error("Mongo collection not available for postgres driver"); }
}

class MysqlDriver implements DbDriver {
  kind: DriverKind = "mysql";
  private pool: any = null;
  constructor(private cfg = getDbConfig(), private migrations: string[]) {}
  async init(): Promise<void> {
    if (this.pool) return;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mysql = require("mysql2/promise");
    this.pool = mysql.createPool(this.cfg.url || {
      host: this.cfg.host, port: Number(this.cfg.port || 3306), database: this.cfg.name,
      user: this.cfg.user, password: this.cfg.password, ssl: this.cfg.ssl ? {} : undefined,
      connectionLimit: 5,
    });
    await this.pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (id VARCHAR(64) PRIMARY KEY, applied_at BIGINT NOT NULL)`);
    for (let i = 0; i < this.migrations.length; i++) {
      const id = String(i + 1).padStart(3, "0");
      const [rows] = await this.pool.query("SELECT id FROM schema_migrations WHERE id=?", [id]);
      if (Array.isArray(rows) && rows.length) continue;
      const conn = await this.pool.getConnection();
      try { await conn.beginTransaction(); await conn.query(this.migrations[i]); await conn.query("INSERT INTO schema_migrations(id, applied_at) VALUES (?,?)", [id, Date.now()]); await conn.commit(); }
      catch (e) { try { await conn.rollback(); } catch {} throw e; }
      finally { conn.release(); }
    }
    for (const sql of [
      "CREATE INDEX idx_members_workspace ON members(workspace_root)",
      "CREATE INDEX idx_invites_workspace ON invites(workspace_root)",
    ]) {
      try { await this.pool.query(sql); } catch { /* index already exists */ }
    }
  }
  async close(): Promise<void> { try { await this.pool?.end(); } catch {} this.pool = null; }
  async query(sql: string, params: any[] = []): Promise<QueryResult> {
    if (!this.pool) await this.init();
    const text = sql.replace(/\bkey\b/gi, "`key`");
    const [rows] = await this.pool.query(text, params);
    if (Array.isArray(rows)) return { rows };
    return { rows: [], changes: (rows as any)?.affectedRows ?? 0 };
  }
  collection(): any { throw new Error("Mongo collection not available for mysql driver"); }
}

class MongoDriver implements DbDriver {
  kind: DriverKind = "mongo";
  private client: any = null;
  private db: any = null;
  constructor(private cfg = getDbConfig()) {}
  async init(): Promise<void> {
    if (this.db) return;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { MongoClient } = require("mongodb");
    const url = this.cfg.url || `mongodb://${this.cfg.host}:${this.cfg.port || 27017}`;
    this.client = new MongoClient(url);
    await this.client.connect();
    this.db = this.client.db(this.cfg.name || "opentui");
    await this.db.collection("agent_manual_models").createIndex({ agent_id: 1, model: 1 }, { unique: true });
    await this.db.collection("app_settings").createIndex({ key: 1 }, { unique: true });
    await this.db.collection("members").createIndex({ workspace_root: 1, token: 1 });
    await this.db.collection("members").createIndex({ token: 1 }, { unique: true });
    await this.db.collection("invites").createIndex({ workspace_root: 1, token: 1 });
    await this.db.collection("invites").createIndex({ token: 1 }, { unique: true });
  }
  async close(): Promise<void> { try { await this.client?.close(); } catch {} this.client = null; this.db = null; }
  async query(): Promise<QueryResult> { throw new Error("SQL query not available for mongo driver"); }
  collection(name: string): any {
    if (!this.db) throw new Error("Mongo driver not initialized");
    return this.db.collection(name);
  }
}

const MYSQL_MIGRATIONS_SQL = [
`CREATE TABLE IF NOT EXISTS agent_manual_models (
  agent_id VARCHAR(255) NOT NULL, model VARCHAR(255) NOT NULL, created_at BIGINT NOT NULL, PRIMARY KEY (agent_id, model)
);`,
`CREATE TABLE IF NOT EXISTS app_settings (\`key\` VARCHAR(255) PRIMARY KEY, value TEXT NOT NULL);`,
`CREATE TABLE IF NOT EXISTS members (
  id VARCHAR(64) PRIMARY KEY, workspace_root TEXT NOT NULL, name VARCHAR(255) NOT NULL, role VARCHAR(32) NOT NULL, token VARCHAR(255) NOT NULL UNIQUE, created_at BIGINT NOT NULL
);`,
`CREATE TABLE IF NOT EXISTS invites (
  id VARCHAR(64) PRIMARY KEY, workspace_root TEXT NOT NULL, name VARCHAR(255) NOT NULL, token VARCHAR(255) NOT NULL UNIQUE,
  created_by VARCHAR(64) NOT NULL, created_at BIGINT NOT NULL, used_by VARCHAR(64) NOT NULL DEFAULT '', used_at BIGINT NOT NULL DEFAULT 0
);`,
];

const MIGRATIONS_SQL = [
`CREATE TABLE IF NOT EXISTS agent_manual_models (
  agent_id TEXT NOT NULL, model TEXT NOT NULL, created_at BIGINT NOT NULL, PRIMARY KEY (agent_id, model)
);`,
`CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
`CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, token TEXT NOT NULL UNIQUE, created_at BIGINT NOT NULL
);`,
`CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, name TEXT NOT NULL, token TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL, created_at BIGINT NOT NULL, used_by TEXT NOT NULL DEFAULT '', used_at BIGINT NOT NULL DEFAULT 0
);`,
`CREATE INDEX IF NOT EXISTS idx_members_workspace ON members(workspace_root);`,
`CREATE INDEX IF NOT EXISTS idx_invites_workspace ON invites(workspace_root);`,
];

const drivers = new Map<string, DbDriver>();

export async function getDriver(scope: "global" | "workspace", workspaceRoot?: string): Promise<DbDriver> {
  const cfg = getDbConfig();
  const key = cfg.driver === "sqlite"
    ? `${cfg.driver}:${scope}:${scope === "workspace" ? (workspaceRoot||"") : "global"}`
    : `${cfg.driver}:${cfg.url || cfg.host}:${cfg.name}:${scope}`;
  const existing = drivers.get(key);
  if (existing) { await existing.init(); return existing; }

  let driver: DbDriver;
  if (cfg.driver === "postgres") driver = new PostgresDriver(cfg, MIGRATIONS_SQL);
  else if (cfg.driver === "mysql") driver = new MysqlDriver(cfg, MYSQL_MIGRATIONS_SQL);
  else if (cfg.driver === "mongo") driver = new MongoDriver(cfg);
  else {
    const file = scope === "workspace"
      ? path.join(workspaceRoot || cacheDir(), ".opentui", "opentui.db")
      : sqlitePathFor("opentui.db");
    driver = new SqliteDriver(file, MIGRATIONS_SQL);
  }
  await driver.init();
  drivers.set(key, driver);
  return driver;
}

export async function closeAllDrivers(): Promise<void> {
  for (const d of drivers.values()) { try { await d.close(); } catch {} }
  drivers.clear();
}
