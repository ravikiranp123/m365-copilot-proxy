// Controlled multi-turn StreamHub / Chathub probe for Native RemoteMCPServer tools.
// Tests hypotheses for why Turn >= 1 loses `api_tool_call_tool` on StreamHub.
//
// Usage:
//   M365_SECRETS_FILE=~/.config/opencode-m365/profiles/ato/secrets.json \
//   M365_CACHE_FILE=~/.config/opencode-m365/profiles/ato/msal-cache.json \
//   M365_AVOID_THROTTLING=1 \
//   node scripts/da-app/streamhub-multiturn-probe.mjs --arm=<name>

import crypto from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  getToken,
  decodeJwt,
  awaitTurnBudget,
  budgetConfig,
  recordTurn,
  recordThrottle,
  LOG_PATH,
} from "../../packages/core/dist/index.mjs";
import { ACTION_ALLOWED_MESSAGE_TYPES } from "../../packages/core/dist/index.mjs";

const ROOT = pathToFileURL(process.cwd()).href;
const wsMod = await import(`${ROOT}/node_modules/.pnpm/ws@8.20.0/node_modules/ws/wrapper.mjs`);
const WebSocket = wsMod.default ?? wsMod.WebSocket;

const RS = "\x1E";
const DEV_AGENT_ID = "T_07fe4f66-be92-eb58-39fe-2068c4662939.sentinelMcpDevAgent";
// --harness: probe the live Copilot Harness agent (ato profile) instead of the retired sentinel agent.
const HARNESS_AGENT_ID = "T_eaf7f8e8-e5a1-d046-5581-b06c4a59ff5e.copilotHarnessAgent";
const HARNESS_P0 = "Use your tool search to discover the workspace tools, then call the workspace bash tool to run `date +%s` and print its exact output. Do not guess.";
const HARNESS_P1 = "Call the workspace bash tool again to run `date +%s` and print its exact output. Do not reuse the previous result; if the tool is unavailable say so exactly.";
const SENTINEL_LOG = join(process.cwd(), "scripts", "sentinel-hits.log");

const VARIANTS = [
  "EnableMcpServerWidgets",
  "feature.EnableMcpServerWidgets",
  "feature.EnableLuForChatCIQ",
  "feature.enableChatCIQPlugin",
  "EnableRequestPlugins",
  "feature.EnableSensitivityLabels",
  "EnableUnsupportedUrlDetector",
  "feature.IsCustomEngineCopilotEnabled",
  "feature.bizchatfluxv3",
  "feature.enablechatpages",
  "feature.enableCodeCanvas",
  "feature.IsStreamingModeInChatRequestEnabled",
  "IncludeSourceAttributionsConcise",
  "SkipPublishEmptyMessage",
  "Enable3PActionProgressMessages",
  "feature.EnableReferencesListCompleteSignal",
  "feature.StorageMessageSplitDisabled",
  "feature.EnableUpdatedUXForConfirmationDialog",
  "Agt_bizchat_enableGpt5ForHelix",
].join(",");

const STREAMHUB_VARIANTS = `${VARIANTS},streamhub11,feature.enablestreamhubstop`;

const BASE_ALLOWED = [
  "Chat", "Suggestion", "InternalSearchQuery", "Disengaged",
  "InternalLoaderMessage", "Progress", "RenderCardRequest", "SemanticSerp",
  "GenerateContentQuery", "SearchQuery", "ConfirmationCard", "DeveloperLogs",
  "EndOfRequest", "ReferencesListComplete", "GeneratedCode",
  ...ACTION_ALLOWED_MESSAGE_TYPES,
];

function parseArgs() {
  const out = {};
  for (const arg of process.argv.slice(2)) {
    const m = arg.match(/^--([^=]+)(?:=(.*))?$/);
    if (m) out[m[1]] = m[2] ?? "true";
  }
  return out;
}

function readLogOffset() {
  try { return readFileSync(SENTINEL_LOG, "utf8").length; } catch { return 0; }
}

function readLogDelta(offset) {
  try {
    const txt = readFileSync(SENTINEL_LOG, "utf8").slice(offset);
    const methods = [];
    for (const line of txt.split("\n")) {
      const m = line.match(/"method":"([^"]+)"/);
      if (m) methods.push(m[1]);
      if (line.includes("GET /sentinel")) methods.push("GET /sentinel");
    }
    return { raw: txt, methods };
  } catch {
    return { raw: "", methods: [] };
  }
}

