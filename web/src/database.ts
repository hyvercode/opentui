/**
 * OpenTUI Database — connection manager for the workspace Database view.
 *
 * Supports PostgreSQL, MySQL/MariaDB, Microsoft SQL Server, MongoDB and
 * SQLite. Driver packages are required lazily so a missing optional driver
 * only disables that one database type instead of crashing the host.
 *
 * Connection configs are machine-local (app cache, `databases.json`, mode
 * 0600). Passwords are never sent back to the browser: the UI only sees
 * `hasPassword`. SQLite paths may be absolute or workspace-relative.
 */
import { promises as fs } from "fs";
import * as path from "path";
import { cacheDir, readJson } from "./appCache";

export type DbType = "postgres" | "mysql" | "mariadb" | "sqlserver" | "mongodb" | "sqlite";

export const DB_TYPES: DbType[] = ["postgres", "mysql", "mariadb", "sqlserver", "mongodb", "sqlite"];

const DEFAULT_PORTS: Record<DbType, number> = {
  postgres: 5432, mysql: 3306, mariadb: 3306, sqlserver: 1433, mongodb: 27017, sqlite: 0,
};

const LABELS: Record<DbType, string> = {
  postgres: "PostgreSQL", mysql: "MySQL", mariadb: "MariaDB",
  sqlserver: "SQL Server", mongodb: "MongoDB", sqlite: "SQLite",
};

const STORE_FILE = "databases.json";
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 2000;
const CONNECT_TIMEOUT = 15000;
const QUERY_TIMEOUT = 30000;

export interface DbConnection {
  id: string;
  name: string;
  type: DbType;
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  /** SQLite database file (absolute, or relative to the workspace root). */
  file: string;
  ssl: boolean;
  readOnly: boolean;
  /** Allow agents to run read-only queries through the local bridge. */
  agentAccess: boolean;
}

/** Password-free connection summary exposed to agents. */
export interface AgentDbConnection {
  id: string;
  name: string;
  type: DbType;
  label: string;
  database: string;
  readOnly: boolean;
}

/** Password-free shape sent to the browser. */
export interface DbConnectionInfo {
  id: string;
  name: string;
  type: DbType;
  label: string;
  host: string;
  port: number;
  user: string;
  database: string;
  file: string;
  ssl: boolean;
  readOnly: boolean;
  agentAccess: boolean;
  hasPassword: boolean;
  connected: boolean;
}

export interface DbColumn {
  name: string;
  type?: string;
  nullable?: boolean;
  primary?: boolean;
}

export interface DbObject {
  name: string;
  schema?: string;
  /** Database (catalog) this object lives in — enables cross-database browsing. */
  catalog?: string;
  kind: "table" | "view" | "collection";
  columns?: DbColumn[];
}

/** A database (catalog) available on the server. */
export interface DbCatalog {
  name: string;
  /** The catalog the live connection is currently attached to. */
  current?: boolean;
  /** Engine-provided database (information_schema, mysql, admin, …). */
  system?: boolean;
}

export interface DbSchema {
  objects: DbObject[];
  serverVersion?: string;
  database?: string;
  databases?: DbCatalog[];
}

export interface DbQueryResult {
  columns: string[];
  rows: unknown[][];
  rowCount: number;
  elapsedMs: number;
  truncated: boolean;
  message?: string;
}

export class DbError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DbError";
  }
}

const uid = (): string => `db_${Math.random().toString(36).slice(2, 9)}${Date.now().toString(36).slice(-3)}`;
const errorMessage = (err: unknown): string => err instanceof Error ? err.message : String(err);

function asType(value: unknown): DbType {
  const type = String(value ?? "").toLowerCase();
  if ((DB_TYPES as string[]).includes(type)) return type as DbType;
  throw new DbError(`Unsupported database type: ${value}. Supported: ${DB_TYPES.join(", ")}.`);
}

function str(value: unknown, max = 512): string {
  return String(value ?? "").trim().slice(0, max);
}

function num(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function normalize(input: Record<string, unknown>, existing?: DbConnection): DbConnection {
  const type = asType(input.type ?? existing?.type);
  const id = str(input.id ?? existing?.id, 80) || uid();
  // Blank password on update keeps the stored secret; blank on add means none.
  const password = input.password === undefined
    ? existing?.password ?? ""
    : str(input.password, 4096);
  const base = existing && existing.type === type ? existing : undefined;
  return {
    id,
    name: str(input.name, 200) || base?.name || `${LABELS[type]}${input.database ? " · " + str(input.database, 120) : ""}`,
    type,
    host: str(input.host, 255) || base?.host || (type === "sqlite" ? "" : "127.0.0.1"),
    port: num(input.port, base?.port ?? DEFAULT_PORTS[type]),
    user: str(input.user, 255) || base?.user || "",
    password,
    database: str(input.database, 255) || base?.database || "",
    file: str(input.file, 1024) || base?.file || "",
    ssl: input.ssl === undefined ? !!base?.ssl : input.ssl === true,
    readOnly: input.readOnly === undefined ? !!base?.readOnly : input.readOnly === true,
    agentAccess: input.agentAccess === undefined ? !!base?.agentAccess : input.agentAccess === true,
  };
}

function connectionSettingsChanged(a: DbConnection, b: DbConnection): boolean {
  return a.type !== b.type || a.host !== b.host || a.port !== b.port || a.user !== b.user
    || a.password !== b.password || a.database !== b.database || a.file !== b.file
    || a.ssl !== b.ssl || a.readOnly !== b.readOnly;
}

function sanitize(raw: unknown): DbConnection[] {
  if (!Array.isArray(raw)) return [];
  const out: DbConnection[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    try {
      const conn = normalize(item as Record<string, unknown>);
      if (conn.type === "sqlite" && !conn.file) continue;
      out.push(conn);
    } catch { /* skip corrupt entries */ }
  }
  return out;
}

/** Converts driver values into JSON-safe primitives for the browser. */
export function jsonSafe(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number" || typeof value === "string" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return "0x" + value.toString("hex");
  if (value instanceof Uint8Array) return "0x" + Buffer.from(value).toString("hex");
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (typeof value === "object") {
    // MongoDB ObjectId and similar BSON scalars expose toHexString/decimal128.
    const any = value as Record<string, unknown> & { toHexString?: () => string; toString?: () => string };
    if (typeof any.toHexString === "function") return any.toHexString();
    if (typeof any.toNumber === "function" && (value as { _bsontype?: string })._bsontype === "Long") {
      try { return (any as unknown as { toNumber: () => number }).toNumber(); } catch { /* fall through */ }
    }
    const obj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) obj[k] = jsonSafe(v);
    return obj;
  }
  return String(value);
}

