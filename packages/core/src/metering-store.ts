// A per-account snapshot of the last priority-access metering map, so the
// `pnpm profiles usage` CLI can report each profile's remaining budgets without
// making a live turn. Written whenever a turn carries `throttling.metering`
// (session.ts), read per account scope.
//
// Off the profile path this just drops a `metering.json` next to the single
// account's other files, which is harmless; the CLI only reads it per profile.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWritePrivate } from "./storage.js";
import { envFlag } from "./env-flags.js";
import { currentAccount, type AccountScope } from "./account-scope.js";

/** A stored metering snapshot. */
export interface MeteringSnapshot {
  /** ISO timestamp of the turn that reported it. */
  updatedAt: string;
  /** `throttling.metering` as `{budget: remainingAllowance}`. */
  metering: Record<string, number>;
}

function meteringFile(scope: AccountScope): string {
  return join(scope.dir, "metering.json");
}

/** Save the current account's latest metering map. Never throws (best-effort).
 *  A no-op with the profile layer off (M365_PROFILES unset): the per-profile
 *  usage snapshot is a profiles-only feature, so profiles-off matches upstream. */
export function recordMetering(metering: Record<string, number> | null | undefined): void {
  if (!envFlag("M365_PROFILES")) return;
  if (!metering || Object.keys(metering).length === 0) return;
  try {
    atomicWritePrivate(
      meteringFile(currentAccount()),
      JSON.stringify({ updatedAt: new Date().toISOString(), metering } satisfies MeteringSnapshot, null, 2),
    );
  } catch {
    // A usage snapshot is a convenience; a failed write must not break the turn.
  }
}

/** Read a scope's last metering snapshot, or null when it has none. */
export function readMeteringSnapshot(scope: AccountScope): MeteringSnapshot | null {
  const file = meteringFile(scope);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf-8")) as MeteringSnapshot;
  } catch {
    return null;
  }
}
