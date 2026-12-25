/**
 * Native-MCP feature barrel. Everything the native tool-calling path adds to
 * `@m365-copilot/core` is re-exported here, so the upstream `src/index.ts`
 * carries a single `export * from "./native/index.js"` line (merge-friendly).
 */

export {
  withProfileBrowser,
  browserProfileDir,
  isCopilotWebHost,
  COPILOT_WEB_HOST,
} from "../profile-browser.js";

export {
  grantToolPermissions,
  retryPendingPermissions,
  decidePermissionScope,
  wildcardRowValue,
  groupRowValue,
  type PermissionTool,
  type PermissionResult,
  type PermissionScope,
  type PermissionRunner,
  type GrantOptions,
  type DialogRow,
} from "../tool-permissions.js";

export {
  DEFAULT_TURN_CALL_LIMIT,
  SHIPPED_NATIVE_MODELS,
  baseNativeModelId,
  loadNativeModels,
  nativeSettings,
  resetNativeModelsCache,
  shippedNativeModelsPath,
  validateNativeModels,
  type LoadNativeModelsOptions,
  type LoadedNativeModels,
  type NativeFirstTurnStrategy,
  type NativeSettings,
  type NativeTransport,
} from "../native-models.js";

export { NativeRunner, type NativeRunHost, type NativeRunTurnOptions } from "../native-run.js";

export { toolProfileOf, type ToolProfileInput } from "../tool-profile.js";
