/**
 * M365's own record of the model invoking an agent tool, per conversation.
 *
 * On a native-MCP turn the model's tool call shows on the socket as a bot message
 * with `contentType: "Action3P"` (one message id per call, updated several times)
 * just before Microsoft posts `tools/call` to `/mcp`. Counting those frames per
 * conversation, against the `tools/call`s that reach the bridge, shows a call the
 * model made that never reached the proxy: the "NO CONTENT AVAILABLE" turns, where
 * M365 had not loaded the tools (docs/native-mcp.md).
 */

const TOOL_FRAME_CONTENT_TYPES = new Set(["Action3P"]);

const frames = new Map<string, Set<string>>();

/** Whether a raw bot message is a tool-invocation frame. */
export function isToolFrame(message: unknown): boolean {
  if (!message || typeof message !== "object" || !("contentType" in message)) return false;
  const contentType = message.contentType;
  return typeof contentType === "string" && TOOL_FRAME_CONTENT_TYPES.has(contentType);
}

/** Record a tool frame; true the first time `messageId` is seen for `cid`. */
export function noteToolFrame(cid: string, messageId: string): boolean {
  let ids = frames.get(cid);
  if (!ids) {
    ids = new Set();
    frames.set(cid, ids);
  }
  if (ids.has(messageId)) return false;
  ids.add(messageId);
  return true;
}

/** Tool frames seen for `cid` since it was last cleared. */
export function toolFrameCount(cid: string): number {
  return frames.get(cid)?.size ?? 0;
}

/** Forget `cid`'s frames (a native turn's start and end). */
export function clearToolFrames(cid: string): void {
  frames.delete(cid);
}