function objectsToRows(records: unknown[], limit: number): { columns: string[]; rows: unknown[][]; truncated: boolean } {
  const columns: string[] = [];
  const seen = new Set<string>();
  for (const rec of records) {
    if (!rec || typeof rec !== "object") continue;
    for (const key of Object.keys(rec)) {
      if (!seen.has(key)) { seen.add(key); columns.push(key); }
    }
  }
  const truncated = records.length > limit;
  const slice = truncated ? records.slice(0, limit) : records;
  const rows = slice.map((rec) => {
    if (!rec || typeof rec !== "object") return [jsonSafe(rec)];
    const obj = rec as Record<string, unknown>;
    return columns.map((c) => jsonSafe(obj[c]));
  });
  return { columns, rows, truncated };
}

function sqliteFile(config: DbConnection, root: string | null): string {
  const raw = config.file || config.database;
  if (!raw) throw new DbError("SQLite needs a database file path.");
  if (path.isAbsolute(raw)) return raw;
  if (!root) throw new DbError("Open a workspace first, or use an absolute SQLite path.");
  const resolved = path.resolve(root, raw);
  return resolved;
}

interface LiveConnection {
  type: DbType;
  client: any;
  config: DbConnection;
  close: () => Promise<void>;
}

export class DatabaseManager {
  private configs: DbConnection[] = [];
  private live = new Map<string, LiveConnection>();
  private agentCache: AgentDbConnection[] = [];
  private loaded = false;
  private saveChain: Promise<void> = Promise.resolve();

  constructor(private readonly workspaceRoot: () => string | null) {}

  private storePath(): string {
    return path.join(cacheDir(), STORE_FILE);
  }

  private refreshAgentCache(): void {
    this.agentCache = this.configs.filter((c) => c.agentAccess).map((c) => ({
      id: c.id, name: c.name, type: c.type, label: LABELS[c.type],
      database: c.database, readOnly: c.readOnly,
    }));
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.configs = sanitize(await readJson<unknown>(STORE_FILE, []));
    this.loaded = true;
    this.refreshAgentCache();
  }

  private async persist(): Promise<void> {
    const run = this.saveChain.then(async () => {
      const dir = cacheDir();
      await fs.mkdir(dir, { recursive: true });
      const target = this.storePath();
      const tmp = path.join(dir, `.${STORE_FILE}-${process.pid}-${Date.now()}.tmp`);
      await fs.writeFile(tmp, JSON.stringify(this.configs, null, 2), { mode: 0o600 });
      await fs.rename(tmp, target);
      try { await fs.chmod(target, 0o600); } catch { /* best effort on exotic FS */ }
    });
    this.saveChain = run.catch(() => {});
    await run;
  }

  private info(config: DbConnection): DbConnectionInfo {
    return {
      id: config.id, name: config.name, type: config.type, label: LABELS[config.type],
      host: config.host, port: config.port, user: config.user, database: config.database,
      file: config.file, ssl: config.ssl, readOnly: config.readOnly,
      agentAccess: config.agentAccess,
      hasPassword: !!config.password, connected: this.live.has(config.id),
    };
  }

  async list(): Promise<DbConnectionInfo[]> {
    await this.ensureLoaded();
    this.refreshAgentCache();
    return this.configs.map((c) => this.info(c));
  }

  async upsert(input: Record<string, unknown>): Promise<DbConnectionInfo> {
    await this.ensureLoaded();
    const id = str(input.id, 80);
    const existing = id ? this.configs.find((c) => c.id === id) : undefined;
    const config = normalize(input, existing);
    if (config.type === "sqlite" && !config.file) {
      throw new DbError("SQLite needs a database file path.");
    }
    if (existing) {
      const i = this.configs.findIndex((c) => c.id === existing.id);
      this.configs[i] = config;
      // Any change that affects how the database is reached (or how writes are
      // allowed) drops the live handle so the next dbConnect reopens with it.
      if (connectionSettingsChanged(existing, config)) {
        await this.disconnect(config.id);
      }
    } else {
      if (this.configs.some((c) => c.id === config.id)) config.id = uid();
      this.configs.push(config);
    }
    await this.persist();
    this.refreshAgentCache();
    return this.info(config);
  }

  async remove(id: string): Promise<DbConnectionInfo[]> {
    await this.ensureLoaded();
    await this.disconnect(id);
    this.configs = this.configs.filter((c) => c.id !== id);
    await this.persist();
    this.refreshAgentCache();
    return this.list();
  }

