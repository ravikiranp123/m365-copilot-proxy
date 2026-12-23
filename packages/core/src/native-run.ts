/**
 * The native-MCP turn runner, split out of ModelSession so model.ts carries a
 * single field + delegating accessors (merge-friendly). A `NativeRunner` holds
 * the native CopilotSession and the per-conversation native turn count; it is
 * created once per ModelSession and reused across turns and reconnects.
 */

import { CopilotSession } from "./session.js";
import { currentAccount } from "./account-scope.js";
import { createLogger } from "./log.js";
import type { CopilotStream } from "./copilot.js";

const log = createLogger("native-run");

/** What the runner needs from the ModelSession that owns it. */
export interface NativeRunHost {
  readonly nativeMcpAgentId: string | undefined;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly temporaryChat: boolean;
  resolveToken(): Promise<string>;
}

export interface NativeRunTurnOptions {
  reasoningEffort?: string;
  onReasoning?: (delta: string, messageId?: string) => void;
}

/**
 * Runs the native-MCP turns for one ModelSession: the sideloaded declarative
 * agent is attached and its tools reach the model through Microsoft's own
 * discovery (callbacks to the proxy's `/mcp` endpoint). The returned stream
 * carries only the model's prose; tool calls arrive out of band on `/mcp`.
 */
export class NativeRunner {
  private session: CopilotSession | null = null;
  private turnCountInConversation = 0;

  constructor(private readonly host: NativeRunHost) {}

  /** Whether the host has a native agent configured. */
  get enabled(): boolean {
    return !!this.host.nativeMcpAgentId;
  }

  /** Native turns started in the current conversation (reset by `reset()`). */
  get turnCount(): number {
    return this.turnCountInConversation;
  }

  /** Drop the native session and the per-conversation turn count (on
   *  newConversation). A plain reconnect keeps the count. */
  reset(opts: { conversation?: boolean } = {}): void {
    this.session = null;
    if (opts.conversation) this.turnCountInConversation = 0;
  }

  async run(text: string, model: string, signal?: AbortSignal, turn: NativeRunTurnOptions = {}): Promise<CopilotStream> {
    // The profile serving this turn attaches its own native agent, falling back
    // to the env/pool default the host was built with (so profiles off is
    // unchanged).
    const agentId = currentAccount().nativeMcpAgentId ?? this.host.nativeMcpAgentId;
    if (!agentId) throw new Error("runNative called without a native MCP agent id");
    const token = await this.host.resolveToken();
    if (!this.session) {
      this.session = new CopilotSession({
        agentId,
        nativeMcp: true,
        sessionId: this.host.sessionId,
        conversationId: this.host.conversationId,
        temporaryChat: this.host.temporaryChat,
      });
    }
    this.turnCountInConversation++;
    log.info(`runNative: model=${model}, agent=${agentId}, turn=${this.session.turnCount}, cid=${this.host.conversationId}`);
    return this.session.chat(token, text, model, signal, {
      onReasoning: turn.onReasoning,
      reasoningEffort: turn.reasoningEffort,
    });
  }
}
