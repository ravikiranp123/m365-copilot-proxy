/**
 * Native-MCP request shaping, split out of session.ts so the fork's edits to the
 * StreamHub request stay in one file (merge-friendly). Behaviour-preserving: each
 * helper returns exactly the fragment session.ts used to build inline.
 *
 * On the native path (the declarative agent attached, `nativeMcp` set) a turn:
 *   - takes its transport from getTransportForModel (M365_TRANSPORT, except
 *     STREAMHUB_MODELS) and scenario/licenseType from the
 *     upstream per-model routing (getScenarioForModel), never getStreamHubScenario;
 *   - keeps the agent attached on StreamHub (upstream drops it);
 *   - rides the agent in `gpts`/`threadLevelGptId`, omits `plugins`, and declares
 *     the plugin-trigger message types so M365 initiates /mcp discovery.
 */

import { getScenarioForModel, getTransportForModel, getTurnRouting, type Transport } from "./copilot.js";
import { nativeSettings } from "./native-models.js";
import { currentAccount } from "./account-scope.js";

/**
 * Whether a native-MCP agent is configured for the account serving this turn.
 * Reads `currentAccount().nativeMcpAgentId`: a profile's agent id comes from
 * profiles.json, and the default account falls back to M365_NATIVE_MCP_AGENT_ID —
 * so a profile whose agent is only in profiles.json (not the env) counts too.
 * When one is configured, even an agent-less turn — a tool-less chat, a title or
 * a side-channel turn — must route by the model's own scenario, not StreamHub's
 * paid `officeweb`: under M365_TRANSPORT=streamhub getTurnRouting sends an
 * included model (Opus 4.8) under `officeweb`, which selects Opus 5.5 and meters
 * it (a 429 once its budget is spent). With no native agent configured, routing
 * is unchanged.
 */
function nativeMcpConfigured(): boolean {
  return !!currentAccount().nativeMcpAgentId;
}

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
 * Resolve a turn's routing. On the native path transport comes from getTransportForModel
 * and scenario/licenseType from getScenarioForModel; otherwise it is the normal
 * getTurnRouting. Agent-less behaviour is unchanged.
 */
export function nativeTurnRouting(model: string, agentId: string | undefined, nativeMcp: boolean): NativeTurnRouting {
  const nativeMcpAgent = nativeMcp && !!agentId;
  // Route by the model's own scenario (getScenarioForModel) whenever the agent is
  // attached this turn OR a native agent is configured for the account — so an
  // included model (Opus 4.8) is never sent under StreamHub's paid `officeweb`
  // scenario on an agent-less turn. With no native agent configured, behaviour is
  // unchanged (getTurnRouting).
  const byModelScenario = nativeMcpAgent || nativeMcpConfigured();
  const base = byModelScenario
    ? { transport: getTransportForModel(model), ...getScenarioForModel(model) }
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