  /** Resolves a config by id, or treats the object itself as a draft config. */
  private async resolve(target: string | Record<string, unknown>): Promise<DbConnection> {
    await this.ensureLoaded();
    if (typeof target === "string") {
      const found = this.configs.find((c) => c.id === target);
      if (!found) throw new DbError("Unknown database connection.");
      return found;
    }
    const id = str(target.id, 80);
    const existing = id ? this.configs.find((c) => c.id === id) : undefined;
    return normalize(target, existing);
  }

  private async openLive(config: DbConnection): Promise<LiveConnection> {
    const root = this.workspaceRoot();
    switch (config.type) {
      case "postgres": return this.connectPostgres(config);
      case "mysql":
      case "mariadb": return this.connectMysql(config);
      case "sqlserver": return this.connectSqlServer(config);
      case "mongodb": return this.connectMongo(config);
      case "sqlite": return this.connectSqlite(config, sqliteFile(config, root));
      default: throw new DbError(`Unsupported database type: ${config.type}.`);
    }
  }

  private async connectLive(config: DbConnection): Promise<LiveConnection> {
    const cached = this.live.get(config.id);
    if (cached) return cached;
    const conn = await this.openLive(config);
    this.live.set(config.id, conn);
    return conn;
  }

  async test(target: string | Record<string, unknown>): Promise<{ ok: boolean; message: string; serverVersion?: string }> {
    let config: DbConnection | null = null;
    let temp: LiveConnection | null = null;
    try {
      config = await this.resolve(target);
      // Probe with a throwaway id so testing never disturbs an open connection.
      const probe: DbConnection = { ...config, id: `__test_${uid()}` };
      temp = await this.connectLive(probe);
      const schema = await this.readSchema(temp, 0);
      return { ok: true, message: `Connected to ${LABELS[config.type]}.`, serverVersion: schema.serverVersion };
    } catch (err) {
      return { ok: false, message: errorMessage(err) };
    } finally {
      if (temp) {
        this.live.delete(temp.config.id);
        await temp.close().catch(() => {});
      }
    }
  }

  async connect(id: string): Promise<DbSchema & { id: string; connection: DbConnectionInfo }> {
    const config = await this.resolve(id);
    const live = await this.connectLive(config);
    const schema = await this.readSchema(live);
    return { id: config.id, connection: this.info(config), ...schema };
  }

  async disconnect(id: string): Promise<void> {
    // Also drops per-catalog child connections (Postgres `id\0catalog`
    // handles) so a removed connection leaves no reachable live handle.
    const doomed: LiveConnection[] = [];
    for (const key of [...this.live.keys()]) {
      if (key !== id && !key.startsWith(id + "\u0000")) continue;
      const live = this.live.get(key);
      if (live) doomed.push(live);
      this.live.delete(key);
    }
    await Promise.all(doomed.map((live) => live.close().catch(() => {})));
  }

