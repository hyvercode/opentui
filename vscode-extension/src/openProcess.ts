/**
 * Backward-compatibility wrapper around the generic agent transport.
 * VS Code host now uses AgentProcess + adapters; kept for Open adapter/tests.
 */
import { AgentProcess } from "./agents/transport";
import { openAdapter, parseOpenLine } from "./agents/adapters/open";
import { AgentAdapter, AgentDiff, AgentEvent, AgentRunRequest, AgentTool } from "./agents/types";
import { probeBinary, isSystemOpenerOutput } from "./agents/detect";

export type OpenTool = AgentTool;
export type OpenDiff = AgentDiff;
export type OpenEvent = AgentEvent;
export type RunRequest = AgentRunRequest;

export class OpenProcess extends AgentProcess {
  constructor(cliPath: string, cwd: string, adapter: AgentAdapter = openAdapter) {
    super({ adapter, bin: cliPath, cwd, demoFallback: adapter.demoFallback !== false });
  }
}

export { parseOpenLine };

export async function cliAvailable(cliPath: string): Promise<boolean> {
  const probe = await probeBinary(cliPath);
  return probe.available && !isSystemOpenerOutput(probe.output);
}