function normalizeRid(id) {
  return String(id || "").replace(/-/g, "").toLowerCase();
}

function buildUrlAndHeaders(cfg, turnIndex, requestId) {
  const { claims, token, sessionId, conversationId } = cfg;
  if (cfg.transport === "chathub") {
    const params = new URLSearchParams({
      chatsessionid: requestId,
      clientrequestid: requestId,
      "X-SessionId": sessionId,
      ConversationId: conversationId,
      gptId: `${cfg.agentId}@MOS3`,
      access_token: token,
      variants: VARIANTS,
      source: '"officeweb"',
      product: "Office",
      agentHost: "Bizchat.FullScreen",
      licenseType: cfg.licenseType,
      agent: "Agent",
      scenario: cfg.scenario,
    });
    if (cfg.temporaryChat) params.set("disableMemory", "1");
    return {
      url: `wss://substrate.office.com/m365Copilot/Chathub/${claims.oid}@${claims.tid}?${params}`,
      headers: {
        Origin: "https://m365.cloud.microsoft",
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64; rv:148.0) Gecko/20100101 Firefox/148.0",
        "X-RoutingParameter-SessionKey": conversationId,
      },
    };
  }

  const params = new URLSearchParams({
    chatsessionid: requestId,
    XRoutingParameterSessionKey: cfg.routingKey === "cid" ? conversationId : claims.oid,
    clientrequestid: requestId,
    "X-SessionId": sessionId,
  });
  if (cfg.conversationIdInQuery) params.set("ConversationId", conversationId);
  params.set("gptId", `${cfg.agentId}@MOS3`);
  if (cfg.temporaryChat) params.set("disableMemory", "1");
  if (cfg.queryConversationAction?.[turnIndex]) params.set("ConversationAction", cfg.queryConversationAction[turnIndex]);
  params.set("access_token", token);
  params.set("variants", cfg.variants ?? STREAMHUB_VARIANTS);
  params.set("source", cfg.querySource ?? "officeweb");
  params.set("product", "Office");
  params.set("agentHost", "Bizchat.FullScreen");
  params.set("licenseType", cfg.licenseType);
  params.set("isEdu", "false");
  params.set("agent", cfg.queryAgent ?? "Agent");
  params.set("scenario", cfg.scenario);

  return {
    url: `wss://substrate.svc.cloud.microsoft/m365Copilot/StreamHub/${claims.oid}@${claims.tid}?${params}`,
    headers: {
      Origin: "https://copilot.cloud.microsoft",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9",
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
    },
  };
}

