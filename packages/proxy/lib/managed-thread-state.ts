import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ManagedThreadOwnershipStore, profilesFilePath } from "@m365-copilot/proxy-lib";

let store: ManagedThreadOwnershipStore | undefined;

function ownershipPath(): string {
  const configured = process.env.M365_THREAD_OWNERSHIP_FILE?.trim();
  if (configured) return isAbsolute(configured) ? configured : resolve(process.cwd(), configured);

  const registryPath = profilesFilePath();
  const key = createHash("sha256").update(resolve(registryPath)).digest("hex").slice(0, 24);
  const stateRoot = process.env.XDG_STATE_HOME?.trim();
  const root = stateRoot && isAbsolute(stateRoot) ? stateRoot : join(homedir(), ".local", "state");
  return join(root, "m365-copilot-proxy", `managed-threads-${key}.json`);
}

/** One authoritative durable gateway writer; the same registry path reuses it across routing modes. */
export function managedThreadOwnership(): ManagedThreadOwnershipStore {
  if (store) return store;
  store = ManagedThreadOwnershipStore.open(ownershipPath());
  process.once("exit", () => store?.shutdown());
  return store;
}

/** Directory containing the state file, exposed only for diagnostics/tests. */
export function managedThreadOwnershipDirectory(): string {
  return dirname(ownershipPath());
}