  /**
   * Objects of one database (catalog) for the DBeaver-style tree. Returns
   * `null` when the driver must be re-attached to browse other databases
   * (Postgres, MySQL, SQLite) — the UI then keeps its cached rows.
   */
  async catalogObjects(id: string, database: string): Promise<DbSchema> {
    const base = this.live.get(id);
    if (!base) throw new DbError("Connect to the database first.");
    const name = str(database, 255);
    if (!name) throw new DbError("Database name is required.");
    const catalogs = await this.listCatalogs(base).catch(() => [] as DbCatalog[]);
    if (!catalogs.some((c) => c.name === name)) {
      throw new DbError(`Unknown database: ${name}`);
    }
    // MySQL/SQL Server/MongoDB browse other catalogs from the base connection;
    // Postgres opens a dedicated (virtual) connection per catalog.
    const live = await this.catalogLive(id, name);
    let schema: DbSchema;
    switch (base.type) {
      case "mysql":
      case "mariadb": schema = await this.schemaMysql(live, 500, name); break;
      case "sqlserver": schema = await this.schemaSqlServer(live, 500, name); break;
      case "mongodb": schema = await this.schemaMongo(live, 500, name); break;
      default: schema = await this.readSchema(live, 500); break;
    }
    for (const obj of schema.objects) obj.catalog = obj.catalog || name;
    return {
      objects: schema.objects,
      database: name,
      databases: catalogs.slice(0, 200).map((c) => ({ ...c, current: c.name === (base.config.database || "") })),
    };
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.live.values()].map((c) => c.close().catch(() => {})));
    this.live.clear();
  }

  async schema(id: string): Promise<DbSchema> {
    const live = this.live.get(id);
    if (!live) throw new DbError("Connect to the database first.");
    return this.readSchema(live);
  }

  async query(id: string, sql: string, opts: { limit?: number; catalog?: string } = {}): Promise<DbQueryResult> {
    const text = String(sql ?? "").trim();
    if (!text) throw new DbError("Query is empty.");
    if (text.length > 1024 * 1024) throw new DbError("Query is too large.");
    const base = this.live.get(id);
    if (!base) throw new DbError("Connect to the database first.");
    let live = base;
    // Queries scoped to another database are routed to a dedicated (virtual)
    // connection for that catalog — Postgres needs its own session; MySQL and
    // SQL Server run qualified names from the base connection anyway.
    const catalog = str(opts.catalog, 255);
    if (catalog && catalog !== base.config.database) {
      if (base.type === "sqlite") throw new DbError("SQLite databases are single files — add a connection per file.");
      live = await this.catalogLive(id, catalog);
    }
    const limit = Math.min(MAX_LIMIT, Math.max(1, num(opts.limit, DEFAULT_LIMIT)));
    const started = Date.now();
    const result = live.type === "mongodb"
      ? await this.queryMongo(live, text, limit)
      : await this.querySql(live, text, limit);
    result.elapsedMs = Date.now() - started;
    return result;
  }

  /** Password-free connections the user has explicitly exposed to agents. */
  agentConnections(): AgentDbConnection[] {
    return this.agentCache.map((c) => ({ ...c }));
  }

  /** Schema for an agent-enabled connection; connects lazily if needed. */
  async agentSchema(id: string): Promise<DbSchema> {
    await this.ensureLoaded();
    const config = this.configs.find((c) => c.id === id);
    if (!config) throw new DbError("Unknown database connection.");
    if (!config.agentAccess) throw new DbError("Agent access is disabled for this connection.");
    const live = await this.connectLive(config);
    return this.readSchema(live, 200);
  }

  /**
   * Read-only query entry point for the local agent bridge. It never exposes
   * credentials and rejects writes even when the connection itself is writable.
   */
  async agentQuery(id: string, sql: string, opts: { limit?: number; catalog?: string } = {}): Promise<DbQueryResult> {
    await this.ensureLoaded();
    const config = this.configs.find((c) => c.id === id);
    if (!config) throw new DbError("Unknown database connection.");
    if (!config.agentAccess) throw new DbError("Agent access is disabled for this connection.");
    const text = String(sql ?? "").trim();
    if (!text) throw new DbError("Query is empty.");
    if (text.length > 256 * 1024) throw new DbError("Query is too large for agent access.");
    if (config.type === "mongodb") {
      assertReadOnlyMongoQuery(text);
    } else if (!isAgentReadOnlySql(text)) {
      throw new DbError("Agent access is read-only: only SELECT/WITH/EXPLAIN/SHOW/DESCRIBE/PRAGMA/VALUES queries are allowed.");
    }
    await this.connectLive(config);
    const limit = Math.min(500, Math.max(1, num(opts.limit, 100)));
    return this.query(id, text, { limit, catalog: opts.catalog });
  }

  // ── PostgreSQL ───────────────────────────────────────────────
  private async connectPostgres(config: DbConnection): Promise<LiveConnection> {
    let pg: any;
    try { pg = require("pg"); } catch { throw new DbError("PostgreSQL driver not installed. Run `npm install pg` in web/."); }
    const pool = new pg.Pool({
      host: config.host, port: config.port, user: config.user || undefined,
      password: config.password || undefined, database: config.database || undefined,
      ssl: config.ssl ? { rejectUnauthorized: false } : undefined,
      connectionTimeoutMillis: CONNECT_TIMEOUT, max: 4,
    });
    pool.on("error", () => { /* idle client errors are non-fatal for the host */ });
    await pool.query("SELECT 1");
    return { type: config.type, client: pool, config, close: async () => { await pool.end(); } };
  }

  private async connectMysql(config: DbConnection): Promise<LiveConnection> {
    let mysql: any;
    try { mysql = require("mysql2/promise"); } catch { throw new DbError("MySQL driver not installed. Run `npm install mysql2` in web/."); }
    const pool = mysql.createPool({
      host: config.host, port: config.port, user: config.user || undefined,
      password: config.password || undefined, database: config.database || undefined,
      ssl: config.ssl ? {} : undefined, connectTimeout: CONNECT_TIMEOUT,
      connectionLimit: 4, waitForConnections: true, multipleStatements: false,
    });
    await pool.query("SELECT 1");
    return { type: config.type, client: pool, config, close: async () => { await pool.end(); } };
  }

  private async connectSqlServer(config: DbConnection): Promise<LiveConnection> {
    let mssql: any;
    try { mssql = require("mssql"); } catch { throw new DbError("SQL Server driver not installed. Run `npm install mssql` in web/."); }
    const pool = new mssql.ConnectionPool({
      server: config.host, port: config.port, user: config.user || undefined,
      password: config.password || undefined, database: config.database || undefined,
      options: { encrypt: config.ssl, trustServerCertificate: true },
      connectionTimeout: CONNECT_TIMEOUT, requestTimeout: QUERY_TIMEOUT, pool: { max: 4, min: 0 },
    });
    await pool.connect();
    return { type: config.type, client: pool, config, close: async () => { await pool.close(); } };
  }

  private async connectMongo(config: DbConnection): Promise<LiveConnection> {
    let mongodb: any;
    try { mongodb = require("mongodb"); } catch { throw new DbError("MongoDB driver not installed. Run `npm install mongodb` in web/."); }
    const auth = config.user
      ? `${encodeURIComponent(config.user)}:${encodeURIComponent(config.password)}@`
      : "";
    const params = config.ssl ? "?tls=true&tlsAllowInvalidCertificates=true" : "";
    const url = `mongodb://${auth}${config.host}:${config.port}/${encodeURIComponent(config.database)}${params}`;
    const client = new mongodb.MongoClient(url, { serverSelectionTimeoutMS: CONNECT_TIMEOUT });
    await client.connect();
    await client.db(config.database || "test").command({ ping: 1 });
    return {
      type: config.type, client, config,
      close: async () => { await client.close(); },
    };
  }

  private connectSqlite(config: DbConnection, file: string): LiveConnection {
    let Database: any;
    try { Database = require("better-sqlite3"); } catch { throw new DbError("SQLite driver not installed. Run `npm install better-sqlite3` in web/."); }
    const db = new Database(file, { readonly: config.readOnly, fileMustExist: false });
    db.pragma("busy_timeout = 5000");
    return { type: config.type, client: db, config, close: async () => { db.close(); } };
  }

  // ── Schema introspection ─────────────────────────────────────
  private async readSchema(live: LiveConnection, columnLimit = 500): Promise<DbSchema> {
    let schema: DbSchema;
    try {
      switch (live.type) {
        case "postgres": schema = await this.schemaPostgres(live, columnLimit); break;
        case "mysql":
        case "mariadb": schema = await this.schemaMysql(live, columnLimit); break;
        case "sqlserver": schema = await this.schemaSqlServer(live, columnLimit); break;
        case "sqlite": schema = this.schemaSqlite(live, columnLimit); break;
        case "mongodb": schema = await this.schemaMongo(live, columnLimit); break;
        default: throw new DbError(`Unsupported database type: ${live.type}.`);
      }
    } catch (err) {
      throw new DbError(`Could not read schema: ${errorMessage(err)}`);
    }
    // Objects live in the connected catalog unless the driver can browse
    // across databases (SQL Server, MongoDB).
    if (schema.database && !this.supportsCrossCatalog(live.type)) {
      for (const obj of schema.objects) if (!obj.catalog) obj.catalog = schema.database;
    }
    schema.databases = await this.listCatalogs(live)
      .then((list) => list.slice(0, 200).map((c) => ({ ...c, current: c.name === schema.database })))
      .catch(() => []);
    return schema;
  }

  /** Every database (catalog) exposed by the server, as shown in the tree. */
  private async listCatalogs(live: LiveConnection): Promise<DbCatalog[]> {
    switch (live.type) {
      case "postgres": {
        const res = await live.client.query(
          "SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY datname",
        );
        return res.rows
          .map((r: any) => String(r.datname))
          .filter(Boolean)
          .map((name: string) => ({ name, system: name === "postgres" }));
      }
      case "mysql":
      case "mariadb": {
        const [rows] = await live.client.query("SHOW DATABASES");
        const system = new Set(["information_schema", "mysql", "performance_schema", "sys"]);
        return (rows as Array<Record<string, unknown>>)
          .map((row) => ({ name: String(Object.values(row)[0] ?? ""), system: system.has(String(Object.values(row)[0] ?? "")) }))
          .filter((c) => !!c.name);
      }
      case "sqlserver": {
        const res = await live.client.request().query("SELECT name FROM sys.databases ORDER BY name");
        const system = new Set(["master", "tempdb", "model", "msdb"]);
        return (res.recordset || [])
          .map((r: any) => ({ name: String(r.name), system: system.has(String(r.name)) }))
          .filter((c: DbCatalog) => !!c.name);
      }
      case "mongodb": {
        const res = await live.client.db("admin").command({ listDatabases: 1 });
        const system = new Set(["admin", "local", "config"]);
        return (res.databases || [])
          .map((d: any) => ({ name: String(d.name), system: system.has(String(d.name)) }))
          .filter((c: DbCatalog) => !!c.name);
      }
      case "sqlite": {
        const name = path.basename(live.config.file || live.config.database || "database.db");
        return [{ name, current: true }];
      }
      default:
        return [];
    }
  }

  private async schemaPostgres(live: LiveConnection, columnLimit: number): Promise<DbSchema> {
    const pool = live.client;
    const info = await pool.query(
      "SELECT current_database() AS db, current_setting('server_version') AS v",
    ).catch(() => null);
    const tables = await pool.query(
      `SELECT table_schema, table_name, table_type
         FROM information_schema.tables
        WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
        ORDER BY table_schema, table_name`,
    );
    const columns = await pool.query(
      `SELECT c.table_schema, c.table_name, c.column_name, c.data_type, c.is_nullable,
              EXISTS (
                SELECT 1 FROM information_schema.table_constraints tc
                  JOIN information_schema.key_column_usage kcu
                    ON tc.constraint_name = kcu.constraint_name
                   AND tc.table_schema = kcu.table_schema
                 WHERE tc.constraint_type = 'PRIMARY KEY'
                   AND tc.table_schema = c.table_schema
                   AND tc.table_name = c.table_name
                   AND kcu.column_name = c.column_name
              ) AS is_primary
         FROM information_schema.columns c
        WHERE c.table_schema NOT IN ('pg_catalog', 'information_schema')
        ORDER BY c.table_schema, c.table_name, c.ordinal_position`,
    );
    return {
      objects: this.mergeColumns(tables.rows, columns.rows, (r: any) => ({
        name: r.column_name, type: r.data_type, nullable: r.is_nullable === "YES", primary: r.is_primary === true || r.is_primary === "t",
      }), columnLimit),
      serverVersion: info?.rows?.[0]?.v ? `PostgreSQL ${info.rows[0].v}` : "PostgreSQL",
      database: info?.rows?.[0]?.db || live.config.database || "",
    };
  }

  private async schemaMysql(live: LiveConnection, columnLimit: number, catalog?: string): Promise<DbSchema> {
    const pool = live.client;
    const info = await pool.query("SELECT VERSION() AS v, DATABASE() AS db").catch(() => null);
    // information_schema spans every database, so a catalog filter enables
    // cross-database browsing from one connection.
    const scope = catalog
      ? { name: catalog, quoted: "`" + catalog.replace(/`/g, "``") + "`" }
      : null;
    const where = scope ? "table_schema = ?" : "table_schema = DATABASE()";
    const args: string[] = scope ? [scope.name] : [];
    const [tables] = await pool.query(
      `SELECT table_schema, table_name, table_type
         FROM information_schema.tables
        WHERE ${where}
        ORDER BY table_name`,
      args,
    );
    const [columns] = await pool.query(
      `SELECT table_schema, table_name, column_name, column_type, is_nullable, column_key
         FROM information_schema.columns
        WHERE ${where}
        ORDER BY table_name, ordinal_position`,
      args,
    );
    return {
      objects: this.mergeColumns(tables, columns, (r: any) => ({
        name: r.column_name, type: r.column_type, nullable: r.is_nullable === "YES", primary: r.column_key === "PRI",
      }), columnLimit, scope ? scope.name : undefined),
      serverVersion: info?.[0]?.v ? `${LABELS[live.type]} ${info[0].v}` : LABELS[live.type],
      database: info?.[0]?.db || live.config.database || "",
    };
  }

  /** True when the driver can browse objects in any database without reconnecting. */
  private supportsCrossCatalog(type: DbType): boolean {
    return type === "sqlserver" || type === "mongodb" || type === "mysql" || type === "mariadb";
  }

  /**
   * The connection used to browse one catalog. SQL Server / MongoDB / MySQL
   * reuse the base connection; Postgres gets a dedicated virtual connection
   * keyed `id\u0000catalog` (its config keeps the catalog's database name).
   */
  private async catalogLive(id: string, catalog: string): Promise<LiveConnection> {
    const base = this.live.get(id);
    if (!base) throw new DbError("Connect to the database first.");
    if (this.supportsCrossCatalog(base.type)) return base;
    // The base connection is already attached to this catalog (SQLite single
    // file, or a Postgres connection opened for that exact database).
    if (base.type === "sqlite" || base.config.database === catalog) return base;
    const key = id + "\u0000" + catalog;
    const existing = this.live.get(key);
    if (existing) return existing;
    const next = await this.openLive({ ...base.config, database: catalog, id: key });
    this.live.set(key, next);
    return next;
  }

  private async schemaSqlServer(live: LiveConnection, columnLimit: number, catalog?: string): Promise<DbSchema> {
    const pool = live.client;
    const info = await pool.request().query("SELECT @@VERSION AS v, DB_NAME() AS db").catch(() => null);
    // Quoting `[db].INFORMATION_SCHEMA.TABLES` allows cross-database browsing.
    const target = catalog ? "[" + catalog.replace(/]/g, "]]") + "]." : "";
    const tables = await pool.request().query(
      `SELECT TABLE_CATALOG, TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE
         FROM ${target}INFORMATION_SCHEMA.TABLES
        WHERE TABLE_SCHEMA NOT IN ('INFORMATION_SCHEMA', 'sys', 'guest')
          AND TABLE_NAME NOT IN ('sysdiagrams')
        ORDER BY TABLE_SCHEMA, TABLE_NAME`,
    );
    const columns = await pool.request().query(
      `SELECT TABLE_CATALOG, TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, IS_NULLABLE
         FROM ${target}INFORMATION_SCHEMA.COLUMNS
        ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`,
    );
    return {
      objects: this.mergeColumns(tables.recordset || [], columns.recordset || [], (r: any) => ({
        name: r.COLUMN_NAME, type: r.DATA_TYPE, nullable: r.IS_NULLABLE === "YES",
      }), columnLimit, catalog),
      serverVersion: info?.recordset?.[0]?.v ? String(info.recordset[0].v).split("\n")[0] : "SQL Server",
      database: catalog || info?.recordset?.[0]?.db || live.config.database || "",
    };
  }

  private schemaSqlite(live: LiveConnection, columnLimit: number): DbSchema {
    const db = live.client;
    const version = db.prepare("SELECT sqlite_version() AS v").get();
    const file = live.config.file || live.config.database || "database.db";
    const rows = db.prepare(
      `SELECT name, type FROM sqlite_master
        WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'
        ORDER BY name`,
    ).all() as Array<{ name: string; type: string }>;
    const objects: DbObject[] = [];
    for (const row of rows.slice(0, columnLimit)) {
      let columns: DbColumn[] = [];
      try {
        const info = db.prepare(`PRAGMA table_info(${quoteSqliteIdent(row.name)})`).all() as any[];
        columns = info.map((c) => ({
          name: String(c.name), type: c.type ? String(c.type) : "",
          nullable: !c.notnull, primary: Number(c.pk) > 0,
        }));
      } catch { /* views may not expose table_info */ }
      objects.push({ name: row.name, kind: row.type === "view" ? "view" : "table", columns });
    }
    return {
      objects,
      serverVersion: version?.v ? `SQLite ${version.v}` : "SQLite",
      database: path.basename(file),
    };
  }

  private async schemaMongo(live: LiveConnection, collectionLimit: number, catalog?: string): Promise<DbSchema> {
    const client = live.client;
    const name = catalog || live.config.database || "test";
    const db = client.db(name);
    const info = await client.db("admin").command({ buildInfo: 1 }).catch(() => null);
    const collections = await db.listCollections({}, { nameOnly: true }).toArray();
    const objects: DbObject[] = collections.slice(0, collectionLimit).map((c: any) => ({
      name: String(c.name), kind: "collection" as const, catalog: name,
    }));
    return {
      objects,
      serverVersion: info?.version ? `MongoDB ${info.version}` : "MongoDB",
      database: db.databaseName,
    };
  }

  private mergeColumns(
    tables: Array<Record<string, any>>,
    columns: Array<Record<string, any>>,
    map: (row: Record<string, any>) => DbColumn,
    limit: number,
    catalog?: string,
  ): DbObject[] {
    const byTable = new Map<string, DbColumn[]>();
    for (const row of columns) {
      const schema = String(row.table_schema ?? row.TABLE_SCHEMA ?? row.tableSchema ?? "");
      const table = String(row.table_name ?? row.TABLE_NAME ?? row.tableName ?? "");
      const key = schema + "\u0000" + table;
      const list = byTable.get(key) || [];
      list.push(map(row));
      byTable.set(key, list);
    }
    const seen = new Set<string>();
    const objects: DbObject[] = [];
    for (const row of tables) {
      const schema = String(row.table_schema ?? row.TABLE_SCHEMA ?? row.tableSchema ?? "");
      const name = String(row.table_name ?? row.TABLE_NAME ?? row.tableName ?? "");
      const rawKind = String(row.table_type ?? row.TABLE_TYPE ?? row.tableType ?? "");
      const key = schema + "\u0000" + name;
      if (!name || seen.has(key)) continue;
      seen.add(key);
      objects.push({
        name,
        schema: schema || undefined,
        catalog: catalog || undefined,
        kind: /view/i.test(rawKind) ? "view" : "table",
        columns: byTable.get(key) || [],
      });
      if (objects.length >= limit) break;
    }
    return objects;
  }

  // ── Query execution ──────────────────────────────────────────
  private async querySql(live: LiveConnection, sql: string, limit: number): Promise<DbQueryResult> {
    // Read-only connections get the same strict gate as the agent bridge:
    // the plain leading-keyword check alone lets SELECT … INTO, CTE writes
    // and locking reads through on a connection the user marked read-only.
    const dangerous = !live.config.readOnly ? false : !isAgentReadOnlySql(sql);
    if (dangerous) {
      throw new DbError("This connection is read-only. Only SELECT/WITH/EXPLAIN/SHOW/DESCRIBE/PRAGMA statements are allowed.");
    }
    switch (live.type) {
      case "postgres": {
        const res = await live.client.query({ text: sql, rowMode: "array" });
        const fields: string[] = (res.fields || []).map((f: any) => String(f.name));
        const all = Array.isArray(res.rows) ? res.rows : [];
        const truncated = all.length > limit;
        const rows = (truncated ? all.slice(0, limit) : all).map((row: any[]) => row.map(jsonSafe));
        return {
          columns: fields, rows, rowCount: Number(res.rowCount) || all.length,
          elapsedMs: 0, truncated,
          message: fields.length ? undefined : `Statement affected ${Number(res.rowCount) || 0} row(s).`,
        };
      }
      case "mysql":
      case "mariadb": {
        const [result, fields] = await live.client.query(sql);
        if (Array.isArray(result)) {
          const cols: string[] = (fields || []).map((f: any) => String(f.name));
          const truncated = result.length > limit;
          const slice = truncated ? result.slice(0, limit) : result;
          return {
            columns: cols,
            rows: slice.map((row: any) => cols.map((c) => jsonSafe(row[c]))),
            rowCount: result.length, elapsedMs: 0, truncated,
          };
        }
        const affected = Number(result?.affectedRows) || 0;
        return {
          columns: [], rows: [], rowCount: affected, elapsedMs: 0, truncated: false,
          message: `Statement affected ${affected} row(s).`,
        };
      }
      case "sqlserver": {
        const res = await live.client.request().query(sql);
        const recordset = Array.isArray(res.recordset) ? res.recordset : [];
        if (!recordset.length) {
          const affected = (res.rowsAffected || []).reduce((a: number, b: number) => a + b, 0);
          return {
            columns: [], rows: [], rowCount: affected, elapsedMs: 0, truncated: false,
            message: `Statement affected ${affected} row(s).`,
          };
        }
        const shaped = objectsToRows(recordset, limit);
        return { columns: shaped.columns, rows: shaped.rows, rowCount: recordset.length, elapsedMs: 0, truncated: shaped.truncated };
      }
      case "sqlite": {
        const db = live.client;
        const stmt = db.prepare(sql);
        if (stmt.reader) {
          const all = stmt.all() as any[];
          const shaped = objectsToRows(all, limit);
          return { columns: shaped.columns, rows: shaped.rows, rowCount: all.length, elapsedMs: 0, truncated: shaped.truncated };
        }
        const info = stmt.run();
        const affected = Number(info?.changes) || 0;
        return {
          columns: [], rows: [], rowCount: affected, elapsedMs: 0, truncated: false,
          message: `Statement affected ${affected} row(s).`,
        };
      }
      default:
        throw new DbError(`Unsupported database type: ${live.type}.`);
    }
  }

  private async queryMongo(live: LiveConnection, text: string, limit: number): Promise<DbQueryResult> {
    // Read-only connections reject pipelines/operators that write or run
    // server-side code ($out/$merge/$function/$accumulator/$where), exactly
    // like the agent bridge does.
    if (live.config.readOnly) assertReadOnlyMongoQuery(text);
    let spec: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected an object");
      spec = parsed as Record<string, unknown>;
    } catch {
      throw new DbError('MongoDB queries are JSON. Example: { "collection": "users", "filter": {}, "limit": 50 }');
    }
    const collection = str(spec.collection, 255);
    if (!collection) throw new DbError('MongoDB query needs a "collection" field.');
    if (/[\u0000]/.test(collection)) throw new DbError("Invalid collection name.");
    const op = String(spec.operation ?? (spec.aggregate ? "aggregate" : spec.count ? "count" : "find")).toLowerCase();
    if (live.config.readOnly && !["find", "aggregate", "count"].includes(op)) {
      throw new DbError("This connection is read-only. Only find/aggregate/count queries are allowed.");
    }
    const database = str(spec.database, 255) || live.config.database || "test";
    const coll = live.client.db(database).collection(collection);
    if (op === "aggregate") {
      const pipeline = Array.isArray(spec.aggregate) ? spec.aggregate
        : Array.isArray(spec.pipeline) ? spec.pipeline : [];
      if (!pipeline.length) throw new DbError('aggregate needs a "pipeline" array.');
      const all = await coll.aggregate(pipeline).limit(limit + 1).toArray();
      const shaped = objectsToRows(all, limit);
      return { columns: shaped.columns, rows: shaped.rows, rowCount: all.length, elapsedMs: 0, truncated: shaped.truncated };
    }
    if (op === "count") {
      const filter = (spec.filter && typeof spec.filter === "object") ? spec.filter : {};
      const n = await coll.countDocuments(filter);
      return { columns: ["count"], rows: [[n]], rowCount: 1, elapsedMs: 0, truncated: false };
    }
    if (op !== "find") throw new DbError(`Unsupported MongoDB operation: ${op}. Use find, aggregate or count.`);
    const filter = (spec.filter && typeof spec.filter === "object") ? spec.filter : {};
    const projection = (spec.projection && typeof spec.projection === "object") ? spec.projection : undefined;
    const sort = (spec.sort && typeof spec.sort === "object") ? spec.sort : undefined;
    const skip = num(spec.skip, 0);
    let cursor = coll.find(filter, projection ? { projection } : undefined).skip(skip).limit(limit + 1);
    if (sort) cursor = cursor.sort(sort);
    const all = await cursor.toArray();
    const shaped = objectsToRows(all, limit);
    return { columns: shaped.columns, rows: shaped.rows, rowCount: all.length, elapsedMs: 0, truncated: shaped.truncated };
  }
}

