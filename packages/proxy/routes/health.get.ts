import { HEALTH_PAYLOAD, ManagedThreadOwnershipError } from "@m365-copilot/proxy-lib";
import { managedThreadOwnership } from "../lib/managed-thread-state";

export default defineEventHandler(() => {
  if (process.env.M365_ROLE === "gateway") {
    try {
      managedThreadOwnership();
    } catch (error) {
      if (!(error instanceof ManagedThreadOwnershipError)) throw error;
      throw createError({ statusCode: 503, statusMessage: `Thread ownership unavailable: ${error.code}` });
    }
  }
  return HEALTH_PAYLOAD;
});
