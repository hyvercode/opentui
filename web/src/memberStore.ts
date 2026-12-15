import * as crypto from "crypto";
import { getDriver } from "./store/driver";
import { getDbConfig } from "./store/config";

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

function uid(prefix: string): string { return `${prefix}_${crypto.randomBytes(8).toString("hex")}`; }
function token(): string { return crypto.randomBytes(18).toString("base64url"); }
function normRoot(root: string): string { return String(root || "").trim(); }

async function drv(root: string) {
  getDbConfig();
  const cfg = getDbConfig();
  // For external DBs use global driver and scope by workspace_root column.
  if (cfg.driver === "sqlite") return getDriver("workspace", normRoot(root));
  return getDriver("global");
}

function mapMember(r: any): Member {
  return { id: String(r.id), name: String(r.name), role: r.role === "owner" ? "owner" : "member", token: String(r.token), createdAt: Number(r.created_at ?? r.createdAt) || 0 };
}

export class MemberStore {
  async hasMembers(root: string): Promise<boolean> {
    const d = await drv(root);
    const ws = normRoot(root);
    if (d.kind === "mongo") {
      const n = await d.collection("members").countDocuments({ workspace_root: ws }, { limit: 1 });
      return n > 0;
    }
    const r = await d.query("SELECT COUNT(1) as n FROM members WHERE workspace_root = ?", [ws]);
    return Number((r.rows?.[0] as any)?.n || 0) > 0;
  }

  async listMembers(root: string): Promise<MemberPublic[]> {
    const d = await drv(root);
    const ws = normRoot(root);
    if (d.kind === "mongo") {
      const rows = await d.collection("members").find({ workspace_root: ws }).sort({ created_at: 1 }).toArray();
      return rows.map((r: any) => ({ id: String(r.id), name: String(r.name), role: r.role === "owner" ? "owner" : "member", createdAt: Number(r.created_at) || 0 }));
    }
    const r = await d.query("SELECT id,name,role,created_at FROM members WHERE workspace_root = ? ORDER BY created_at ASC", [ws]);
    return (r.rows || []).map((x: any) => ({ id: String(x.id), name: String(x.name), role: x.role === "owner" ? "owner" : "member", createdAt: Number(x.created_at) || 0 }));
  }

  async getByToken(root: string, tok: string): Promise<Member | null> {
    const t = String(tok || "").trim();
    if (!t) return null;
    const d = await drv(root);
    const ws = normRoot(root);
    if (d.kind === "mongo") {
      const r = await d.collection("members").findOne({ workspace_root: ws, token: t });
      return r ? mapMember(r) : null;
    }
    const r = await d.query("SELECT id,name,role,token,created_at FROM members WHERE workspace_root = ? AND token = ?", [ws, t]);
    return r.rows?.[0] ? mapMember(r.rows[0]) : null;
  }

  async ensureOwner(root: string, name: string): Promise<Member> {
    const d = await drv(root);
    const ws = normRoot(root);
    if (d.kind === "mongo") {
      const existing = await d.collection("members").findOne({ workspace_root: ws, role: "owner" }, { sort: { created_at: 1 } });
      if (existing) return mapMember(existing);
      const m: Member = { id: uid("mem"), name: String(name || "Owner").slice(0, 60) || "Owner", role: "owner", token: token(), createdAt: Date.now() };
      await d.collection("members").insertOne({ ...m, workspace_root: ws, created_at: m.createdAt });
      return m;
    }
    const ex = await d.query("SELECT id,name,role,token,created_at FROM members WHERE workspace_root = ? AND role='owner' ORDER BY created_at ASC LIMIT 1", [ws]);
    if (ex.rows?.[0]) return mapMember(ex.rows[0]);
    const m: Member = { id: uid("mem"), name: String(name || "Owner").slice(0, 60) || "Owner", role: "owner", token: token(), createdAt: Date.now() };
    await d.query("INSERT INTO members(id,workspace_root,name,role,token,created_at) VALUES (?,?,?,?,?,?)", [m.id, ws, m.name, m.role, m.token, m.createdAt]);
    return m;
  }

