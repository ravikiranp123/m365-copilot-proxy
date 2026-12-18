// Single source of truth for the metering snapshot shape. The runtime producer
// (`usageSnapshot`) and formatter (`formatProfileUsage`) live in metering.mjs;
// this file exists only so TypeScript consumers (scripts/profiles.ts) and the
// .mjs JSDoc can share one definition without a hand-maintained .d.mts shadow.

/** JSON-safe snapshot of an account's metering allowances, produced by `usageSnapshot` in metering.mjs. */
export interface UsageSnapshot {
  account: string | null;
  /** PREMIUM when the account reports no account-wide daily turn cap; NON-PREMIUM when it does. */
  tier: "PREMIUM" | "NON-PREMIUM" | null;
  metering: Record<string, number | string> | null;
  totalTurnDaily: number | null;
  serviceVersion: string | null;
  failure: string | null;
}