function buildPayload(cfg, turnIndex, requestId, promptText) {
  const isFirst = cfg.isStartOfSession?.[turnIndex] ?? (turnIndex === 0);
  const clientInfo = {
    clientPlatform: "ccmcopilot-web",
    clientAppName: "Office",
    clientEntrypoint: "ccmcopilot-officeweb",
    clientSessionId: cfg.sessionId,
    ProductCategory: "Chat",
    clientAppType: "Web",
    productEntryPoint: "ChatPanel",
    deviceOS: "Windows",
    deviceType: "Desktop",
    clientPlatformVersion: "10",
  };
  const includeGpt = cfg.omitGptsOnFollowup && turnIndex > 0 ? false : true;
  const includeThreadGpt = cfg.omitThreadGptOnFollowup && turnIndex > 0 ? false : includeGpt;
  const convAction = cfg.conversationAction?.[turnIndex];
  const [titleId, relAgentId] = String(cfg.agentId).split(".");
  const gptEntry = {
    id: cfg.agentId,
    source: "MOS3",
    version: cfg.agentVersion || "1.0.0",
    ...(cfg.isExternalGpt ? { isExternal: true } : {}),
    ...(cfg.metaOSGlobalIdentifier ? {
      metaOSGlobalIdentifier: {
        metaOSSharedServicesTitleId: titleId,
        packageRelativeAgentId: relAgentId || "sentinelMcpDevAgent",
        teamsAppId: cfg.teamsAppId || (relAgentId === "sentinelMcpPinnedAgent"
          ? "4661d10d-1cd6-4dfd-a5e8-aaffeb5dbf56"
          : "a319e1aa-c348-4cbe-a48b-970c14ebeade"),
      },
    } : {}),
    clientOverrides: {
      capabilities: [],
      ...(cfg.deepResearchType ? { "deepResearchModels@odata.type": "Collection(String)" } : {}),
    },
  };

  if (cfg.transport === "chathub") {
    return {
      arguments: [{
        source: "officeweb",
        clientCorrelationId: requestId,
        sessionId: cfg.sessionId,
        optionsSets: cfg.optionsSets ?? [],
        streamingMode: "ConciseWithPadding",
        spokenTextMode: "None",
        options: {},
        extraExtensionParameters: {},
        allowedMessageTypes: BASE_ALLOWED,
        sliceIds: [],
        threadLevelGptId: includeGpt ? { id: cfg.agentId, source: "MOS3" } : {},
        traceId: requestId,
        isStartOfSession: isFirst,
        clientInfo: { ...clientInfo, clientPlatform: "mcmcopilot-web", clientEntrypoint: "mcmcopilot-officeweb" },
        message: {
          author: "user",
          inputMethod: "Keyboard",
          text: promptText,
          requestId,
          locationInfo: { timeZoneOffset: 1, timeZone: "Europe/Copenhagen" },
          locale: "en-gb",
          messageType: "Chat",
          experienceType: "Default",
          adaptiveCards: [],
          clientPreferences: {},
        },
        ...(includeGpt ? { gpts: [gptEntry] } : {}),
        tone: cfg.tone,
        isSbsSupported: true,
        renderReferencesBehindEOS: true,
        disconnectBehavior: "continue",
      }],
      invocationId: "0",
      target: "chat",
      type: 4,
    };
  }

  return {
    source: "officeweb",
    optionsSets: cfg.optionsSets ?? [],
    streamingMode: cfg.streamingMode ?? "ConciseV2",
    options: {},
    extraExtensionParameters: {},
    ...(convAction ? { conversationAction: convAction } : {}),
    allowedMessageTypes: cfg.allowedMessageTypes ?? BASE_ALLOWED,
    sliceIds: [],
    threadLevelGptId: includeThreadGpt ? { id: cfg.agentId, source: "MOS3" } : {},
    conversationId: cfg.conversationId,
    requestId,
    traceId: requestId,
    isStartOfSession: isFirst,
    clientInfo,
    message: {
      author: "user",
      inputMethod: "Keyboard",
      text: promptText,
      requestId,
      locationInfo: { timeZoneOffset: 1, timeZone: "Europe/Copenhagen" },
      locale: "en-us",
      messageType: "Chat",
      adaptiveCards: [],
      clientPreferences: {},
      clientInfo,
      ...(cfg.messageExperienceType ? { experienceType: cfg.messageExperienceType } : {}),
    },
    ...(includeGpt ? { gpts: [gptEntry] } : {}),
    ...(cfg.plugins !== undefined ? { plugins: cfg.plugins } : {}),
    ...(cfg.skillFlags ? {
      enableConfirmationDialogSkill: true,
      enableAgentAutoInvoke: true,
      enableMsgExtAuthSkill: true,
      enablePPCAuthSkill: true,
    } : {}),
    ...(cfg.extraChatFields || {}),
    tone: cfg.tone,
    disconnectBehavior: "continue",
  };
}

function openStreamHubSocket(url, headers) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    let handshakeDone = false;
    const listeners = new Set();
    ws.on("open", () => ws.send(JSON.stringify({ protocol: "json", version: 1 }) + RS));
    ws.on("message", (data) => {
      for (const f of data.toString().split(RS).filter(Boolean)) {
        let parsed;
        try { parsed = JSON.parse(f); } catch { continue; }
        if (!handshakeDone) {
          handshakeDone = true;
          resolve({
            ws,
            onFrame: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
            close: () => { try { ws.close(); } catch {} },
          });
          continue;
        }
        if (parsed.type === 6) ws.send(JSON.stringify({ type: 6 }) + RS);
        for (const fn of listeners) fn(parsed);
      }
    });
    ws.on("error", reject);
  });
}

