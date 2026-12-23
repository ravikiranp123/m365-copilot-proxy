import { DASHBOARD_HTML } from "@m365-copilot/proxy-lib";

export default defineEventHandler((event) => {
  setResponseHeader(event, "content-type", "text/html; charset=utf-8");
  return DASHBOARD_HTML;
});
