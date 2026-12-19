import {
  beginProfileRequest,
  initialProfileHealth,
  noteProfileFailure,
  noteProfileSuccess,
  releaseProfileRequest,
  setProfileProxyHealth,
  type ProfileFailureObservation,
  type ProfileHealth,
} from "./profile-health.js";

export interface ProfileHealthSeed {
  enabled?: boolean;
  proxyHealthy?: boolean;
  models?: readonly string[];
}

export class ProfileHealthStore {
  private readonly states = new Map<string, ProfileHealth>();

  ensure(profile: string, seed: ProfileHealthSeed = {}): ProfileHealth {
    const existing = this.states.get(profile);
    if (existing) return existing;
    const created = initialProfileHealth(seed);
    this.states.set(profile, created);
    return created;
  }

  get(profile: string): ProfileHealth | undefined {
    return this.states.get(profile);
  }

  snapshot(): ReadonlyMap<string, ProfileHealth> {
    return new Map(this.states);
  }

  begin(profile: string): ProfileHealth {
    return this.update(profile, beginProfileRequest(this.ensure(profile)));
  }

  succeed(profile: string, now = Date.now()): ProfileHealth {
    return this.update(profile, noteProfileSuccess(this.ensure(profile), now));
  }

  release(profile: string): ProfileHealth {
    return this.update(profile, releaseProfileRequest(this.ensure(profile)));
  }

  fail(
    profile: string,
    observation: ProfileFailureObservation,
    now = Date.now(),
  ): ProfileHealth {
    return this.update(profile, noteProfileFailure(this.ensure(profile), observation, now));
  }

  proxy(profile: string, healthy: boolean): ProfileHealth {
    return this.update(profile, setProfileProxyHealth(this.ensure(profile), healthy));
  }

  observeModels(profile: string, models: readonly string[]): ProfileHealth {
    return this.update(profile, { ...this.ensure(profile), models: [...models] });
  }

  setEnabled(profile: string, enabled: boolean): ProfileHealth {
    return this.update(profile, { ...this.ensure(profile), enabled });
  }

  observeAuthentication(profile: string, authentication: ProfileHealth["authentication"]): ProfileHealth {
    return this.update(profile, { ...this.ensure(profile), authentication });
  }

  clearCooldown(profile: string): ProfileHealth {
    return this.update(profile, {
      ...this.ensure(profile),
      cooldownUntil: null,
      retryAfterMs: null,
    });
  }

  private update(profile: string, next: ProfileHealth): ProfileHealth {
    this.states.set(profile, next);
    return next;
  }
}
