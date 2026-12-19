import { awaitToolPermissions } from "@m365-copilot/core";
import { managedRuntime } from "../../lib/managed-runtime";

// Protected by the existing worker profile-envelope middleware. Waiting here
// never blocks MCP discovery or replays a model/tool request.
export default defineEventHandler(async () => {
  if (managedRuntime().role !== "worker") throw createError({ statusCode: 404, statusMessage: "Not found." });
  return awaitToolPermissions();
});
