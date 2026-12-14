// §38.1-P Native Copilot Studio action registration probe
// Checks whether Graph / Power Platform APIs needed to register a custom
// OpenAPI action against a declarative agent are accessible on this account.
// No chat messages consumed.
// Run: M365_AVOID_THROTTLING=1 M365_DEBUG=1 node scripts/probe-native-action-reg.mjs
import { getTokenForScope } from "../packages/core/dist/index.mjs";

async function probe(label, url, headers) {
  try {
    const r = await fetch(url, { headers });
    const text = await r.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text.slice(0, 300); }
    const summary = body?.error
      ? `ERROR: ${body.error.code} — ${body.error.message}`
      : body?.value !== undefined
        ? `OK, ${body.value.length} items${body.value.length ? ": " + JSON.stringify(body.value[0]).slice(0,100) : ""}`
        : JSON.stringify(body).slice(0, 200);
    console.log(`[${r.status}] ${label}`);
    console.log(`       ${summary}`);
    return { status: r.status, body };
  } catch (e) {
    console.log(`[ERR] ${label}: ${e.message}`);
    return null;
  }
}

console.log("=== Getting Graph token ===");
const graphToken = await getTokenForScope(["https://graph.microsoft.com/.default"]);
if (!graphToken) { console.log("No Graph token — MSAL cache empty or not consented"); process.exit(1); }
console.log("Graph token: OK\n");
const gh = { Authorization: `Bearer ${graphToken}`, "Content-Type": "application/json" };

await probe("GET /me", "https://graph.microsoft.com/v1.0/me", gh);
await probe("GET /me/copilot/agents (beta)", "https://graph.microsoft.com/beta/me/copilot/agents", gh);
await probe("GET /applications?filter=CopilotAgent", "https://graph.microsoft.com/v1.0/applications?$filter=tags/any(t:t+eq+'CopilotAgent')", gh);
await probe("GET /me/extensions (agent manifests?)", "https://graph.microsoft.com/v1.0/me/extensions", gh);

console.log("\n=== Getting Power Platform token ===");
const ppToken = await getTokenForScope(["https://api.powerplatform.com/.default"]);
if (!ppToken) {
  console.log("No Power Platform token — tenant may not have PP licensed");
} else {
  console.log("PP token: OK\n");
  const pph = { Authorization: `Bearer ${ppToken}`, "Content-Type": "application/json" };
  await probe("GET PP /environments", "https://api.powerplatform.com/appmanagement/environments?api-version=2022-03-01-preview", pph);
  await probe("GET PP /copilot/agents", "https://api.powerplatform.com/copilot/v1/agents?api-version=2024-01-01", pph);
}

console.log("\nDone.");