async function runTurnOnSocket(sock, cfg, turnIndex, promptText, subscribeAction, isChatHub) {
  const requestId = crypto.randomUUID();
  const logOff = readLogOffset();
  const t0 = Date.now();
  const frames = [];
  const itemTypes = [];
  const messageTypes = new Set();
  const contentOrigins = new Set();
  let result = null;
  let turnCountServer = null;
  let text = "";
  let reasoning = "";
  let cursorTarget = "";
  const streamTexts = new Map();

  const done = new Promise((resolve) => {
    let settled = false;
    let endGrace = null;
    const timer = setTimeout(() => finish("timeout"), 90_000);
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(endGrace);
      off();
      const deltaText = [...streamTexts.values()].filter(Boolean).join("\n\n");
      const finalOut = deltaText.length >= text.length ? deltaText : text;
      const mcp = readLogDelta(logOff);
      resolve({
        turnIndex,
        requestId,
        elapsedMs: Date.now() - t0,
        error: err ?? null,
        result,
        turnCountServer,
        itemTypes: [...new Set(itemTypes)],
        messageTypes: [...messageTypes],
        contentOrigins: [...contentOrigins],
        mcpMethods: mcp.methods,
        text: finalOut,
        reasoning,
        frameCount: frames.length,
        frames,
      });
    };

    const ingestMsg = (m) => {
      if (!m || typeof m !== "object") return;
      if (m.author === "bot") {
        if (m.contentOrigin) contentOrigins.add(m.contentOrigin);
        if (m.messageType) messageTypes.add(m.messageType);
        if (typeof m.turnCount === "number") turnCountServer = m.turnCount;
        if (m.contentOrigin === "ChainOfThoughtSummary" && typeof m.text === "string") {
          reasoning = m.text;
        }
        if (!m.messageType && typeof m.text === "string" && m.text.length > text.length) {
          text = m.text;
        }
      }
    };

    const off = sock.onFrame((parsed) => {
      frames.push(parsed);
      if (isChatHub) {
        if (Array.isArray(parsed.arguments)) {
          for (const a of parsed.arguments) {
            if (typeof a?.writeAtCursor === "string") {
              streamTexts.set(cursorTarget, (streamTexts.get(cursorTarget) ?? "") + a.writeAtCursor);
            }
            if (Array.isArray(a?.messages)) a.messages.forEach(ingestMsg);
          }
        }
        if (parsed.type === 2) {
          const it = Array.isArray(parsed.item) ? parsed.item[0] : parsed.item;
          if (it?.messages) it.messages.forEach(ingestMsg);
          if (typeof it?.turnCount === "number") turnCountServer = it.turnCount;
          if (it?.result) result = it.result;
          finish(null);
        } else if (parsed.type === 3 || parsed.type === 7) {
          finish(parsed.error ?? null);
        }
        return;
      }

      if (parsed.type === 2 && parsed.item) {
        const item = parsed.item;
        if (item.requestId && normalizeRid(item.requestId) !== normalizeRid(requestId)) {
          return;
        }
        if (item.type) itemTypes.push(item.type);
        if (item.type === "message_part" && item.argument) {
          const a = item.argument;
          const cid = typeof a.cursor?.j === "string" ? a.cursor.j.match(/^\$\['([^']+)'\]/)?.[1] : undefined;
          if (cid) cursorTarget = cid;
          if (Array.isArray(a.messages)) {
            for (const m of a.messages) {
              ingestMsg(m);
              if (m?.messageType === "EndOfRequest" && !endGrace) {
                endGrace = setTimeout(() => finish(null), 5000);
              }
              if (m?.author === "bot" && cid && m.messageId === cid && !m.messageType && typeof m.text === "string") {
                streamTexts.set(cid, m.text);
              }
            }
          }
          if (typeof a.w === "string") {
            streamTexts.set(cursorTarget, (streamTexts.get(cursorTarget) ?? "") + a.w);
          }
        } else if (item.type === "request_end") {
          result = item.outcome ?? null;
          finish(null);
        } else if (item.type === "error") {
          result = item;
          finish(item.errorCode || item.errorCategory || "streamhub_error");
        }
      } else if (parsed.type === 3 || parsed.type === 7) {
        finish(parsed.error ?? null);
      }
    });

    if (isChatHub) {
      const chatMsg = buildPayload(cfg, turnIndex, requestId, promptText);
      const metrics = {
        arguments: [{ Timestamps: { ConnectionStart: new Date().toISOString(), UserInputStart: new Date().toISOString(), ConnectionEstablished: new Date().toISOString(), UserInputSubmit: new Date().toISOString() } }],
        target: "Metrics",
        type: 1,
      };
      sock.ws.send(JSON.stringify(chatMsg) + RS + JSON.stringify(metrics) + RS);
    } else {
      const topicId = `/conversations/${cfg.conversationId}`;
      const sendItem = (it) => sock.ws.send(JSON.stringify({ invocationId: "0", item: { ...it, noteId: crypto.randomUUID() }, type: 2 }) + RS);
      if (cfg.openStreamPerTurn || turnIndex === 0 || !cfg.reuseSocket) {
        sock.ws.send(
          JSON.stringify({ type: 6 }) + RS +
          JSON.stringify({ arguments: [], invocationId: "1", streamIds: ["0"], target: "stream", type: 4 }) + RS,
        );
      }
      if (subscribeAction) {
        sendItem({
          type: "subscribe",
          topicId,
          ...(subscribeAction === "omit_action" ? {} : { action: subscribeAction }),
        });
      }
      const chatStreamRequest = buildPayload(cfg, turnIndex, requestId, promptText);
      sendItem({ type: "chat_request", chatStreamRequest, topicId });
    }
  });

  const res = await done;
  if (res.result?.value === "Throttled" || res.result?.code === "PerUserThrottled") recordThrottle();
  return res;
}

