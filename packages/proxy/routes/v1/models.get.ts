import { buildModelsPayload } from "@m365-copilot/proxy-lib";
import { resolveModelsPayload } from "../../lib/route-target";

export default defineEventHandler(async () => {
  return resolveModelsPayload(await buildModelsPayload());
});
