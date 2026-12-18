export interface UsageSnapshot {
  account: string | null;
  scenario: "PREMIUM" | "NON-PREMIUM" | null;
  metering: Record<string, number | string> | null;
  totalTurnDaily: number | null;
  serviceVersion: string | null;
  failure: string | null;
}

export function formatProfileUsage(name: string, usage: UsageSnapshot, now?: Date): string;
