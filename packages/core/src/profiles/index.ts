/**
 * Multi-profile feature barrel for core. The account scope seam and the metering
 * snapshot store the in-process-profiles feature adds are re-exported here, so the
 * upstream `src/index.ts` carries a single `export * from "./profiles/index.js"`
 * line (merge-friendly, as the native-MCP barrel does).
 */

export {
  CONFIG_DIR,
  PROFILES_DIR,
  configDir,
  profilesDir,
  currentAccount,
  defaultAccount,
  profileAccount,
  validateProfileName,
  runInAccount,
  scopeSessionKey,
  type AccountScope,
} from "../account-scope.js";

export { recordMetering, readMeteringSnapshot, type MeteringSnapshot } from "../metering-store.js";