/** Doubles embedded quotes so a SQLite identifier cannot break out of PRAGMA. */
function quoteSqliteIdent(name: string): string {
  return `"${String(name).replace(/"/g, '""')}"`;
}

/** Removes SQL comments while respecting quoted strings/identifiers. */
function stripSqlComments(sql: string): string {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote) {
      out += ch;
      // No backslash escapes: standard (Postgres/SQLite/SQL Server) strings
      // treat backslash literally, and the read-only gates must agree with
      // the database about where a string ends. Treating backslash as an
      // escape would hide real code (e.g. WITH … DELETE) inside a phantom
      // string while the database executes it. MySQL-style literals with
      // backslashes may be over-rejected; that fails closed, which is safe.
      if (ch === quote) {
        if (sql[i + 1] === quote) { out += sql[i + 1]; i++; }
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; out += ch; continue; }
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      out += " ";
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i++;
      out += " ";
      continue;
    }
    out += ch;
  }
  return out;
}

/** True when every statement in `sql` is a read-only statement. */
export function isReadOnlySql(sql: string): boolean {
  const stripped = stripSqlComments(sql).trim().replace(/;+\s*$/, "");
  if (!stripped) return true;
  // Reject obvious multi-statement payloads (a read-only connector must not
  // smuggle a write in after a harmless SELECT).
  if (splitStatements(stripped).length > 1) return false;
  return /^(select|with|explain|show|describe|desc|pragma|values)\b/i.test(stripped);
}

