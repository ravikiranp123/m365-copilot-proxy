// Per-profile premium-budget ledger (`<profile dir>/budget-ledger.json`), so what
// the proxy learned about an account's budgets survives a restart and shows in
// `pnpm profiles usage`:
//   - walls: every budget M365 refused (OutOfCredits / priority-access text, or a
//     metering snapshot reporting 0 left), kept until its reset. A refusal is
//     authoritative even when the last metering snapshot still shows budget left.
//   - usage: turns this proxy saw spend each budget today / this week (UTC day,
//     week from Monday), counted from drops in the reported remaining allowance.
// Profiles-only (M365_PROFILES): with the profile layer off nothing is written,
// so profiles-off matches upstream. Best-effort: a failed write never breaks a turn.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWritePrivate } from "./storage.js";
import { envFlag } from "./env-flags.js";
import type { AccountScope } from "./account-scope.js";

export interface LedgerWall {
  window: "day" | "week";
  scope?: "account";
  model?: string;
  /** ISO time the budget refills. */
  resetsAt: string;
  message: string;
  recordedAt: string;
}

export interface LedgerUsage {
  /** UTC date (YYYY-MM-DD) `dayUsed` counts for. */
  day: string;
  dayUsed: number;
  /** UTC date of the Monday `weekUsed` counts from. */
  week: string;
  weekUsed: number;
  /** Last reported remaining allowances, to count the next drop. */
  lastDaily?: number;
  lastWeekly?: number;
  updatedAt: string;
}

export interface BudgetLedger {
  walls: Record<string, LedgerWall>;
  usage: Record<string, LedgerUsage>;
}

export function ledgerEnabled(): boolean {
  return envFlag("M365_PROFILES");
}

function ledgerFile(scope: AccountScope): string {
  return join(scope.dir, "budget-ledger.json");
}

export function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function utcWeekStart(d: Date): string {
  const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  m.setUTCDate(m.getUTCDate() - ((m.getUTCDay() + 6) % 7));
  return utcDay(m);
}

/** A scope's ledger; empty when it has none or it can't be read. */
export function readLedger(scope: AccountScope): BudgetLedger {
  const file = ledgerFile(scope);
  if (existsSync(file)) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf-8")) as Partial<BudgetLedger>;
      return { walls: raw.walls ?? {}, usage: raw.usage ?? {} };
    } catch {
      // fall through to empty
    }
  }
  return { walls: {}, usage: {} };
}

function writeLedger(scope: AccountScope, ledger: BudgetLedger): void {
  try {
    atomicWritePrivate(ledgerFile(scope), JSON.stringify(ledger, null, 2));
  } catch {
    // best-effort
  }
}

/** Walls still in force at `now` (expired ones dropped). */
export function activeWalls(ledger: BudgetLedger, now: Date = new Date()): Record<string, LedgerWall> {
  const out: Record<string, LedgerWall> = {};
  for (const [k, w] of Object.entries(ledger.walls)) if (new Date(w.resetsAt) > now) out[k] = w;
  return out;
}

/** Persist a wall under `key` for `scope`. */
export function saveWall(
  scope: AccountScope,
  key: string,
  wall: Omit<LedgerWall, "recordedAt" | "resetsAt"> & { resetsAt: Date },
  now: Date = new Date(),
): void {
  if (!ledgerEnabled()) return;
  const ledger = readLedger(scope);
  ledger.walls = activeWalls(ledger, now);
  ledger.walls[key] = { ...wall, resetsAt: wall.resetsAt.toISOString(), recordedAt: now.toISOString() };
  writeLedger(scope, ledger);
}

/** Forget the wall under `key` for `scope`. */
export function dropWall(scope: AccountScope, key: string, now: Date = new Date()): void {
  if (!ledgerEnabled()) return;
  const ledger = readLedger(scope);
  if (!ledger.walls[key]) return;
  delete ledger.walls[key];
  ledger.walls = activeWalls(ledger, now);
  writeLedger(scope, ledger);
}

/**
 * Count spend for each budget from a fresh metering reading: the drop in the
 * remaining allowance since the last reading (same UTC day / week), else 0 for a
 * first reading. Returns the updated ledger (also written).
 */
export function recordUsage(
  scope: AccountScope,
  readings: Record<string, { daily?: number; weekly?: number }>,
  now: Date = new Date(),
): BudgetLedger | null {
  if (!ledgerEnabled() || Object.keys(readings).length === 0) return null;
  const ledger = readLedger(scope);
  const day = utcDay(now);
  const week = utcWeekStart(now);
  for (const [budget, left] of Object.entries(readings)) {
    const prev = ledger.usage[budget];
    const sameDay = prev?.day === day;
    const sameWeek = prev?.week === week;
    let dayUsed = sameDay ? prev.dayUsed : 0;
    let weekUsed = sameWeek ? prev.weekUsed : 0;
    if (sameDay && left.daily !== undefined && prev.lastDaily !== undefined && left.daily < prev.lastDaily) {
      dayUsed += prev.lastDaily - left.daily;
    }
    if (sameWeek && left.weekly !== undefined && prev.lastWeekly !== undefined && left.weekly < prev.lastWeekly) {
      weekUsed += prev.lastWeekly - left.weekly;
    }
    const lastDaily = left.daily ?? (sameDay ? prev.lastDaily : undefined);
    const lastWeekly = left.weekly ?? (sameWeek ? prev.lastWeekly : undefined);
    ledger.usage[budget] = {
      day,
      dayUsed,
      week,
      weekUsed,
      ...(lastDaily !== undefined ? { lastDaily } : {}),
      ...(lastWeekly !== undefined ? { lastWeekly } : {}),
      updatedAt: now.toISOString(),
    };
  }
  ledger.walls = activeWalls(ledger, now);
  writeLedger(scope, ledger);
  return ledger;
}
