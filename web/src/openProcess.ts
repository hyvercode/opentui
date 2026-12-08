/**
 * Backward-compatibility wrapper around the generic agent transport.
 *
 * The host now talks to `AgentProcess` + `AgentAdapter` (see `./agents/`); this
 * module keeps the old `OpenProcess`/`OpenEvent`/`RunRequest` names working for
 * any caller that still imports them, and pins them to the Open adapter.
 */
import { AgentProcess } from "./agents/transport";
import { openAdapter, parseOpenLine } from "./agents/adapters/open";
import { AgentAdapter, AgentDiff, AgentEvent, AgentRunRequest, AgentTool } from "./agents/types";
import { probeBinary, isSystemOpenerOutput } from "./agents/detect";

export type OpenTool = AgentTool;
export type OpenDiff = AgentDiff;
export type OpenEvent = AgentEvent;
export type RunRequest = AgentRunRequest;

/** Open-specific process: `OpenProcess(cliPath, cwd)` behaves like before. */
export class OpenProcess extends AgentProcess {
  constructor(cliPath: string, cwd: string, adapter: AgentAdapter = openAdapter) {
    super({ adapter, bin: cliPath, cwd, demoFallback: adapter.demoFallback !== false });
  }
}

export { parseOpenLine };

/** Cheap PATH probe so the UI can badge CLI availability before the first prompt.
 *  Always settles within ~1.5s: a hanging `--version` must never block the host. */
export async function cliAvailable(cliPath: string): Promise<boolean> {
  const probe = await probeBinary(cliPath);
  return probe.available && !isSystemOpenerOutput(probe.output);
}
