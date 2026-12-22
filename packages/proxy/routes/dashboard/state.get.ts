import { dashboardState, warmMetering } from "@m365-copilot/proxy-lib";

export default defineEventHandler((event) => {
  setResponseHeader(event, "cache-control", "no-store");
  const state = dashboardState();
  // A profile added or enabled since startup gets its metering turn too; the
  // ones already read in this process are skipped.
  void warmMetering(state.profiles.filter((p) => p.enabled).map((p) => p.name));
  return state;
});
