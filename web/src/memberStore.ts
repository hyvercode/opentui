import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";

type SqliteDb = {
  exec(sql: string): void;
  prepare(sql: string): { all(...args: unknown[]): any[]; get(...args: unknown[]): any; run(...args: unknown[]): any };
  close(): void;
};

export interface Member {
  id: string;
  name: string;
  role: "owner" | "member";
  token: string;
  createdAt: number;
}

export interface Invite {
  id: string;
  name: string;
  token: string;
  createdBy: string;
  createdAt: number;
  usedBy: string;
  usedAt: number;
}

export interface MemberPublic {
  id: string;
  name: string;
  role: "owner" | "member";
  createdAt: number;
  online?: boolean;
}

function uid(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}
function token(): string {
  return crypto.randomBytes(18).toString("base64url");
}

export class MemberStore {
  private db: SqliteDb | null = null;
  private root = "";

  private open(root: string): SqliteDb {
    if (this.db && this.root === root) return this.db;
    this.close();
    const dir = path.join(root, ".opentui");
    fs.mkdirSync(dir, { recursive: true });
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const BetterSqlite3 = require("better-sqlite3");
    const conn = new BetterSqlite3(path.join(dir, "members.db")) as SqliteDb;
    conn.exec(`
      CREATE TABLE IF NOT EXISTS members (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, token TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS invites (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, token TEXT NOT NULL UNIQUE,
        created_by TEXT NOT NULL, created_at INTEGER NOT NULL, used_by TEXT NOT NULL DEFAULT '', used_at INTEGER NOT NULL DEFAULT 0
      );
    `);
    this.db = conn;
    this.root = root;
    return conn;
  }

  close(): void {
    try { this.db?.close(); } catch { /* ignore */ }
    this.db = null;
    this.root = "";
  }

  hasMembers(root: string): boolean {
    const row = this.open(root).prepare("SELECT COUNT(1) as n FROM members").get() as { n?: number } | undefined;
    return Number(row?.n || 0) > 0;
  }

  listMembers(root: string): MemberPublic[] {
    const rows = this.open(root).prepare("SELECT id,name,role,created_at FROM members ORDER BY created_at ASC").all() as any[];
    return rows.map(r => ({ id: String(r.id), name: String(r.name), role: r.role === "owner" ? "owner" : "member", createdAt: Number(r.created_at) || 0 }));
  }

  getByToken(root: string, tok: string): Member | null {
    const t = String(tok || "").trim();
    if (!t) return null;
    const r = this.open(root).prepare("SELECT id,name,role,token,created_at FROM members WHERE token = ?").get(t) as any;
    if (!r) return null;
    return { id: String(r.id), name: String(r.name), role: r.role === "owner" ? "owner" : "member", token: String(r.token), createdAt: Number(r.created_at) || 0 };
  }

  ensureOwner(root: string, name: string): Member {
    const db = this.open(root);
    const existing = db.prepare("SELECT id,name,role,token,created_at FROM members WHERE role='owner' ORDER BY created_at ASC LIMIT 1").get() as any;
    if (existing) return { id: String(existing.id), name: String(existing.name), role: "owner", token: String(existing.token), createdAt: Number(existing.created_at) || 0 };
    if (this.hasMembers(root)) {
      // members exist but no owner (unlikely) - promote none, just create owner
    }
    const m: Member = { id: uid("mem"), name: String(name || "Owner").slice(0, 60) || "Owner", role: "owner", token: token(), createdAt: Date.now() };
    db.prepare("INSERT INTO members(id,name,role,token,created_at) VALUES (?,?,?,?,?)").run(m.id, m.name, m.role, m.token, m.createdAt);
    return m;
  }

  createInvite(root: string, name: string, createdBy: string): Invite {
    const inv: Invite = { id: uid("inv"), name: String(name || "Member").slice(0, 60) || "Member", token: token(), createdBy, createdAt: Date.now(), usedBy: "", usedAt: 0 };
    this.open(root).prepare("INSERT INTO invites(id,name,token,created_by,created_at,used_by,used_at) VALUES (?,?,?,?,?,?,?)")
      .run(inv.id, inv.name, inv.token, inv.createdBy, inv.createdAt, "", 0);
    return inv;
  }

  listInvites(root: string): Array<Omit<Invite, "token"> & { tokenPreview: string }> {
    const rows = this.open(root).prepare("SELECT id,name,token,created_by,created_at,used_by,used_at FROM invites ORDER BY created_at DESC LIMIT 50").all() as any[];
    return rows.map(r => {
      const tok = String(r.token);
      return { id: String(r.id), name: String(r.name), tokenPreview: tok.slice(0, 4) + "…" + tok.slice(-4), createdBy: String(r.created_by), createdAt: Number(r.created_at) || 0, usedBy: String(r.used_by || ""), usedAt: Number(r.used_at) || 0 };
    });
  }

  acceptInvite(root: string, inviteToken: string, memberName?: string): Member | null {
    const t = String(inviteToken || "").trim();
    if (!t) return null;
    const db = this.open(root);
    const inv = db.prepare("SELECT id,name,token,created_by,created_at,used_by,used_at FROM invites WHERE token = ?").get(t) as any;
    if (!inv) return null;
    if (String(inv.used_by || "")) {
      // already used - allow same token to return existing member? no, security. return null.
      return null;
    }
    const m: Member = { id: uid("mem"), name: String(memberName || inv.name || "Member").slice(0, 60) || "Member", role: "member", token: token(), createdAt: Date.now() };
    const tx = (db as any).transaction ? (db as any).transaction(() => {
      db.prepare("INSERT INTO members(id,name,role,token,created_at) VALUES (?,?,?,?,?)").run(m.id, m.name, m.role, m.token, m.createdAt);
      db.prepare("UPDATE invites SET used_by=?, used_at=? WHERE id=?").run(m.id, Date.now(), String(inv.id));
    }) : null;
    if (tx) tx();
    else {
      db.prepare("INSERT INTO members(id,name,role,token,created_at) VALUES (?,?,?,?,?)").run(m.id, m.name, m.role, m.token, m.createdAt);
      db.prepare("UPDATE invites SET used_by=?, used_at=? WHERE id=?").run(m.id, Date.now(), String(inv.id));
    }
    return m;
  }

  revokeInvite(root: string, inviteId: string): void {
    this.open(root).prepare("DELETE FROM invites WHERE id = ? AND used_by = ''").run(String(inviteId || ""));
  }

  removeMember(root: string, memberId: string): void {
    const db = this.open(root);
    const r = db.prepare("SELECT role FROM members WHERE id=?").get(String(memberId||"")) as any;
    if (!r || r.role === "owner") return;
    db.prepare("DELETE FROM members WHERE id=?").run(String(memberId||""));
  }
}

export const memberStore = new MemberStore();
