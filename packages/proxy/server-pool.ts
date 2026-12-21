import { createNativeMcpHandler, profileRegistryFromEnv, SessionPool } from "@m365-copilot/proxy-lib";

/**
 * Process-wide session pool shared by every request.
 *
 * The pool maps each distinct conversation to its own M365 session, so a single
 * pool for the whole server is exactly the behaviour the old `createApp()` had
 * (it created one pool per app instance).
 */
export const pool = new SessionPool();

/**
 * The MCP callback handler for Microsoft's `/mcp` and `/<key>/mcp` posts, sharing
 * the pool's bridge. Null when the native path is off (M365_NATIVE_MCP_AGENT_ID
 * unset), in which case the routes answer 404.
 */
export const mcpHandler = pool.mcpBridge ? createNativeMcpHandler(pool.mcpBridge) : null;

/**
 * The process profile registry, shared by every route. Null when M365_PROFILES is
 * off, in which case `withProfile` is a transparent pass-through.
 */
export const profiles = profileRegistryFromEnv();
