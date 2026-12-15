import { getDriver } from "./store/driver";
import { getDbConfig } from "./store/config";

function normAgent(agentId: string): string { return String(agentId || "").trim(); }
function normModel(model: string): string { return String(model || "").trim(); }

async function drv() {
  // global scope
  getDbConfig(); // ensure env loaded
  return getDriver("global");
}

export async function listManualModels(agentId: string): Promise<string[]> {
  const agent = normAgent(agentId);
  if (!agent) return [];
  try {
    const d = await drv();
    if (d.kind === "mongo") {
      const rows = await d.collection("agent_manual_models").find({ agent_id: agent }).sort({ created_at: -1, model: 1 }).toArray();
      return rows.map((r: any) => normModel(r.model)).filter(Boolean);
    }
    const res = await d.query("SELECT model FROM agent_manual_models WHERE agent_id = ? ORDER BY created_at DESC, model ASC", [agent]);
    return (res.rows || []).map((r: any) => normModel(r.model)).filter(Boolean);
  } catch {
    return [];
  }
}

export async function addManualModel(agentId: string, model: string): Promise<string[]> {
  const agent = normAgent(agentId);
  const m = normModel(model);
  if (!agent || !m) return listManualModels(agentId);
  try {
    const d = await drv();
    if (d.kind === "mongo") {
      await d.collection("agent_manual_models").updateOne(
        { agent_id: agent, model: m },
        { $setOnInsert: { agent_id: agent, model: m, created_at: Date.now() } },
        { upsert: true },
      );
    } else {
      const sql = d.kind === "postgres"
        ? "INSERT INTO agent_manual_models(agent_id, model, created_at) VALUES (?, ?, ?) ON CONFLICT (agent_id, model) DO NOTHING"
        : d.kind === "mysql"
          ? "INSERT IGNORE INTO agent_manual_models(agent_id, model, created_at) VALUES (?, ?, ?)"
          : "INSERT OR IGNORE INTO agent_manual_models(agent_id, model, created_at) VALUES (?, ?, ?)";
      await d.query(sql, [agent, m, Date.now()]);
    }
  } catch { /* ignore */ }
  return listManualModels(agent);
}

export async function removeManualModel(agentId: string, model: string): Promise<string[]> {
  const agent = normAgent(agentId);
  const m = normModel(model);
  if (!agent || !m) return listManualModels(agentId);
  try {
    const d = await drv();
    if (d.kind === "mongo") {
      await d.collection("agent_manual_models").deleteOne({ agent_id: agent, model: m });
    } else {
      await d.query("DELETE FROM agent_manual_models WHERE agent_id = ? AND model = ?", [agent, m]);
    }
  } catch { /* ignore */ }
  return listManualModels(agent);
}

export async function getSetting(key: string): Promise<string | null> {
  const k = String(key || "").trim();
  if (!k) return null;
  try {
    const d = await drv();
    if (d.kind === "mongo") {
      const row = await d.collection("app_settings").findOne({ key: k });
      return typeof row?.value === "string" ? row.value : null;
    }
    const res = await d.query("SELECT value FROM app_settings WHERE key = ?", [k]);
    const row = res.rows?.[0] as any;
    return typeof row?.value === "string" ? row.value : null;
  } catch {
    return null;
  }
}

export async function setSetting(key: string, value: string): Promise<void> {
  const k = String(key || "").trim();
  if (!k) return;
  try {
    const d = await drv();
    if (d.kind === "mongo") {
      await d.collection("app_settings").updateOne({ key: k }, { $set: { key: k, value: String(value ?? "") } }, { upsert: true });
    } else {
      const sql = d.kind === "postgres"
        ? "INSERT INTO app_settings(key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"
        : d.kind === "mysql"
          ? "INSERT INTO app_settings(`key`, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)"
          : "INSERT INTO app_settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value";
      await d.query(sql, [k, String(value ?? "")]);
    }
  } catch { /* ignore */ }
}

export async function closeSettingsStore(): Promise<void> { /* drivers closed globally */ }
