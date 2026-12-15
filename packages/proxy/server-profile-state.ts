import {
  AdminService,
  ProfileEventLedger,
  ProfileFailurePolicy,
  ProfileHealthStore,
  ProfileScheduler,
  loadProfileRegistry,
} from "@m365-copilot/proxy-lib";
import { ManagedAutoPlacement } from "./lib/managed-auto-placement.js";
import { ManagedWorkerReadinessClient } from "./lib/managed-readiness.js";
import { ManagedUserPoolProvisioner } from "./lib/managed-user-pool.js";
import { managedProfileControls } from "./lib/managed-profile-controls.js";
import { managedThreadOwnership } from "./lib/managed-thread-state.js";
import { managedWorkerReadinessForProfile } from "./lib/managed-admin-diagnostics.js";

export const profileHealth = new ProfileHealthStore();
export const profileScheduler = new ProfileScheduler();
export const profileFailurePolicy = new ProfileFailurePolicy();
export const profileEvents = new ProfileEventLedger();
export const managedWorkerReadiness = new ManagedWorkerReadinessClient();
export const managedUserPool = new ManagedUserPoolProvisioner({
  readiness: managedWorkerReadiness,
  onRegistryUpdated: () => seedConfiguredProfiles(),
});
export const managedAutoPlacement = new ManagedAutoPlacement({
  readiness: managedWorkerReadiness,
  enabled: (profile) => process.env.M365_ROLE !== "gateway" || managedProfileControls().availableForNewThreads(profile),
  health: profileHealth,
  scheduler: profileScheduler,
  failurePolicy: profileFailurePolicy,
  capacity: 2,
  lowWatermark: () => managedUserPool.lowWatermark,
  now: () => Date.now(),
});
export const adminService = new AdminService(
  loadProfileRegistry,
  profileHealth,
  profileEvents,
  process.env.M365_ROLE === "gateway" ? managedThreadOwnership() : undefined,
  (profile) => process.env.M365_ROLE !== "gateway" || managedProfileControls().enabled(profile),
  managedWorkerReadinessForProfile,
  (profile) => managedProfileControls().isDraining(profile),
);

export function seedConfiguredProfiles(): void {
  const registry = loadProfileRegistry();
  const controls = process.env.M365_ROLE === "gateway" ? managedProfileControls() : undefined;
  controls?.syncProfiles(Object.keys(registry.profiles));
  for (const [name, profile] of Object.entries(registry.profiles)) {
    profileHealth.ensure(name, {
      proxyHealthy: false,
      enabled: controls?.enabled(name) ?? true,
      models: profile.models ?? [],
    });
  }
}
