import {
  loadProfileRegistry,
  localProfileName,
  profileNames,
  splitProfileModel,
  withProfileModels,
  type ModelsPayload,
  type ProfileRegistry,
} from "@m365-copilot/proxy-lib";

export type ModelRoute =
  | { kind: "local"; model: string }
  | { kind: "forward"; profile: string; port: number; model: string }
  | { kind: "unknown-profile"; profile: string; model: string; known: string[] };

export type FixedModelRoute =
  | { kind: "route"; profile: string; port: number; model: string; canonicalModel: string }
  | { kind: "bare-model" }
  | { kind: "unknown-profile"; profile: string; model: string; known: string[] }

/**
 * Resolve an explicit fixed-gateway model ID without readiness checks or fallback.
 * `<profile>/<model>` is canonical; `m365/<profile>/<model>` is accepted as an
 * input alias. Fixed routing never assigns a profile to a bare model ID.
 */
export function resolveFixedModelRoute(
  requestedModel: string,
  registry: ProfileRegistry,
): FixedModelRoute {
  const legacy = /^m365\/([^/]+)\/(.+)$/.exec(requestedModel);
  const namespaced = legacy ? undefined : /^([^/]+)\/(.+)$/.exec(requestedModel);
  const profile = legacy?.[1] ?? namespaced?.[1];
  const model = legacy?.[2] ?? namespaced?.[2];
  if (!profile || !model) return { kind: "bare-model" };

  const known = Object.keys(registry.profiles);
  if (!Object.hasOwn(registry.profiles, profile)) {
    return { kind: "unknown-profile", profile, model, known };
  }
  const target = registry.profiles[profile];
  return {
    kind: "route",
    profile,
    port: target.port,
    model,
    canonicalModel: `${profile}/${model}`,
  };
}

/** Canonical model IDs advertised by a fixed gateway for configured profiles. */

export function resolveFixedModelIds(
  registry: ProfileRegistry,
  models: readonly string[],
): string[] {
  return Object.keys(registry.profiles).flatMap(profile =>
    models.filter(model => !model.includes("(")).map(model => `${profile}/${model}`));
}

export function resolveAutoModelIds(
  registry: ProfileRegistry,
  models: readonly string[],
): string[] {
  return Object.keys(registry.profiles).length
    ? [...new Set(models.filter(model => !model.includes("(")))]
    : [];
}

/** Build deterministic fixed-mode discovery from the configured Chat groups only. */
export function resolveFixedModelsPayload(
  payload: ModelsPayload,
  registry: ProfileRegistry,
): ModelsPayload {
  const catalog = new Map(payload.data
    .filter((model) => !model.id.includes("("))
    .map((model) => [model.id, model]));
  const data: ModelsPayload["data"] = [];

  for (const id of resolveFixedModelIds(registry, [...catalog.keys()])) {
    const separator = id.indexOf("/");
    const profile = id.slice(0, separator);
    const model = catalog.get(id.slice(separator + 1));
    if (model) data.push({ ...model, id, owned_by: `microsoft/${profile}` });
  }
  return { ...payload, data };
}

/**
 * Build auto-mode discovery: bare model IDs only. The gateway auto-places a
 * bare model on a ready profile and keeps the thread sticky, so the namespaced
 * `<profile>/<model>` IDs would only duplicate the picker. They still route
 * (resolveModelRoute pins them), they are just not advertised in auto mode.
 */
export function resolveAutoModelsPayload(
  payload: ModelsPayload,
  registry: ProfileRegistry,
): ModelsPayload {
  const catalog = new Map(payload.data
    .filter((model) => !model.id.includes("("))
    .map((model) => [model.id, model]));
  const data: ModelsPayload["data"] = [];
  for (const id of resolveAutoModelIds(registry, [...catalog.keys()])) {
    const model = catalog.get(id);
    if (model) data.push(model);
  }
  return { ...payload, data };
}


/**
 * Decide where a request for `model` goes.
 *
 * Every profile runs its own proxy process (credentials, MSAL cache, agent and
 * log are process-wide), so a namespaced model that belongs to another profile
 * is forwarded to that profile's port. Anything else is served here.
 */
export function resolveModelRoute(
  model: string,
  registry: ProfileRegistry = loadProfileRegistry(),
): ModelRoute {
  const names = profileNames(registry);
  const split = splitProfileModel(model, names);
  if (!split.profile) return { kind: "local", model };

  if (split.profile === localProfileName()) {
    return { kind: "local", model: split.model };
  }

  const port = registry.profiles[split.profile]?.port;
  if (typeof port === "number" && Number.isFinite(port)) {
    return { kind: "forward", profile: split.profile, port, model: split.model };
  }

  return { kind: "unknown-profile", profile: split.profile, model: split.model, known: names };
}

/**
 * Filter and format the models payload for the active profile proxy.
 * By default, only local models are advertised so clients with direct
 * per-profile URLs do not see cross-profile duplicate entries.
 */
export function resolveModelsPayload(
  payload: ModelsPayload,
  profileName: string = localProfileName(),
  registry: ProfileRegistry = loadProfileRegistry(),
  advertiseAll: boolean = process.env.M365_ADVERTISE_ALL_PROFILES === "1",
): ModelsPayload {
  const data = payload.data;

  if (advertiseAll) {
    return withProfileModels({ ...payload, data }, profileNames(registry));
  }

  return { ...payload, data };
}