  async createInvite(root: string, name: string, createdBy: string): Promise<Invite> {
    const d = await drv(root); const ws = normRoot(root);
    const inv: Invite = { id: uid("inv"), name: String(name || "Member").slice(0, 60) || "Member", token: token(), createdBy, createdAt: Date.now(), usedBy: "", usedAt: 0 };
    if (d.kind === "mongo") {
      await d.collection("invites").insertOne({ ...inv, workspace_root: ws, created_by: inv.createdBy, created_at: inv.createdAt, used_by: "", used_at: 0 });
      return inv;
    }
    await d.query("INSERT INTO invites(id,workspace_root,name,token,created_by,created_at,used_by,used_at) VALUES (?,?,?,?,?,?,?,?)",
      [inv.id, ws, inv.name, inv.token, inv.createdBy, inv.createdAt, "", 0]);
    return inv;
  }

  async listInvites(root: string): Promise<Array<Omit<Invite, "token"> & { tokenPreview: string }>> {
    const d = await drv(root); const ws = normRoot(root);
    const map = (r: any) => {
      const tok = String(r.token || "");
      return { id: String(r.id), name: String(r.name), tokenPreview: tok ? tok.slice(0, 4) + "…" + tok.slice(-4) : "", createdBy: String((r.created_by ?? r.createdBy) ?? ""), createdAt: Number(r.created_at ?? r.createdAt) || 0, usedBy: String((r.used_by ?? r.usedBy) || ""), usedAt: Number(r.used_at ?? r.usedAt) || 0 };
    };
    if (d.kind === "mongo") {
      const rows = await d.collection("invites").find({ workspace_root: ws }).sort({ created_at: -1 }).limit(50).toArray();
      return rows.map(map);
    }
    const r = await d.query("SELECT id,name,token,created_by,created_at,used_by,used_at FROM invites WHERE workspace_root = ? ORDER BY created_at DESC LIMIT 50", [ws]);
    return (r.rows || []).map(map);
  }

  async acceptInvite(root: string, inviteToken: string, memberName?: string): Promise<Member | null> {
    const t = String(inviteToken || "").trim();
    if (!t) return null;
    const d = await drv(root); const ws = normRoot(root);
    if (d.kind === "mongo") {
      const inv = await d.collection("invites").findOne({ workspace_root: ws, token: t });
      if (!inv || String(inv.used_by || "")) return null;
      const m: Member = { id: uid("mem"), name: String(memberName || inv.name || "Member").slice(0, 60) || "Member", role: "member", token: token(), createdAt: Date.now() };
      await d.collection("members").insertOne({ ...m, workspace_root: ws, created_at: m.createdAt });
      await d.collection("invites").updateOne({ _id: inv._id }, { $set: { used_by: m.id, used_at: Date.now() } });
      return m;
    }
    const invRes = await d.query("SELECT id,name,token,created_by,created_at,used_by,used_at FROM invites WHERE workspace_root = ? AND token = ?", [ws, t]);
    const inv = invRes.rows?.[0] as any;
    if (!inv) return null;
    if (String(inv.used_by || "")) return null;
    const m: Member = { id: uid("mem"), name: String(memberName || inv.name || "Member").slice(0, 60) || "Member", role: "member", token: token(), createdAt: Date.now() };
    // best-effort non-transactional for cross-db simplicity (SQLite runs single-process anyway)
    await d.query("INSERT INTO members(id,workspace_root,name,role,token,created_at) VALUES (?,?,?,?,?,?)", [m.id, ws, m.name, m.role, m.token, m.createdAt]);
    await d.query("UPDATE invites SET used_by=?, used_at=? WHERE id=? AND workspace_root = ?", [m.id, Date.now(), String(inv.id), ws]);
    return m;
  }

  async revokeInvite(root: string, inviteId: string): Promise<void> {
    const d = await drv(root); const ws = normRoot(root);
    const id = String(inviteId || "");
    if (d.kind === "mongo") { await d.collection("invites").deleteOne({ workspace_root: ws, id, used_by: "" }); return; }
    await d.query("DELETE FROM invites WHERE id = ? AND workspace_root = ? AND used_by = ''", [id, ws]);
  }

  async removeMember(root: string, memberId: string): Promise<void> {
    const d = await drv(root); const ws = normRoot(root);
    const id = String(memberId || "");
    if (d.kind === "mongo") {
      const r = await d.collection("members").findOne({ workspace_root: ws, id });
      if (!r || r.role === "owner") return;
      await d.collection("members").deleteOne({ workspace_root: ws, id });
      return;
    }
    const r = await d.query("SELECT role FROM members WHERE workspace_root = ? AND id=?", [ws, id]);
    const role = (r.rows?.[0] as any)?.role;
    if (!role || role === "owner") return;
    await d.query("DELETE FROM members WHERE workspace_root = ? AND id=?", [ws, id]);
  }
}

export const memberStore = new MemberStore();
