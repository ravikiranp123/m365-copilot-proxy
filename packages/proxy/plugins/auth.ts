import { decodeJwt, enabledBackends, getToken, trackRuntimeConversations } from "@m365-copilot/core";
import { setWorkerAuthReady, setWorkerBudgetAccount } from "../lib/worker-readiness-state";
import { initializeManagedRuntime } from "../lib/managed-runtime";

/**
 * Authenticate against M365 once, at server startup. A failure here throws and
 * aborts boot — the equivalent of the old binary's `process.exit(1)` on auth
 * failure, so the server never comes up half-broken.
 *
 * With Cowork or Code enabled, the proxy then lists the runtime conversations it
 * opens, and deletes the ones a proxy that's no longer running left in the
 * user's Copilot sidebar (core aether.ts), in the background.
 */
export default defineNitroPlugin(async () => {
  const runtime = initializeManagedRuntime();
  if (runtime.role === "gateway") return;

  console.log("Authenticating...");
  try {
    const token = await getToken();
    if (runtime.role === "worker") {
      const { tid, oid } = decodeJwt(token);
      if (tid && oid) setWorkerBudgetAccount(tid, oid);
      setWorkerAuthReady(true);
    }
  } catch (err: unknown) {
    console.error(`Auth failed: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
  if (enabledBackends().some((b) => b !== "chat")) {
    void trackRuntimeConversations().then((n) => {
      if (n > 0) console.log(`Deleted ${n} Cowork/Code conversation(s) an earlier proxy left`);
    });
  }
});
