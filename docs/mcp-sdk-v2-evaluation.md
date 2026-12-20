# MCP TypeScript SDK v2 as the Copilot Harness MCP codec — evaluation notes

Status: implemented 2026-12-20. `/mcp` is served only by `mcp-server/handler.ts` (SDK v2);
the hand-rolled codec and the `M365_NATIVE_MCP_CACHE_TTL_MS`, `M365_NATIVE_MCP_SSE`,
`M365_ALLOWLIST_*` and `M365_MCP_SDK` switches were removed. The notes below are the
original evaluation.

## Why consider it

`packages/proxy-lib/src/mcp-bridge.ts` hand-rolls the MCP wire: `server/discover`,
legacy `initialize`, `tools/list`, `tools/call`, SSE keepalives and parking. It has
drifted from the 2026-07-28 spec in at least three places:

- It mints an `mcp-session-id` header, although 2026-07-28 is stateless.
- Until `M365_NATIVE_MCP_CACHE_TTL_MS` was added, it omitted the `ttlMs` / `cacheScope`
  hints the [caching spec](https://modelcontextprotocol.io/specification/2026-07-28/server/utilities/caching)
  says servers MUST send on `server/discover` and `tools/list`.
- `serverInfo.version` is hardcoded `1.1.0` and every tool is annotated read-only,
  idempotent and non-destructive.

The official [TypeScript SDK v2 `createMcpHandler`](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/migration/support-2026-07-28.md#server-over-http-createmcphandler)
implements the 2026-07-28 era: stateless Streamable HTTP, request-scoped SSE, cache
hints and version negotiation. Using it as the codec would remove wire maintenance
from this repo.

## What the SDK should and should not own

| Concern | Owner |
|---|---|
| JSON-RPC framing, version negotiation, SSE framing, cache hints, error shapes | SDK |
| Conversation → tool catalog lookup (`x-microsoft-ai-conversationid`) | Ours: callback from the SDK `tools/list` handler |
| Parking a `tools/call` until the harness posts `role:tool` | Ours: the SDK handler awaits our pending-call promise |
| Gateway CID → worker ownership, leases, turn state | Ours (see `multi-profile-reliability-plan.md`) |
| Keepalive while parked, cancellation on stream close | Must be verified: SDK behavior is the open question |

The SDK is a transport and codec, never the home of thread state.

## What cache hints can and cannot do

Per the spec, a cached result is keyed by method + params only. Our conversation ID
is a header, so a spec-compliant client may still reuse a `tools/list` across
conversations even with `ttlMs: 0` (that value is a SHOULD, not a MUST).
`cacheScope: "private"` separates authorization contexts, and all conversations share
one keyed URL. Microsoft's tool search index (`api_tool_search_tools`) sits above that
cache. So hints can reduce stale reuse but cannot guarantee per-conversation catalogs;
the dispatcher design being researched in the Orca tab remains the structural answer.

## Acceptance tests before adoption

Replay sanitized real Microsoft request shapes (headers and bodies from worker logs)
against an SDK-backed handler on the development listener only:

1. `server/discover` and `tools/list` with `proto=2026-07-28`, JSON and SSE `Accept`.
2. Legacy `initialize` from any observed older client.
3. A `tools/call` parked for longer than 20 minutes (a long `ask`), with keepalives,
   then resolved; and one cancelled by closing the stream.
4. Error paths: unknown CID (404), wrong tool for the conversation, malformed body.
5. Dynamic catalogs: two conversations with different tool lists on one server.

Reject the SDK if it rejects any real Microsoft request, drops keepalives or
cancellation without an understood fix, or forces session state.

## Experiment that runs first (independent of the SDK)

`M365_NATIVE_MCP_CACHE_TTL_MS=0` on the dev listener only. Measure, per conversation
and per user turn: `tools/list` count (now logged with `ttl=`), wrong-harness
rejections, and whether a tool registered only for turn 2 becomes callable. Compare
against the same sequence with the variable unset. Sequential, throttle prevention on,
one account, n recorded in `docs/hypotheses.md`.
