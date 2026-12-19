import crypto from "node:crypto";
import {
  awaitToolPermissions,
} from "@m365-copilot/core";
import {
  buildChatModelsPayload,
  handleChatCompletion,
  nativeMcpAgentId,
  readRequestJson,
  RequestBodyError,
  SessionPool,
  type OpenAiToolLike,
} from "@m365-copilot/proxy-lib";
import { mcpBridge } from "../../server-pool";
import { managedRuntime } from "../../lib/managed-runtime";

interface PreparationRequest {
  catalogId: string;
  tools: OpenAiToolLike[];
}

interface PreparationResult {
  verified: boolean;
  pending: string[];
  error?: string;
  microsoftDiscovered: boolean;
  explicitDiscovery: boolean;
}


function failure(
  status: number,
  code: string,
  message: string,
): Response {
  return Response.json({
    verified: false,
    pending: [],
    error: code,
    message,
  }, { status });
}

function parsePreparationRequest(value: unknown): PreparationRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Expected a preparation request object");
  }

  const body = value as Record<string, unknown>;

  if (typeof body.catalogId !== "string" ||
      !body.catalogId.trim() ||
      body.catalogId.length > 256 ||
      !Array.isArray(body.tools) ||
      body.tools.length === 0 ||
      body.tools.length > 256) {
    throw new TypeError("Invalid catalogId or tool catalog");
  }

  const names = new Set<string>();

  for (const candidate of body.tools) {
    if (!candidate ||
        typeof candidate !== "object" ||
        candidate.type !== "function" ||
        !candidate.function ||
        typeof candidate.function !== "object") {
      throw new TypeError("Only OpenAI function tools are supported");
    }

    const definition = candidate.function as Record<string, unknown>;

    if (typeof definition.name !== "string" ||
        !/^[a-zA-Z0-9_-]{1,64}$/.test(definition.name) ||
        names.has(definition.name) ||
        (definition.description !== undefined &&
          typeof definition.description !== "string") ||
        (definition.parameters !== undefined &&
          (!definition.parameters ||
           typeof definition.parameters !== "object" ||
           Array.isArray(definition.parameters)))) {
      throw new TypeError("Invalid or duplicate function definition");
    }

    names.add(definition.name);
  }

  return {
    catalogId: body.catalogId,
    tools: body.tools as OpenAiToolLike[],
  };
}

/**
 * Prepare exactly the submitted catalog in a disposable conversation.
 *
 * The warmup makes one genuine Microsoft turn, but the returned completion
 * is discarded. No returned tool call is executed or supplied with a
 * fabricated successful result.
 */
export async function prepareToolCatalog(
  request: PreparationRequest,
): Promise<PreparationResult> {
  const agentId = nativeMcpAgentId();

  if (!agentId) {
    return {
      verified: false,
      pending: request.tools.map(tool => tool.function.name),
      error: "native_mcp_agent_not_configured",
      microsoftDiscovered: false,
      explicitDiscovery: false,
    };
  }


  const allowedModels = buildChatModelsPayload().data.map(model => model.id);
  const warmupModel = allowedModels.includes("claude-opus-4.8")
    ? "claude-opus-4.8"
    : allowedModels[0] ?? "claude-opus-4.8";

  const localPool = new SessionPool();
  const threadId = crypto.randomUUID();

  const descriptor = localPool.prepareManagedThread(
    { threadId },
    warmupModel,
  );

  const conversationId = descriptor.conversationId;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);

  let microsoftDiscovered = false;
  let explicitDiscovery = false;

  try {
    const response = await handleChatCompletion({
      model: warmupModel,
      stream: false,
      messages: [{
        role: "user",
        content:
          "This is an isolated tool-catalog discovery session. " +
          "Inspect the available tool definitions. " +
          "Do not invoke any tools. Do not perform a user task.",
      }],
      tools: request.tools,
    }, localPool, {
      managedThread: descriptor,
      mcpBridge,
      signal: controller.signal,
    });

    // Consume and discard the completion, including any tool_calls.
    // The bridge's parked calls are rejected in finally.
    if (!response.ok) {
      const text = await response.text();
      throw new Error(
        `Microsoft discovery warmup failed (HTTP ${response.status}): ${text.slice(0, 500)}`,
      );
    }

    await response.arrayBuffer();

    microsoftDiscovered =
      mcpBridge.wasDiscoveredByMicrosoft(conversationId);

    const discovered = await mcpBridge.discoverPreparationTools(
      conversationId,
      agentId,
    );

    explicitDiscovery = true;

    const expected = new Set(
      request.tools.map(tool => tool.function.name),
    );

    const actual = new Set(discovered.map(tool => tool.name));

    if (actual.size !== expected.size ||
        [...expected].some(name => !actual.has(name))) {
      throw new Error(
        "Registered MCP catalog differs from submitted function definitions",
      );
    }

    // tools/list invokes observeToolPermissions() using the actual
    // registered MCP definitions. Wait for the existing reconciliation queue.
    const results = await awaitToolPermissions();
    const consent = results.find(result => result.agentId === agentId);

    const verifiedNames = new Set(consent?.verified ?? []);
    const pending = [...expected].filter(name => !verifiedNames.has(name));

    const result: PreparationResult = {
      verified: pending.length === 0 && !consent?.error,
      pending,
      ...(consent?.error ? { error: consent.error } : {}),
      microsoftDiscovered,
      explicitDiscovery,
    };


    return result;
  } catch (error) {
    return {
      verified: false,
      pending: request.tools.map(tool => tool.function.name),
      error: error instanceof Error ? error.message : String(error),
      microsoftDiscovered,
      explicitDiscovery,
    };
  } finally {
    clearTimeout(timer);
    controller.abort();
    mcpBridge.releasePreparationConversation(conversationId);
  }
}

export default defineEventHandler(async (event) => {
  if (managedRuntime().role !== "worker") {
    return failure(
      404,
      "managed_route_unavailable",
      "Tool preparation is available only on managed workers.",
    );
  }

  let request: PreparationRequest;

  try {
    const raw = await readRequestJson(
      event.node.req,
      event.node.req.headers["content-length"],
    );

    request = parsePreparationRequest(raw);
  } catch (error) {
    return failure(
      error instanceof RequestBodyError ? error.status : 400,
      "invalid_tool_catalog",
      error instanceof Error ? error.message : "Invalid request",
    );
  }

  const result = await prepareToolCatalog(request);

  return Response.json(result, {
    status: result.verified ? 200 : 424,
  });
});
