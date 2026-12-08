/**
 * Agent registry: maps a session's `agent` id to an adapter.
 *
 * Tier 1 & Tier 2 adapters register here.
 */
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

/** Registers (or replaces) an adapter. Order is preserved for the UI picker. */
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

export function agentIds(): string[] {
  return [...order];
}

export function isKnownAgent(id: string): boolean {
  return adapters.has(id);
}

registerAdapter(openAdapter);
registerAdapter(openCodeAdapter);
registerAdapter(claudeAdapter);
registerAdapter(codexAdapter);
registerAdapter(ollamaAdapter);
registerAdapter(aiderAdapter);
registerAdapter(geminiAdapter);
registerAdapter(agyAdapter);
