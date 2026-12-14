import { adminService } from "../../../server-profile-state";
import { authorizeAdmin } from "../../../lib/admin-access";

export default defineEventHandler((event) => {
  const access = authorizeAdmin({
    remoteAddress: event.node.req.socket.remoteAddress,
    host: getRequestHeader(event, "host") ?? null,
    origin: getRequestHeader(event, "origin") ?? null,
  });
  if (access.kind === "deny") {
    setResponseStatus(event, access.status);
    return { error: { message: access.message, type: "permission_error" } };
  }
  return { conversations: adminService.conversations() };
});
