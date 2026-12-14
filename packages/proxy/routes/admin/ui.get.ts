import { authorizeAdmin } from "../../lib/admin-access";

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
  return new Response(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>M365 Copilot Admin</title>
<style>
:root{font-family:ui-sans-serif,system-ui,sans-serif;color-scheme:light dark}
body{max-width:1200px;margin:0 auto;padding:24px}
header,.bar{display:flex;gap:12px;align-items:center;flex-wrap:wrap}
header{justify-content:space-between;margin-bottom:24px}
input,button{font:inherit;padding:8px 10px}
button{cursor:pointer}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px}
.card{border:1px solid color-mix(in srgb,currentColor 20%,transparent);border-radius:10px;padding:16px}
table{width:100%;border-collapse:collapse;margin-top:12px}
th,td{text-align:left;padding:8px;border-bottom:1px solid color-mix(in srgb,currentColor 15%,transparent);vertical-align:top}
.bad{color:#d33}.good{color:#278b48}.muted{opacity:.7}
section{margin:28px 0;overflow:auto}
pre{white-space:pre-wrap;overflow-wrap:anywhere}
</style>
</head>
<body>
<header>
  <div><h1>M365 Copilot Admin</h1><div class="muted">Proxy health and M365 account health are shown separately.</div></div>
  <div class="bar">
    <button id="refresh">Refresh</button>
  </div>
</header>
<div id="status" class="muted">Loading diagnostics…</div>

<section>
<h2>Dashboard</h2>
<div id="metrics" class="grid"></div>
</section>

<section>
<div class="bar"><h2>Profiles</h2><input id="profile-filter" placeholder="Filter profiles"></div>
<div id="profiles"></div>
</section>

<section>
<h2>Conversations</h2>
<div id="conversations"></div>
</section>

<section>
<h2>Recent events</h2>
<div id="events"></div>
</section>

<script>
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;","'":"&#39;"}[c]));
let snapshot = null;
let requestVersion = 0;

function clearSnapshot() {
  snapshot = null;
  $("metrics").innerHTML = '<p class="muted">Dashboard data unavailable.</p>';
  $("profiles").innerHTML = '<p class="muted">No profile data loaded.</p>';
  $("conversations").innerHTML = '<p class="muted">No conversation data loaded.</p>';
  $("events").innerHTML = '<p class="muted">No event data loaded.</p>';
}
clearSnapshot();

async function api(path) {
  const r = await fetch(path, { mode: "same-origin", credentials: "omit" });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body?.error?.message || r.status + " " + r.statusText);
  return body;
}

function metric(label, value) {
  return '<div class="card"><strong>'+esc(label)+'</strong><div>'+esc(value)+'</div></div>';
}

function render() {
  const m = snapshot.metrics;
  $("metrics").innerHTML = [
    metric("Requests", m.requests),
    metric("Successes", m.successes),
    metric("Errors", m.errors),
    metric("Active requests", m.activeRequests),
    metric("Active conversations", m.activeConversations),
    metric("TTFB p50 / p95", (m.ttfbMs.p50 ?? "–")+" / "+(m.ttfbMs.p95 ?? "–")+" ms"),
    metric("Latency p50 / p95", (m.latencyMs.p50 ?? "–")+" / "+(m.latencyMs.p95 ?? "–")+" ms"),
    metric("Failovers", m.failovers),
  ].join("");

  const q = $("profile-filter").value.toLowerCase();
  const profiles = snapshot.profiles.filter(p => p.name.toLowerCase().includes(q));
  $("profiles").innerHTML = profiles.length === 0 ? '<p class="muted">No profiles match this filter.</p>' : '<table><thead><tr><th>Name</th><th>Proxy</th><th>M365 auth</th><th>Worker readiness</th><th>Models</th><th>Threads / requests</th></tr></thead><tbody>'+
    profiles.map(p => '<tr>'+
      '<td><strong>'+esc(p.name)+'</strong><br><span class="muted">:'+esc(p.port)+'</span></td>'+
      '<td class="'+(p.proxyHealthy?'good':'bad')+'">'+esc(p.proxyHealthy?'up':'down')+'</td>'+
      '<td>'+esc(p.authentication)+(p.lastFailure?'<br><span class="bad">'+esc(p.lastFailure)+'</span>':'')+'</td>'+
      '<td>'+esc(p.readiness)+(p.readinessStale?' (stale)':'')+' / authReady: '+esc(p.authReady ?? "unknown")+'<br>Checked: '+esc(p.readinessCheckedAt == null ? 'never' : new Date(p.readinessCheckedAt).toLocaleString())+'</td>'+
      '<td>Configured: '+esc((p.models||[]).join(", ") || "none")+'<br>Observed: '+esc((p.workerModels||[]).join(", ") || "none")+'</td>'+
      '<td>'+esc(p.activeThreads)+' active threads / '+esc(p.activeRequests)+' active requests / '+esc(p.requestCount)+' total requests</td>'+
    '</tr>').join("")+'</tbody></table>';

  $("conversations").innerHTML = snapshot.conversations.length === 0 ? '<p class="muted">No owned conversations.</p>' : '<table><thead><tr><th>Conversation</th><th>Profile</th><th>Model</th><th>Status</th><th>Last activity</th></tr></thead><tbody>'+
    snapshot.conversations.map(c => '<tr><td>'+esc(c.id.slice(0,16))+'</td><td>'+esc(c.profile)+'</td><td>'+esc(c.model)+'</td><td>'+esc(c.status)+(c.inFlight?' (in flight)':'')+'</td><td>'+esc(new Date(c.lastActivityAt).toLocaleString())+'</td></tr>').join("")+
    '</tbody></table>';

  $("events").innerHTML = '<pre>'+esc(JSON.stringify(snapshot.events.slice(-100).reverse(), null, 2))+'</pre>';
}

async function refresh() {
  const version = ++requestVersion;
  clearSnapshot();
  $("status").textContent = "Loading…";
  try {
    const loaded = await api("/admin");
    if (version !== requestVersion) return;
    snapshot = loaded;
    render();
    $("status").textContent = "Updated "+new Date().toLocaleTimeString();
  } catch (e) {
    if (version !== requestVersion) return;
    clearSnapshot();
    $("status").textContent = "Unable to load admin data: "+e.message;
  }
}

$("refresh").onclick = refresh;
$("profile-filter").oninput = () => snapshot && render();
refresh();
</script>
</body>
</html>`, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
});
