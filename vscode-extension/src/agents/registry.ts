import { AgentAdapter } from "./types";
import { openAdapter } from "./adapters/open";
import { openCodeAdapter } from "./adapters/opencode";
import { claudeAdapter } from "./adapters/claude";
import { codexAdapter } from "./adapters/codex";
import { ollamaAdapter } from "./adapters/ollama";
import { aiderAdapter } from "./adapters/aider";
import { geminiAdapter } from "./adapters/gemini";
import { agyAdapter } from "./adapters/agy";

export const DEFAULT_AGENT = "open";
const adapters = new Map<string, AgentAdapter>();
const order: string[] = [];

export function registerAdapter(adapter: AgentAdapter): void {
  if (!adapters.has(adapter.id)) order.push(adapter.id);
  adapters.set(adapter.id, adapter);
}
export function getAdapter(id: string | null | undefined): AgentAdapter | undefined {
  if (!id) return adapters.get(DEFAULT_AGENT);
  return adapters.get(id);
}
export function listAdapters(): AgentAdapter[] {
  return order.map(id => adapters.get(id)).filter((a): a is AgentAdapter => !!a);
}
export function agentIds(): string[] { return [...order]; }
export function isKnownAgent(id: string): boolean { return adapters.has(id); }

registerAdapter(openAdapter);
registerAdapter(openCodeAdapter);
registerAdapter(claudeAdapter);
registerAdapter(codexAdapter);
registerAdapter(ollamaAdapter);
registerAdapter(aiderAdapter);
registerAdapter(geminiAdapter);
registerAdapter(agyAdapter);
