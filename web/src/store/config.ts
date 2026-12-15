import * as path from "path";
import { cacheDir } from "../appCache";
import { env, loadEnv } from "../env";

export type DbDriver = "sqlite" | "postgres" | "mysql" | "mongo";

export interface DbConfig {
  driver: DbDriver;
  url: string;
  sqliteDir: string; // base dir for sqlite files (global)
  host: string;
  port: string;
  name: string;
  user: string;
  password: string;
  ssl: boolean;
}

export interface EmailConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  from: string;
}

export interface HostingConfig {
  host: string;
  port: number;
  publicUrl: string;
}

export function getDbConfig(): DbConfig {
  loadEnv();
  const driverRaw = env("DB_DRIVER", "sqlite").toLowerCase();
  const driver: DbDriver = (["sqlite","postgres","mysql","mongo"].includes(driverRaw) ? driverRaw : "sqlite") as DbDriver;
  return {
    driver,
    url: env("DB_URL", ""),
    sqliteDir: env("DB_SQLITE_DIR", "") || cacheDir(),
    host: env("DB_HOST", "127.0.0.1"),
    port: env("DB_PORT", ""),
    name: env("DB_NAME", "opentui"),
    user: env("DB_USER", ""),
    password: env("DB_PASSWORD", ""),
    ssl: env("DB_SSL", "false").toLowerCase() === "true",
  };
}

export function getEmailConfig(): EmailConfig {
  loadEnv();
  return {
    host: env("EMAIL_HOST", ""),
    port: Number(env("EMAIL_PORT", "587")) || 587,
    secure: env("EMAIL_SECURE", "false").toLowerCase() === "true",
    user: env("EMAIL_USER", ""),
    password: env("EMAIL_PASSWORD", ""),
    from: env("EMAIL_FROM", ""),
  };
}

export function getHostingConfig(): HostingConfig {
  loadEnv();
  return {
    host: env("HOST", "127.0.0.1"),
    port: Number(env("PORT", "7437")) || 7437,
    publicUrl: env("PUBLIC_URL", ""),
  };
}

export function sqlitePathFor(fileName: string): string {
  const cfg = getDbConfig();
  const dir = cfg.sqliteDir || cacheDir();
  return path.join(dir, fileName);
}
