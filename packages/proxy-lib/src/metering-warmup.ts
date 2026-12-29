// Metering warmup: one free turn per enabled profile when the proxy starts (and
// for a profile added later), so the dashboard starts from a fresh reading of
// every profile's allowances, not from whatever metering.json an earlier run
// left. Later readings come from the proxy's own Chathub turns.
//
// The turn is core's `readMetering`: Chathub under the paid scenario on a tone
// M365 refuses itself (METERING_ROUTE), in a temporary chat that is deleted
// after; its final item carries `throttling.metering`, which session.ts saves
// to the profile's metering.json. It lowers no allowance (§78 F237). Each turn opens a
// fresh thread, and the throttle counts threads (§9 F13), so profiles go one at
// a time, `M365_METERING_WARMUP_GAP_MS` apart (default 15 s), and each profile
// is tried at most once per process. `M365_METERING_WARMUP=0` turns it off.
// The dashboard's Refresh button (POST /dashboard/refresh) reruns the sweep over
// every enabled profile on demand (`force`), even with the startup sweep off.
import { setTimeout as sleep } from "node:timers/promises";
import { createLogger, envFlag, getToken, profileAccount, readMetering, readMeteringSnapshot, runInAccount, type EnvLike } from "@m365-copilot/core";

const log = createLogger("metering-warmup");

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
        log.info(`${name}: metering ${readMeteringSnapshot(profileAccount(name)) ? "recorded" : "not reported by the turn"}`);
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
    await readMetering(await getToken()); // session.ts records the map for the current profile
  });
}

/** For tests: forget which profiles were tried. */
export function resetMeteringWarmup(): void {
  tried.clear();
  state = { running: false, done: 0, total: 0 };
}
