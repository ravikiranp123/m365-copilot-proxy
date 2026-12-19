import { buildChatModelsPayload } from "@m365-copilot/proxy-lib";
import { managedRuntime } from "../../lib/managed-runtime";

/** Profile-envelope validation is enforced by managed-worker middleware. */
export default defineEventHandler(() => {
  if (managedRuntime().role !== "worker") {
    throw createError({ statusCode: 404, statusMessage: "Not found." });
  }
  return buildChatModelsPayload();
});
