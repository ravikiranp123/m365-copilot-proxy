import { adminService, seedConfiguredProfiles } from "../../server-profile-state";
import { authorizeAdmin } from "../../lib/admin-access";
import { managedRuntime } from "../../lib/managed-runtime";
import { refreshManagedAdminDiagnosticCache } from "../../lib/managed-admin-diagnostics";

export default defineEventHandler(async (event) => {
  const access = authorizeAdmin({
    remoteAddress: event.node.req.socket.remoteAddress,
    host: getRequestHeader(event, "host") ?? null,
    origin: getRequestHeader(event, "origin") ?? null,
  });
  if (access.kind === "deny") {
    setResponseStatus(event, access.status);
    return { error: { message: access.message, type: "permission_error" } };
  }
  setResponseHeader(event, "Cache-Control", "no-store");
  seedConfiguredProfiles();
  const runtime = managedRuntime();
  if (runtime.role === "gateway") {
    await refreshManagedAdminDiagnosticCache(adminService.profiles().map((profile) => profile.name));
  }
  return adminService.snapshot();
});
