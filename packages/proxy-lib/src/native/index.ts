/**
 * Native-MCP feature barrel for proxy-lib. Everything the native tool-calling
 * path adds to the package's public surface is re-exported here, so the upstream
 * `src/index.ts` carries a single `export * from "./native/index.js"` line.
 */

export { classifyMcpPath, checkMcpAccessForPath, type McpPathKind } from "../mcp-access.js";
export {
  McpToolBridge,
  nativeMcpKeepaliveMs,
  nativeMcpReadonlyHint,
  nativeMcpTimeoutMs,
  type BridgeEvent,
  type McpToolBridgeOptions,
  type NativeTool,
  type ParkedToolCall,
  type ToolCallResult,
} from "../mcp-bridge.js";
export { createNativeMcpHandler, type NativeMcpHandler, type NativeMcpHandlerOptions } from "../mcp-server/handler.js";
export { isNativeMcpEnabled, nativeMcpAgentId } from "../native-mcp.js";
export { paidTurnDirective, PAID_DIRECTIVE_STRINGS } from "../native-turn-directive.js";
export { steerToolCalls, steerThinkingBlocks, steerHoldMs, shouldReleaseOpenTurn, joinInterjections, type SteerState, type SteerCounters } from "../native-steer.js";
