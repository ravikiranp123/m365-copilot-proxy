import { enabledBackends, enabledOfficeAgents, getToken, runInAccount, trackOfficeAgentChats, trackRuntimeConversations, validateNativeModels } from "@m365-copilot/core";
import { isNativeMcpEnabled, profileRegistryFromEnv, warmMetering } from "@m365-copilot/proxy-lib";

/**
 * Authenticate against M365 once, at server startup. A failure here throws and
 * aborts boot — the equivalent of the old binary's `process.exit(1)` on auth
 * failure, so the server never comes up half-broken.
 *
 * With Cowork or Code enabled, the proxy then lists the runtime conversations it
 * opens, and deletes the ones a proxy that's no longer running left in the
 * user's Copilot sidebar (core aether.ts), in the background. With an Office
 * app's backend enabled it does the same for the chats its turns leave in the
 * user's Copilot history (core office-agent.ts).
 */
export default defineNitroPlugin(async () => {
  // Native MCP reads per-model routing from config/native-models.json; validate
  // it here so an invalid file fails boot cleanly (fail closed) instead of
  // throwing on the first native turn.
  if (isNativeMcpEnabled()) validateNativeModels();
  // With profiles on, authenticate under the boot profile's account scope (the
  // default profile when enabled, else the first enabled one — the registry's own
  // selection), so a profiles-only install never needs root credentials. Profiles
  // off, there is no registry and getToken runs on the default account as before.
  const bootScope = profileRegistryFromEnv()?.bootScope();
  const scopeLabel = bootScope ? ` (profile ${bootScope.name})` : "";
  console.log(`Authenticating${scopeLabel}...`);
  try {
    await (bootScope ? runInAccount(bootScope, () => getToken()) : getToken());
  } catch (err: any) {
    console.error(`Auth failed${scopeLabel}: ${err.message}`);
    throw err;
  }
  console.log("Authentication succeeded");
  // In the background, one free turn per enabled profile, so every profile's
  // allowances are read fresh (metering-warmup.ts).
  const registry = profileRegistryFromEnv();
  if (registry) void warmMetering(registry.enabledProfiles());
  if (enabledBackends().some((b) => b === "cowork" || b === "code")) {
    void trackRuntimeConversations().then((n) => {
      if (n > 0) console.log(`Deleted ${n} Cowork/Code conversation(s) an earlier proxy left`);
    }).catch((err: any) => {
      console.error(`Failed to clean up Cowork/Code conversations: ${err?.message ?? err}`);
    });
  }
  const apps = enabledOfficeAgents();
  if (apps.length > 0) {
    void trackOfficeAgentChats(apps).then((n) => {
      if (n > 0) console.log(`Deleted ${n} chat(s) of the Office apps' agents an earlier proxy left in Copilot history`);
    }).catch((err: any) => {
      console.error(`Failed to clean up the chats of the Office apps' agents in Copilot history: ${err?.message ?? err}`);
    });
  }
});