const ARMS = {
  "chathub-pinned": {
    transport: "chathub",
    tone: "Gpt_63_Astra_Reasoning",
    scenario: "OfficeWebIncludedCopilot",
    licenseType: "Starter",
    temporaryChat: true,
    metaOSGlobalIdentifier: true,
    isStartOfSession: [true, false],
    subscribeMode: ["create", "create"],
  },
  "streamhub-pinned": {
    transport: "streamhub",
    tone: "Gpt_63_Astra_Reasoning",
    scenario: "OfficeWebIncludedCopilot",
    licenseType: "Starter",
    temporaryChat: true,
    metaOSGlobalIdentifier: true,
    isStartOfSession: [true, false],
    subscribeMode: ["create", "create"],
  },
  "chathub-ctrl": {
    transport: "chathub",
    tone: "Gpt_63_Astra_Reasoning",
    scenario: "OfficeWebIncludedCopilot",
    licenseType: "Starter",
    temporaryChat: true,
    isStartOfSession: [true, false],
    subscribeMode: ["create", "create"],
  },
  "s1-astra": {
    transport: "streamhub",
    tone: "Gpt_63_Astra_Reasoning",
    scenario: "OfficeWebIncludedCopilot",
    licenseType: "Starter",
    temporaryChat: true,
    isStartOfSession: [true, false],
    subscribeMode: ["create", "create"],
  },
  "s2-start-true": {
    transport: "streamhub",
    tone: "Gpt_63_Astra_Reasoning",
    scenario: "OfficeWebIncludedCopilot",
    licenseType: "Starter",
    temporaryChat: true,
    isStartOfSession: [true, true],
    subscribeMode: ["create", "create"],
  },
  "s3-reuse-ws": {
    transport: "streamhub",
    tone: "Gpt_63_Astra_Reasoning",
    scenario: "OfficeWebIncludedCopilot",
    licenseType: "Starter",
    temporaryChat: true,
    reuseSocket: true,
    isStartOfSession: [true, false],
    subscribeMode: ["create", null],
  },
  "s4-no-disable-mem": {
    transport: "streamhub",
    tone: "Gpt_63_Astra_Reasoning",
    scenario: "OfficeWebIncludedCopilot",
    licenseType: "Starter",
    temporaryChat: false,
    isStartOfSession: [true, false],
    subscribeMode: ["create", "create"],
  },
  "s5-skill-cid-query": {
    transport: "streamhub",
    tone: "Gpt_63_Astra_Reasoning",
    scenario: "OfficeWebIncludedCopilot",
    licenseType: "Starter",
    temporaryChat: true,
    conversationIdInQuery: true,
    routingKey: "cid",
    skillFlags: true,
    deepResearchType: true,
    isStartOfSession: [true, false],
    subscribeMode: ["create", "create"],
  },
  "s6-midgard-full": {
    transport: "streamhub",
    tone: "Gpt_63_Astra_Reasoning",
    scenario: "OfficeWebIncludedCopilot",
    licenseType: "Starter",
    temporaryChat: true,
    conversationIdInQuery: false,
    routingKey: "oid",
    skillFlags: true,
    deepResearchType: true,
    messageExperienceType: "Default",
    optionsSets: [
      "enterprise_flux_web",
      "enterprise_flux_work",
      "enable_request_response_interstitials",
      "enterprise_flux_image",
      "enterprise_toolbox_with_skdsstore",
      "enterprise_toolbox_with_skdsstore_search_message_extensions",
      "enable_ME_auth_interstitial",
      "teams_action_message_extensions_enable",
      "enable_confirmation_interstitial",
      "enable_plugin_auth_interstitial",
      "enable_response_action_processing",
      "teams_search_me_annotation_card_json_enable",
      "enterprise_flux_work_gptv",
      "enable_image_logging_gptv_compliant",
      "imglogcwcgptv",
      "evaluation_data_extension",
      "code_interpreter_matplotlib_patching",
      "code_interpreter_interactive_charts",
      "cwc_code_interpreter_citation_fix",
      "enterprise_code_interpreter_citation_fix",
      "cwc_code_interpreter_interactive_charts_inline_image",
      "enterprise_pagination_support",
      "search_result_progress_messages_with_search_queries",
    ],
    variants: [
      VARIANTS,
      "streamhub11",
      "feature.enablestreamhubstop",
      "feature.TextBasedSubscription",
      "feature.UseChatStream",
      "feature.enablesubscribe",
      "feature.ForcePubSubStream",
      "feature.EnablePubSub",
      "feature.EnableAuthErrorMessage",
      "feature.EnableCIQDesktopDisplay",
      "feature.enableescapehatchfluxv4",
      "feature.EnableFluxV4CopilotActivityNotifications",
      "feature.EnableTurnStateResolver",
      "feature.IsStoringUserMessageAtTurnBeginEnabled",
      "feature.IsReconnectReplayEnabled",
      "feature.enableFluxV4Auto",
      "feature.enableFluxV4DeepWork",
      "feature.includeExternal",
      "feature.EnableCotReasoningIdRehydrationKey",
      "feature.enableFluxV4",
      "feature.fluxv3orleans",
      "feature.EnableHelixForWork",
      "feature.forcepubsubrelaxed",
    ].join(","),
    isStartOfSession: [true, false],
    subscribeMode: ["create", "create"],
  },
  "s7-continue-action": {
    transport: "streamhub",
    tone: "Gpt_63_Astra_Reasoning",
    scenario: "OfficeWebIncludedCopilot",
    licenseType: "Starter",
    temporaryChat: true,
    metaOSGlobalIdentifier: true,
    skillFlags: true,
    deepResearchType: true,
    messageExperienceType: "Default",
    queryConversationAction: ["Create", undefined],
    conversationAction: [undefined, "Continue"],
    variants: `${STREAMHUB_VARIANTS},feature.EnableSendingNotFoundForChatConversation,feature.EnableBypassCacheForContinueConversation`,
    isStartOfSession: [true, false],
    subscribeMode: ["create", "omit_action"],
  },
  "s8-omit-gpts-t1": {
    transport: "streamhub",
    tone: "Gpt_63_Astra_Reasoning",
    scenario: "OfficeWebIncludedCopilot",
    licenseType: "Starter",
    temporaryChat: true,
    metaOSGlobalIdentifier: true,
    omitGptsOnFollowup: true,
    omitThreadGptOnFollowup: false,
    isStartOfSession: [true, false],
    subscribeMode: ["create", "create"],
  },
  "s9-sub-no-action-t1": {
    transport: "streamhub",
    tone: "Gpt_63_Astra_Reasoning",
    scenario: "OfficeWebIncludedCopilot",
    licenseType: "Starter",
    temporaryChat: true,
    metaOSGlobalIdentifier: true,
    isStartOfSession: [true, false],
    subscribeMode: ["create", "omit_action"],
  },
  "s8b-omit-gpts-t1": {
    transport: "streamhub",
    tone: "Gpt_63_Astra_Reasoning",
    scenario: "OfficeWebIncludedCopilot",
    licenseType: "Starter",
    temporaryChat: true,
    metaOSGlobalIdentifier: true,
    skillFlags: true,
    deepResearchType: true,
    messageExperienceType: "Default",
    queryConversationAction: ["Create", undefined],
    conversationAction: [undefined, "Continue"],
    omitGptsOnFollowup: true,
    omitThreadGptOnFollowup: false,
    isStartOfSession: [true, false],
    subscribeMode: ["create", "omit_action"],
  },
  "s10-magic": {
    transport: "streamhub",
    tone: "Magic",
    scenario: "OfficeWebIncludedCopilot",
    licenseType: "Starter",
    temporaryChat: true,
    isStartOfSession: [true, false],
    subscribeMode: ["create", "create"],
  },
  "s11-continue-reuse": {
    transport: "streamhub",
    tone: "Gpt_63_Astra_Reasoning",
    scenario: "OfficeWebIncludedCopilot",
    licenseType: "Starter",
    temporaryChat: true,
    reuseSocket: true,
    metaOSGlobalIdentifier: true,
    skillFlags: true,
    deepResearchType: true,
    messageExperienceType: "Default",
    queryConversationAction: ["Create", undefined],
    conversationAction: [undefined, "Continue"],
    variants: `${STREAMHUB_VARIANTS},feature.EnableSendingNotFoundForChatConversation,feature.EnableBypassCacheForContinueConversation`,
    isStartOfSession: [true, false],
    subscribeMode: ["create", null],
  },
  "s12-plugin-with-gpt": {
    transport: "streamhub",
    tone: "Gpt_63_Astra_Reasoning",
    scenario: "OfficeWebIncludedCopilot",
    licenseType: "Starter",
    temporaryChat: true,
    metaOSGlobalIdentifier: true,
    skillFlags: true,
    deepResearchType: true,
    messageExperienceType: "Default",
    extraChatFields: { enablePluginsWithGpt: true, plugins: [] },
    isStartOfSession: [true, false],
    subscribeMode: ["create", "create"],
  },
};

