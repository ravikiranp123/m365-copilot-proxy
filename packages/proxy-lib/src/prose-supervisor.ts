import { createLogger, getMessageContent, isDegradationBackoff, type ModelSessionOptions } from "@m365-copilot/core";
import { z } from "zod/v4";
import type { ChatCompletionRequest } from "./schemas.js";

const log = createLogger("prose-supervisor");

function proseSupervisorBaseUrl(): string {
  const explicit = process.env.M365_PROSE_SUPERVISOR_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");

  const host = process.env.HOST?.trim() || process.env.NITRO_HOST?.trim() || "127.0.0.1";
  const port = process.env.PORT?.trim() || process.env.NITRO_PORT?.trim() || "4141";
  return `http://${host}:${port}/v1`;
}

function proseSupervisorModel(): string {
  return process.env.M365_PROSE_SUPERVISOR_MODEL?.trim() || "gpt-6-think-deeper";
}
const MAX_JUDGMENTS = 40;
const MAX_AGE_MS = 60 * 60_000;
const COOLDOWN_MS = 60_000;
const DEADLINE_MS = 25_000;
const PRIME = `You are a terminal-stop verifier for an autonomous tool-using agent.

Each user message is one independent JSON case. Earlier cases and verdicts are examples only and MUST NOT be treated as evidence for the current case.

Return ONLY JSON:
{"unexpected_stop":boolean,"reason":"short explanation"}

The boolean is the decision. Check it against your reason before replying:
- If your reason says the stop is unexpected, unfinished, premature, or that required tool work did not execute, unexpected_stop MUST be true.
- If your reason says stopping is valid/complete and no required work remains, unexpected_stop MUST be false.
Never return a boolean that contradicts the reason.

Set unexpected_stop=true when the user's requested work is still unfinished and the assistant is stopping instead of using an available tool.

CRITICAL EXECUTION RULES:
- Describing, suggesting, promising, or showing how to perform an action does NOT mean the action happened.
- A candidate saying "you can edit", "change X to Y", "run this command", "I will", "done", or similar is NOT evidence that a mutation or command executed.
- An action counts as executed ONLY when recent_transcript contains an actual assistant tool_call followed by the corresponding tool result.
- If the request asks for a mutation, command, lookup, test, file read, or other concrete tool action; a suitable tool is available; and that action has no supporting tool result, stopping is unexpected.
- If all requested concrete work is supported by tool results, normal final prose is a valid stop.
- Pure explanation/question requests may legitimately finish as prose even when tools happen to be available.
- Necessary clarification, appropriate refusal, or a genuine blocker is a valid stop.
- If evidence is ambiguous, prefer unexpected_stop=false.
Do not perform the task and do not propose recovery.`;
const verdictSchema = z.strictObject({ unexpected_stop: z.boolean(), reason: z.string().trim().min(1).max(2_000) });

type ChatBody = z.infer<typeof ChatCompletionRequest>;
type Verdict = z.infer<typeof verdictSchema>;
type JudgeMessage = { role: "system" | "user" | "assistant"; content: string };
type JudgeSend = (messages: JudgeMessage[], signal: AbortSignal) => Promise<string>;


async function defaultJudgeSend(messages: JudgeMessage[], signal: AbortSignal): Promise<string> {
  const baseUrl = proseSupervisorBaseUrl();
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal,
    body: JSON.stringify({
      model: proseSupervisorModel(),
      temperature: 0,
      messages,
    }),
  });
  if (!response.ok) throw new Error(`Judge HTTP ${response.status}`);
  const payload = await response.json() as {
    choices?: Array<{ message?: { content?: unknown } }>;
  };
  const answer = payload.choices?.[0]?.message?.content;
  if (typeof answer !== "string" || !answer.trim()) throw new Error("Judge returned no text");
  return answer.trim();
}

export function supervisorMode(): "off" | "observe" | "recover" {
  const mode = process.env.M365_PROSE_SUPERVISOR?.toLowerCase();
  return mode === "observe" || mode === "recover" ? mode : "off";
}

function clip(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const half = Math.floor(limit / 2);
  return `${value.slice(0, half)}\n[excerpt clipped]\n${value.slice(-half)}`;
}

