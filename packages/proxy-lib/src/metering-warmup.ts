// Metering warmup: one free turn per enabled profile when the proxy starts (and
// for a profile added later), so the dashboard starts from a fresh reading of
// every profile's allowances, not from whatever metering.json an earlier run
// left. Later readings come from the proxy's own Chathub turns.
//
// The turn is scripts/metering.mjs's: agent-less `Magic` (the web client's
// "Auto"), on Chathub under the paid scenario, whose final item carries
// `throttling.metering`; session.ts saves it to the profile's metering.json.
// `Magic` lowered no allowance (docs/hypotheses.md §65 F184). Each turn opens a
// fresh thread, and the throttle counts threads (§9 F13), so profiles go one at
// a time, `M365_METERING_WARMUP_GAP_MS` apart (default 15 s), and each profile
// is tried at most once per process. `M365_METERING_WARMUP=0` turns it off.
// The dashboard's Refresh button (POST /dashboard/refresh) reruns the sweep over
// every enabled profile on demand (`force`), even with the startup sweep off.
import { setTimeout as sleep } from "node:timers/promises";
import { CopilotSession, createLogger, envFlag, getToken, profileAccount, readMetering, runInAccount, type EnvLike } from "@m365-copilot/core";

const log = createLogger("metering-warmup");

const PAID_CHATHUB = { transport: "chathub", scenario: "OfficeWebPaidCopilot", licenseType: "Premium" } as const;
const PROMPT = "Reply with exactly the single word: pong";

export interface WarmupState {
  running: boolean;
  /** The profile whose turn is in flight. */
  current?: string;
  done: number;
  total: number;
}

const tried = new Set<string>();
let state: WarmupState = { running: false, done: 0, total: 0 };

export function meteringWarmupState(): WarmupState {
  return state;
}

/** Start (in the background) a warmup turn for each named profile not tried in
 *  this process, or for every named profile with `force`; a no-op while one is
 *  running. `turn` is the test seam for the M365 call. */
export function warmMetering(
  names: readonly string[],
  env: EnvLike = process.env,
  turn: (name: string) => Promise<void> = meteringTurn,
  opts: { force?: boolean } = {},
): Promise<void> | null {
  if (state.running || (!opts.force && !envFlag("M365_METERING_WARMUP", true, env))) return null;
  const todo = opts.force ? [...names] : names.filter((n) => !tried.has(n));
  if (todo.length === 0) return null;
  const gap = Number(env.M365_METERING_WARMUP_GAP_MS ?? 15_000);
  state = { running: true, done: 0, total: todo.length };
  return (async () => {
    for (const name of todo) {
      if (state.done > 0 && gap > 0) await sleep(gap);
      tried.add(name);
      state = { ...state, current: name };
      try {
        await turn(name);
        log.info(`${name}: metering ${readMetering(profileAccount(name)) ? "recorded" : "not reported by the turn"}`);
      } catch (err) {
        log.error(`${name}: metering turn failed: ${(err as Error).message}`);
      }
      state = { ...state, done: state.done + 1 };
    }
  })().finally(() => {
    state = { running: false, done: state.done, total: state.total };
  });
}

async function meteringTurn(name: string): Promise<void> {
  await runInAccount(profileAccount(name), async () => {
    const token = await getToken();
    const stream = await new CopilotSession().chat(token, PROMPT, "m365-copilot", AbortSignal.timeout(120_000), { route: PAID_CHATHUB });
    for await (const _delta of stream) {
      // drained; session.ts records the metering from the final item
    }
  });
}

/** For tests: forget which profiles were tried. */
export function resetMeteringWarmup(): void {
  tried.clear();
  state = { running: false, done: 0, total: 0 };
}
