/**
 * Native-MCP request shaping, split out of session.ts so the fork's edits to the
 * StreamHub request stay in one file (merge-friendly). Behaviour-preserving: each
 * helper returns exactly the fragment session.ts used to build inline.
 *
 * On the native path (the declarative agent attached, `nativeMcp` set) a turn:
 *   - takes its transport from M365_TRANSPORT and scenario/licenseType from the
 *     upstream per-model routing (getScenarioForModel), never getStreamHubScenario;
 *   - keeps the agent attached on StreamHub (upstream drops it);
 *   - rides the agent in `gpts`/`threadLevelGptId`, omits `plugins`, and declares
 *     the plugin-trigger message types so M365 initiates /mcp discovery.
 */

import { getScenarioForModel, getTransport, getTurnRouting, type Transport } from "./copilot.js";
import { nativeSettings } from "./native-models.js";

/** The routing and variants a turn goes out under. */
export interface NativeTurnRouting {
  nativeMcpAgent: boolean;
  transport: Transport;
  scenario: string;
  licenseType: string;
  /** Extra StreamHub variants appended for this model on the native path. */
  extraVariants: string[];
}

/**
 * Resolve a turn's routing. On the native path transport comes from M365_TRANSPORT
 * and scenario/licenseType from getScenarioForModel; otherwise it is the normal
 * getTurnRouting. Agent-less behaviour is unchanged.
 */
export function nativeTurnRouting(model: string, agentId: string | undefined, nativeMcp: boolean): NativeTurnRouting {
  const nativeMcpAgent = nativeMcp && !!agentId;
  const base = nativeMcpAgent
    ? { transport: getTransport(), ...getScenarioForModel(model) }
    : getTurnRouting(model);
  const extraVariants = nativeMcpAgent ? nativeSettings(model, base.transport).streamHubVariants : [];
  return { nativeMcpAgent, transport: base.transport, scenario: base.scenario, licenseType: base.licenseType, extraVariants };
}

/** `threadLevelGptId` for a StreamHub request: the agent when one is attached. */
export function streamHubThreadLevelGptId(agentId: string | undefined): Record<string, unknown> {
  return agentId ? { id: agentId, source: "MOS3" } : {};
}

/**
 * The `gpts` fragment for a StreamHub request: the native agent when attached,
 * otherwise the web client's Work-IQ built-in BizChat entry (when Work IQ is on),
 * else nothing.
 */
export function streamHubGpts(agentId: string | undefined, workIqOn: boolean): Record<string, unknown> {
  if (agentId) return { gpts: [{ id: agentId, source: "MOS3", version: "1.0.0", clientOverrides: { capabilities: [] } }] };
  return workIqOn ? { gpts: [{ id: "bizchat-as-gpt-scenario", source: "BuiltInAgents" }] } : {};
}

/** The `plugins` fragment: omitted on native MCP (the web GUI omits it, and a `[]`
 *  can suppress the RemoteMCPServer trigger); otherwise the turn's plugins (`[]`). */
export function streamHubPlugins(nativeMcpAgent: boolean, plugins: unknown[] | undefined): Record<string, unknown> {
  return nativeMcpAgent ? {} : { plugins: plugins ?? [] };
}

/** Whether this turn should declare the plugin-trigger / native-action message
 *  types (declare-to-receive): native custom actions OR native MCP — without them
 *  the server never initiates RemoteMCPServer discovery (no /mcp calls). */
export function declaresTriggerTypes(nativeActions: boolean, nativeMcpAgent: boolean): boolean {
  return nativeActions || nativeMcpAgent;
}