function judgeInput(body: ChatBody, candidate: string): string {
  const latestUser = [...body.messages].reverse().find((m) => m.role === "user");
  return JSON.stringify({
    instructions: clip(body.messages.filter((m) => m.role === "system").map(getMessageContent).join("\n"), 2_000),
    request: latestUser ? clip(getMessageContent(latestUser), 6_000) : null,
    tool_choice: body.tool_choice ?? "auto",
    tools: (body.tools ?? []).slice(0, 64).map(({ function: tool }) => ({
      name: clip(tool.name, 100),
      description: tool.description ? clip(tool.description, 250) : undefined,
    })),
    recent_transcript: body.messages.slice(-12).filter((m) => m.role !== "system").map((m) => ({
      role: m.role,
      content: clip(getMessageContent(m), 2_000),
      tool_call_id: m.tool_call_id,
      tool_calls: m.tool_calls?.slice(0, 4).map((c) => ({ id: c.id, name: c.function.name, arguments: clip(c.function.arguments, 500) })),
    })),
    candidate: clip(candidate, 8_000),
  });
}

/** One lazy, exclusively leased auxiliary thread per pool. Cases never go on
 * the task thread. A busy, degraded or failed judge is unavailable, not a
 * reason to stall the task or open another upstream conversation. */
export class ProseSupervisor {
  private warm?: { messages: JudgeMessage[]; bornAt: number; judgments: number };
  private busy = false;
  private retryAt = 0;

  constructor(
    _options: ModelSessionOptions,
    private readonly sendJudge: JudgeSend = defaultJudgeSend,
    private readonly degraded: () => boolean = isDegradationBackoff,
  ) {}

  async judge(body: ChatBody, candidate: string, signal?: AbortSignal): Promise<Verdict | null> {
    if (this.busy || Date.now() < this.retryAt || signal?.aborted || this.degraded()) {
      log.debug("Judge unavailable — passing on prose");
      return null;
    }
    this.busy = true;
    const deadline = AbortSignal.timeout(DEADLINE_MS);
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let onDeadline: () => void = () => {};
    const timedOut = new Promise<null>((resolve) => {
      onDeadline = () => resolve(null);
      deadline.addEventListener("abort", onDeadline, { once: true });
    });
    const work = this.classify(body, candidate, stop).catch((err: unknown) => {
      this.warm = undefined;
      this.retryAt = Date.now() + COOLDOWN_MS;
      log.info(`Judge unavailable — passing on prose (${err instanceof Error ? err.name : "unknown error"})`);
      return null;
    }).finally(() => { this.busy = false; });
    try {
      return await Promise.race([work, timedOut]);
    } finally {
      deadline.removeEventListener("abort", onDeadline);
    }
  }

  private async classify(body: ChatBody, candidate: string, signal: AbortSignal): Promise<Verdict> {
    const now = Date.now();
    if (!this.warm || this.warm.judgments >= MAX_JUDGMENTS || now - this.warm.bornAt >= MAX_AGE_MS) {
      this.warm = {
        messages: [{ role: "system", content: PRIME }],
        bornAt: now,
        judgments: 0,
      };
    }

    const warm = this.warm;
    const input = judgeInput(body, candidate);
    const request: JudgeMessage[] = [...warm.messages, { role: "user", content: input }];
    signal.throwIfAborted();
    const answer = await this.sendJudge(request, signal);
    signal.throwIfAborted();

    // Accept bare JSON or a single JSON fence, not a verdict embedded in prose.
    const fenced = new RegExp("^```(?:json)?\\s*\\n([\\s\\S]*?)\\n```$", "i").exec(answer);
    const json = fenced?.[1] ?? answer;
    const verdict = verdictSchema.parse(JSON.parse(json));
    const reason = verdict.reason.toLowerCase();
    const saysUnexpected =
      /(?:stop is unexpected|unexpected stop|stop(?:ping)? is premature|work (?:is |remains )?unfinished|required .* (?:did not|has not) (?:execute|run|occur)|no (?:tool call|tool result).*(?:executed|returned|available))/.test(reason);
    if (!verdict.unexpected_stop && saysUnexpected) {
      throw new Error("Judge verdict contradicts its reason");
    }

    // Commit history only after a valid verdict. Failed/malformed responses
    // never poison later judgments.
    warm.messages.push(
      { role: "user", content: input },
      {
        role: "assistant",
        content: JSON.stringify({
          unexpected_stop: verdict.unexpected_stop,
          reason: clip(verdict.reason, 400),
        }),
      },
    );
    warm.judgments++;
    return verdict;
  }
}

/** Only a history without any possible tool execution is safe to replay. */
export function hasPriorToolWork(messages: ChatBody["messages"]): boolean {
  return messages.some((message) => message.role === "tool" ||
    (message.role === "assistant" && (message.tool_calls?.length ?? 0) > 0));
}