const args = parseArgs();
// Ablations of s6-midgard-full (the StreamHub arm that kept tools on T1 with --harness, 2026-12-20).
{
  const s6 = ARMS["s6-midgard-full"];
  const s1 = ARMS["s1-astra"];
  ARMS["a1-s1+variants"] = { ...s1, variants: s6.variants };
  ARMS["a2-s1+options"] = { ...s1, optionsSets: s6.optionsSets };
  ARMS["a3-s1+variants+options"] = { ...s1, variants: s6.variants, optionsSets: s6.optionsSets };
  ARMS["a4-s1+flags"] = { ...s1, conversationIdInQuery: false, routingKey: "oid", skillFlags: true, deepResearchType: true, messageExperienceType: "Default" };
  // --vslice=a-b: s1 + base VARIANTS + s6's extra variants [a,b) (bisection).
  if (args.vslice) {
    const [a, b] = args.vslice.split("-").map(Number);
    const extra = s6.variants.split(",").slice(VARIANTS.split(",").length);
    ARMS[`v-${args.vslice}`] = { ...s1, variants: [VARIANTS, ...extra.slice(a, b)].join(",") };
    console.error(`[probe] vslice extras: ${extra.slice(a, b).join(",")}`);
  }
}
const armName = args.arm || "s1-astra";
const arm = ARMS[armName];
if (!arm) {
  console.error(`Unknown arm ${armName}. Available: ${Object.keys(ARMS).join(", ")}`);
  process.exit(1);
}