/**
 * Stricter read-only check for the agent bridge. It also catches writes hidden
 * inside CTEs (`WITH … DELETE`) and statements such as `SELECT … INTO`.
 */
export function isAgentReadOnlySql(sql: string): boolean {
  if (!isReadOnlySql(sql)) return false;
  const bare = sqlKeywordSkeleton(sql).toLowerCase();
  // SHOW/DESCRIBE are unconditionally safe (SHOW CREATE TABLE contains CREATE).
  if (/^\s*(show|describe|desc)\b/.test(bare)) return true;
  if (/\b(into|for\s+update|for\s+share|lock\s+in\s+share\s+mode)\b/.test(bare)) return false;
  if (/\b(insert|update|delete|merge|upsert|replace|create|alter|drop|truncate|grant|revoke|copy|call|do|vacuum|analyze|attach|detach|reindex|refresh|set|reset)\b/.test(bare)) return false;
  if (/^\s*pragma\b/.test(bare) && bare.includes("=")) return false;
  return true;
}

/** Removes comments and string/identifier literals before keyword scanning. */
function sqlKeywordSkeleton(sql: string): string {
  const noComments = stripSqlComments(sql);
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i];
    if (quote) {
      // Same rule as stripSqlComments: no backslash escapes, so the keyword
      // skeleton sees exactly the code the database will execute.
      if (ch === quote) {
        if (noComments[i + 1] === quote) { i++; }
        else quote = null;
      }
      out += " ";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; out += " "; continue; }
    out += ch;
  }
  return out;
}

