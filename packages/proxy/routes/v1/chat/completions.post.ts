import { ChatCompletionRequest, RequestBodyError, handleChatCompletion, readRequestJson, type ParsedChatCompletionRequest } from "@m365-copilot/proxy-lib";
import { mcpBridge, pool } from "../../../server-pool";
import { resolveModelRoute } from "../../../lib/route-target";
import { managedRuntime } from "../../../lib/managed-runtime";
import { handleManagedGatewayChat } from "../../../lib/managed-chat";
import { profileEvents } from "../../../server-profile-state";
import { toolCatalogSync } from "../../../lib/tool-catalog-sync";

export default defineEventHandler(async (event) => {
  const req = event.node.req;
  const requestId = crypto.randomUUID();
  const requestStartedAt = Date.now();

  let raw: unknown;
  let body: ParsedChatCompletionRequest;
  try {
    raw = await readRequestJson(req, req.headers["content-length"]);
    body = ChatCompletionRequest.parse(raw);
  } catch (error) {
    const status = error instanceof RequestBodyError ? error.status : 400;
    return Response.json({ error: { message: error instanceof Error ? error.message : "Invalid request", type: "invalid_request_error" } }, {
      status,
      headers: status > 400 ? { Connection: "close" } : undefined,
    });
  }

  // Only a premature downstream close cancels the upstream turn.
  const controller = new AbortController();
  const res = event.node.res;
  let finished = false;
  const abortIfDisconnected = () => { if (!finished && !res.writableEnded) controller.abort(); };
  const cleanupListeners = () => {
    finished = true;
    req.off("aborted", abortIfDisconnected);
    res.off("close", abortIfDisconnected);
  };
  res.once("finish", cleanupListeners);
  req.once("aborted", abortIfDisconnected);
  res.once("close", abortIfDisconnected);

  const runtime = managedRuntime();
  if (runtime.role === "gateway") {
    const sync = toolCatalogSync();
    const release = sync.enterForeground();
    try { sync.observe(body.tools as Parameters<typeof sync.observe>[0]); }
    catch { /* preparation cannot interrupt foreground traffic */ }
    try {
      const response = await handleManagedGatewayChat({
      hasThreadIdHeader: event.node.req.headers["x-m365-thread-id"] !== undefined,
      threadIdHeader: getRequestHeader(event, "x-m365-thread-id") ?? null,
      raw, body, runtime, signal: controller.signal,
      observation: {
        requestId, startedAt: requestStartedAt,
        onFirstOutput: () => profileEvents.record({ type: "first_output", at: Date.now(), requestId }),
      },
      });
      if (!response.body) { release(); return response; }
      const reader = response.body.getReader();
      const stream = new ReadableStream<Uint8Array>({
        async pull(streamController) {
          try {
            const chunk = await reader.read();
            if (chunk.done) { release(); streamController.close(); }
            else streamController.enqueue(chunk.value);
          } catch (error) {
            release();
            if (controller.signal.aborted) {
              try { streamController.close(); } catch { /* already closed */ }
              return;
            }
            streamController.error(error);
          }
        },
        async cancel(reason) {
          release();
          try { await reader.cancel(reason); } catch { /* client disconnected */ }
        },
      });
      return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (error) {
      release();
      if (controller.signal.aborted) {
        return new Response(null, { status: 499 });
      }
      throw error;
    }
  }

  let route: ReturnType<typeof resolveModelRoute>;
  try {
    if (runtime.role === "worker") {
      route = { kind: "local", model: body.model };
    } else {
      route = resolveModelRoute(body.model);
    }
  } catch (error) {
    return Response.json({ error: { message: `Profile registry is unreadable: ${error instanceof Error ? error.message : String(error)}`, type: "invalid_request_error" } }, { status: 500 });
  }

  if (route.kind === "unknown-profile") {
    return Response.json({ error: { message: `Unknown profile \"${route.profile}\". Known profiles: ${route.known.join(", ") || "(none)"}. Add it with pnpm profiles add ${route.profile}.`, type: "invalid_request_error" } }, { status: 400 });
  }
  if (route.kind === "forward") {
    try {
      const upstream = await fetch(`http://127.0.0.1:${route.port}/v1/chat/completions`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...(raw as object), model: route.model }),
        signal: controller.signal, redirect: "error",
      });
      const headers = new Headers();
      const contentType = upstream.headers.get("content-type");
      if (contentType) headers.set("Content-Type", contentType);
      const retryAfter = upstream.headers.get("retry-after");
      if (retryAfter) headers.set("Retry-After", retryAfter);
      headers.set("X-M365-Profile", route.profile);
      return new Response(upstream.body, { status: upstream.status, headers });
    } catch (error) {
      return Response.json({ error: { message: `Profile \"${route.profile}\" is not reachable on port ${route.port} (${error instanceof Error ? error.message : String(error)}). Start it with pnpm profiles start ${route.profile}.`, type: "m365_profile_unreachable" } }, { status: 502 });
    }
  }

  const managedWorker = event.context.managedWorker as { threadId?: string; sessionId?: string; conversationId?: string } | undefined;
  return handleChatCompletion({ ...body, model: route.model }, pool, {
    signal: controller.signal, userAgent: req.headers["user-agent"], mcpBridge,
    ...(runtime.role === "worker" && managedWorker?.threadId && managedWorker.sessionId && managedWorker.conversationId
      ? { managedThread: { threadId: managedWorker.threadId, sessionId: managedWorker.sessionId, conversationId: managedWorker.conversationId } }
      : {}),
    onFirstOutput: runtime.role === "worker"
      ? () => profileEvents.record({ type: "first_output", at: Date.now(), requestId })
      : undefined,
  });
});