const token = await getToken();
const claims = decodeJwt(token);
const cfg = {
  ...arm,
  // --opus48: Claude_Opus on the included scenario (= Opus 4.8). Explicit flags win.
  tone: args.tone || (args.opus48 ? "Claude_Opus" : arm.tone),
  scenario: args.scenario || (args.opus48 ? "OfficeWebIncludedCopilot" : arm.scenario),
  licenseType: args.license || (args.opus48 ? "Starter" : arm.licenseType),
  // --xvariants=a,b: append to the arm's variants (or the base VARIANTS).
  ...(args.xvariants ? { variants: `${arm.variants || VARIANTS},${args.xvariants}` } : {}),
  agentId: args.agent || (args.harness ? HARNESS_AGENT_ID : DEV_AGENT_ID),
  agentVersion: args.version || "1.0.0",
  teamsAppId: args.teamsAppId,
  token,
  claims,
  sessionId: crypto.randomUUID(),
  conversationId: crypto.randomUUID(),
};

// --wrongtool: each turn names one specific tool; the bridge log (tool=… cid=<probe cid>) shows which one was actually called.
if (args.wrongtool) {
  args.p0 ??= "Use ONLY the workspace read tool (not bash, not grep) to read /etc/hosts lines 1-3 and print them exactly.";
  args.p1 ??= "Now use ONLY the workspace grep tool (not bash, not read) to search /etc/hosts for 'localhost' and print the matches exactly.";
}
// --turns=3: add a third same-conversation turn (isStart=false, subscribe like turn 1).
if (Number(args.turns) === 3) {
  args.p2 ??= args.harness ? "Call the workspace bash tool a third time to run `date +%s` and print its exact output. If unavailable say so exactly." : "Call the tool again and print its exact value.";
  cfg.isStartOfSession = [...cfg.isStartOfSession.slice(0, 2), false];
  cfg.subscribeMode = [...cfg.subscribeMode.slice(0, 2), cfg.subscribeMode[1]];
}
const prompts = [
  args.p0 || (args.harness ? HARNESS_P0 : "Call get_magic_sentinel tool right now and print its exact value. Do not guess."),
  args.p1 || (args.harness ? HARNESS_P1 : "Now call get_magic_sentinel tool a second time and print its exact value. Do not reuse the previous result; invoke the tool again."),
  ...(args.p2 ? [args.p2] : []),
];

