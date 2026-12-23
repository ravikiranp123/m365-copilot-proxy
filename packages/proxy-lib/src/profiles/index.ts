/**
 * Multi-profile feature barrel for proxy-lib. Everything the in-process profiles
 * path adds to the package's public surface is re-exported here, so the upstream
 * `src/index.ts` carries a single `export * from "./profiles/index.js"` line.
 */

export {
  ProfileRegistry,
  profileRegistryFromEnv,
  resetProfileRegistry,
  profilesEnabled,
  profilesFile,
  loadProfilesConfig,
  saveProfilesConfig,
  withProfile,
  type ProfileEntry,
  type ProfilesConfig,
  type RoutedProfile,
} from "../profile-registry.js";
