import { dashboardState, warmMetering } from "@m365-copilot/proxy-lib";

// The dashboard's Refresh button: rerun the metering sweep (one free Chathub
// turn per enabled profile, one at a time). 202 when it started, 409 while a
// sweep is already running; progress shows in /dashboard/state's `warmup`.
export default defineEventHandler((event) => {
  setResponseHeader(event, "cache-control", "no-store");
  const names = dashboardState().profiles.filter((p) => p.enabled).map((p) => p.name);
  const started = warmMetering(names, process.env, undefined, { force: true });
  setResponseStatus(event, started ? 202 : 409);
  return { started: !!started, profiles: started ? names.length : 0 };
});