const MONGO_AGENT_FORBIDDEN = new Set(["$out", "$merge", "$function", "$accumulator", "$where"]);

/** Rejects MongoDB pipelines/operators that write or execute server-side code. */
export function assertReadOnlyMongoQuery(text: string): void {
  let spec: any;
  try { spec = JSON.parse(text); } catch { return; } // queryMongo reports the JSON error
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return;
  const op = String(spec.operation ?? (spec.aggregate ? "aggregate" : spec.count ? "count" : "find")).toLowerCase();
  if (!["find", "aggregate", "count"].includes(op)) {
    throw new DbError("Agent access is read-only: MongoDB supports find, aggregate and count.");
  }
  if (containsMongoKey(spec, MONGO_AGENT_FORBIDDEN)) {
    throw new DbError("Agent access blocks MongoDB operators that can write or run code: $out, $merge, $function, $accumulator, $where.");
  }
}

function containsMongoKey(value: unknown, keys: Set<string>): boolean {
  if (Array.isArray(value)) return value.some((v) => containsMongoKey(v, keys));
  if (!value || typeof value !== "object") return false;
  for (const [key, val] of Object.entries(value)) {
    if (keys.has(key)) return true;
    if (containsMongoKey(val, keys)) return true;
  }
  return false;
}

function splitStatements(sql: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote) {
      current += ch;
      if (ch === quote) {
        if (sql[i + 1] === quote) { current += sql[i + 1]; i++; }
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; current += ch; continue; }
    if (ch === ";") { if (current.trim()) parts.push(current.trim()); current = ""; continue; }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}
