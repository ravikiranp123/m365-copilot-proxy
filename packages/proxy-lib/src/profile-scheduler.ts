import {
  profileCoolingDown,
  type ProfileHealth,
} from "./profile-health.js";

export interface SchedulableProfile {
  name: string;
  health: ProfileHealth;
}

export type ProfileIneligibility =
  | "disabled"
  | "proxy_unhealthy"
  | "auth_unhealthy"
  | "cooldown"
  | "model_unavailable";

export interface ProfileEligibility {
  eligible: boolean;
  reason?: ProfileIneligibility;
}

export interface ProfileSelection {
  profile: string;
  reason: "explicit" | "scheduled";
}

export type ProfileSelectionResult =
  | { kind: "selected"; selection: ProfileSelection }
  | { kind: "explicit-not-eligible"; profile: string; reason: ProfileIneligibility | "unknown" }
  | { kind: "none-eligible" };

export function profileEligibility(
  profile: SchedulableProfile,
  model: string,
  now = Date.now(),
): ProfileEligibility {
  if (!profile.health.enabled) {
    return { eligible: false, reason: "disabled" };
  }
  if (!profile.health.proxyHealthy) {
    return { eligible: false, reason: "proxy_unhealthy" };
  }
  if (
    profile.health.authentication === "expired" ||
    profile.health.authentication === "denied"
  ) {
    return { eligible: false, reason: "auth_unhealthy" };
  }
  if (profileCoolingDown(profile.health, now)) {
    return { eligible: false, reason: "cooldown" };
  }
  if (
    profile.health.models.length > 0 &&
    !profile.health.models.includes(model)
  ) {
    return { eligible: false, reason: "model_unavailable" };
  }
  return { eligible: true };
}

/**
 * Deterministic least-recently-selected scheduler.
 *
 * The state belongs to new-conversation placement only. Continuations must not
 * call this function: their profile comes from conversation ownership.
 */
export class ProfileScheduler {
  private lastSelected = new Map<string, number>();
  private sequence = 0;

  select(
    profiles: readonly SchedulableProfile[],
    model: string,
    options: { explicitProfile?: string; now?: number } = {},
  ): ProfileSelectionResult {
    const now = options.now ?? Date.now();

    if (options.explicitProfile) {
      const profile = profiles.find((candidate) => candidate.name === options.explicitProfile);
      if (!profile) {
        return {
          kind: "explicit-not-eligible",
          profile: options.explicitProfile,
          reason: "unknown",
        };
      }
      const eligibility = profileEligibility(profile, model, now);
      if (!eligibility.eligible) {
        return {
          kind: "explicit-not-eligible",
          profile: profile.name,
          reason: eligibility.reason!,
        };
      }
      this.noteSelected(profile.name);
      return {
        kind: "selected",
        selection: { profile: profile.name, reason: "explicit" },
      };
    }

    const eligible = profiles.filter(
      (profile) => profileEligibility(profile, model, now).eligible,
    );
    if (eligible.length === 0) return { kind: "none-eligible" };

    eligible.sort((a, b) => {
      const aa = this.lastSelected.get(a.name) ?? -Infinity;
      const bb = this.lastSelected.get(b.name) ?? -Infinity;
      return aa - bb || a.name.localeCompare(b.name);
    });
    const chosen = eligible[0];
    this.noteSelected(chosen.name);
    return {
      kind: "selected",
      selection: { profile: chosen.name, reason: "scheduled" },
    };
  }

  private noteSelected(profile: string): void {
    this.lastSelected.set(profile, ++this.sequence);
  }
}