console.log(`[probe] arm=${armName} transport=${cfg.transport} tone=${cfg.tone} cid=${cfg.conversationId}`);
const results = [];
let sharedSock = null;

for (let i = 0; i < prompts.length; i++) {
  if (process.env.M365_AVOID_THROTTLING !== "0") {
    await awaitTurnBudget({ cfg: { ...budgetConfig(), enabled: true }, logged: LOG_PATH });
  }
  recordTurn();
  // Persist the turn so the proxy's awaitTurnBudget (and later probe runs) see it:
  // turn-budget.ts scans debug*.log under ~/.config/opencode-m365 for `[session] Chat turn`.
  try {
    appendFileSync(join(process.env.HOME, ".config/opencode-m365/debug-probe.log"),
      `[${new Date().toISOString()}] [INFO] [probe] [session] Chat turn (probe arm=${armName} cid=${cfg.conversationId} turn=${i})\n`);
  } catch {}
  const rid = crypto.randomUUID();
  const { url, headers } = buildUrlAndHeaders(cfg, i, rid);
  const sock = cfg.reuseSocket && sharedSock ? sharedSock : await openStreamHubSocket(url, headers);
  if (cfg.reuseSocket && !sharedSock) sharedSock = sock;

  const sub = cfg.subscribeMode[i];
  const r = await runTurnOnSocket(sock, cfg, i, prompts[i], sub, cfg.transport === "chathub");
  results.push(r);
  console.log(`\n--- Turn ${i} (isStart=${cfg.isStartOfSession[i]}, sub=${sub}, reuseSock=${!!cfg.reuseSocket}) ---`);
  console.log(`elapsed=${r.elapsedMs}ms turnCountServer=${r.turnCountServer} result=${JSON.stringify(r.result)}`);
  console.log(`mcpMethods=${JSON.stringify(r.mcpMethods)} contentOrigins=${JSON.stringify(r.contentOrigins)} msgTypes=${JSON.stringify(r.messageTypes)}`);
  if (r.reasoning) console.log(`reasoning: ${r.reasoning.slice(0, 300)}`);
  console.log(`text: ${JSON.stringify(r.text.slice(0, 500))}`);
  if (!cfg.reuseSocket) sock.close();
}
if (sharedSock) sharedSock.close();

mkdirSync(".probe-runtime/streamhub-probes", { recursive: true });
const outFile = `.probe-runtime/streamhub-probes/${Date.now()}_${armName}.json`;
writeFileSync(outFile, JSON.stringify({ armName, cid: cfg.conversationId, results }, null, 2));
console.log(`\nSaved -> ${outFile}`);
