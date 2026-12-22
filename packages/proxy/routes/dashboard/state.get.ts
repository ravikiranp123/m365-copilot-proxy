import { dashboardState } from "@m365-copilot/proxy-lib";

export default defineEventHandler((event) => {
  setResponseHeader(event, "cache-control", "no-store");
  return dashboardState();
});
