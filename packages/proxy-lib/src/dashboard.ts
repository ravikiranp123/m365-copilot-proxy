// Live dashboard (GET /dashboard, GET /dashboard/state): a read-only view of
// what the proxy already records — profiles.json, conversations.json, each
// profile's metering.json and budget ledger, the in-memory aux pool, and the
// tail of the debug log. Nothing here writes or calls M365.
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { resolve } from "node:path";
import {
  activeWalls,
  configDir,
  METERED_BUDGETS,
  meteredAllowance,
  profileAccount,
  readLedger,
  readMetering,
} from "@m365-copilot/core";
import { auxConfig, auxPool } from "./aux-pool.js";
import { conversationsFile, loadProfilesConfig, profilesFile } from "./profile-registry.js";

type Budget = keyof typeof METERED_BUDGETS;

export interface BudgetTotal {
  label: string;
  /** Sum of the last reported remaining daily/weekly allowance. */
  dailyLeft: number;
  weeklyLeft: number;
  /** Sum of the allowances' best-known size: remaining + what this proxy used
   *  in the same day/week (the server never reports the cap itself). */
  dailyCap: number;
  weeklyCap: number;
  /** Profiles that have reported this budget at all. */
  profiles: number;
}

export interface DashboardState {
  now: string;
  totals: BudgetTotal[];
  profiles: Array<{
    name: string;
    enabled: boolean;
    isDefault: boolean;
    conversations: number;
    meteringAt?: string;
    budgets: Array<{ label: string; daily?: number; weekly?: number; dayUsed?: number; weekUsed?: number }>;
    walls: Array<{ model: string; window: string; resetsAt: string; message: string }>;
  }>;
  conversations: Array<{ key: string; profile: string }>;
  aux: { enabled: boolean; model: string; threads: number; slots: Array<{ key: string; busy: boolean }> };
  logs: string[];
}

function readJson<T>(path: string, fallback: T): T {
  try {
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as T) : fallback;
  } catch {
    return fallback;
  }
}

/** The last `maxLines` non-DEBUG lines of the debug log, reading only its tail. */
export function tailLog(path: string, maxLines = 200, tailBytes = 512 * 1024): string[] {
  if (!existsSync(path)) return [];
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, tailBytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString("utf-8").split("\n");
    if (len < size) lines.shift(); // first line is cut
    return lines.filter((l) => l && !l.includes("] [DEBUG] ")).slice(-maxLines).map((l) => l.slice(0, 600));
  } finally {
    closeSync(fd);
  }
}

export function dashboardState(env: NodeJS.ProcessEnv = process.env, now = new Date()): DashboardState {
  const config = loadProfilesConfig(profilesFile(env));
  const pins = readJson<Record<string, string>>(conversationsFile(profilesFile(env)), {});
  const counts: Record<string, number> = {};
  for (const p of Object.values(pins)) counts[p] = (counts[p] ?? 0) + 1;

  const totals = new Map<Budget, BudgetTotal>();
  const profiles = Object.entries(config.profiles).map(([name, entry]) => {
    const scope = profileAccount(name);
    const ledger = readLedger(scope);
    const snap = readMetering(scope);
    const budgets: DashboardState["profiles"][number]["budgets"] = [];
    for (const [budget, meta] of Object.entries(METERED_BUDGETS) as Array<[Budget, (typeof METERED_BUDGETS)[Budget]]>) {
      const left = meteredAllowance(snap?.metering, budget);
      const used = ledger.usage[meta.usageKey] ?? ledger.usage[budget];
      if (!left && !used) continue;
      budgets.push({ label: meta.label, ...left, dayUsed: used?.dayUsed, weekUsed: used?.weekUsed });
      if (!left || !entry.enabled) continue;
      const t = totals.get(budget) ?? { label: meta.label, dailyLeft: 0, weeklyLeft: 0, dailyCap: 0, weeklyCap: 0, profiles: 0 };
      t.profiles++;
      t.dailyLeft += left.daily ?? 0;
      t.weeklyLeft += left.weekly ?? 0;
      t.dailyCap += (left.daily ?? 0) + (used?.dayUsed ?? 0);
      t.weeklyCap += (left.weekly ?? 0) + (used?.weekUsed ?? 0);
      totals.set(budget, t);
    }
    const walls = Object.entries(activeWalls(ledger, now)).map(([key, w]) => ({
      model: w.model ?? key,
      window: w.window,
      resetsAt: w.resetsAt,
      message: w.message.slice(0, 200),
    }));
    return {
      name,
      enabled: entry.enabled,
      isDefault: config.default === name,
      conversations: counts[name] ?? 0,
      meteringAt: snap?.updatedAt,
      budgets,
      walls,
    };
  });

  const aux = auxConfig(env);
  return {
    now: now.toISOString(),
    totals: [...totals.values()],
    profiles,
    conversations: Object.entries(pins).map(([key, profile]) => ({ key, profile })),
    aux: { enabled: aux.enabled, model: aux.model, threads: aux.threads, slots: auxPool.snapshot() },
    logs: tailLog(resolve(configDir(), env.M365_LOG_FILE || "debug.log")),
  };
}

/** The page. It holds no data: it polls /dashboard/state every second with the
 *  proxy key from `#key=…` (kept in localStorage, never sent in a URL). */
export const DASHBOARD_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>m365 proxy</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
body{font:13px/1.4 ui-monospace,Menlo,monospace;margin:16px;background:#111;color:#ddd}
h2{font-size:14px;margin:18px 0 6px;color:#9cf}table{border-collapse:collapse}td,th{padding:2px 10px 2px 0;text-align:left}
.bar{display:inline-block;width:160px;height:9px;background:#333;vertical-align:middle}.bar i{display:block;height:100%;background:#4a4}
details{margin:2px 0}summary{cursor:pointer}.off{color:#777}.wall{color:#f77}.busy{color:#fc4}.err{color:#f77}.warn{color:#fc4}
#logs{white-space:pre-wrap;max-height:45vh;overflow:auto;background:#000;padding:6px}#st{color:#777}
</style></head><body>
<div id="st">loading…</div>
<h2>Budget (enabled profiles, last reported)</h2><div id="totals"></div>
<h2>Profiles</h2><div id="profiles"></div>
<h2>Conversations</h2><div id="convs"></div>
<h2>Aux pool</h2><div id="aux"></div>
<h2>Recent log</h2><div id="logs"></div>
<script>
const h=location.hash.match(/key=([^&]+)/);if(h){localStorage.m365key=decodeURIComponent(h[1]);history.replaceState(null,"",location.pathname)}
const esc=s=>String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const bar=(l,c)=>c?'<span class="bar"><i style="width:'+Math.round(100*l/c)+'%"></i></span> '+l+'/'+c:'—';
const open=new Set();let stick=true;
function render(s){
 document.getElementById("st").textContent="updated "+new Date(s.now).toLocaleTimeString();
 document.getElementById("totals").innerHTML=s.totals.length?'<table><tr><th>budget</th><th>daily left</th><th>weekly left</th><th>profiles</th></tr>'+s.totals.map(t=>'<tr><td>'+esc(t.label)+'</td><td>'+bar(t.dailyLeft,t.dailyCap)+'</td><td>'+bar(t.weeklyLeft,t.weeklyCap)+'</td><td>'+t.profiles+'</td></tr>').join("")+'</table>':'no metering recorded yet';
 document.getElementById("profiles").innerHTML=s.profiles.map(p=>{
  const tag=(p.enabled?"":" [disabled]")+(p.isDefault?" [default]":"")+(p.walls.length?' <span class="wall">OUT: '+p.walls.map(w=>esc(w.model)).join(", ")+'</span>':"");
  const body='<table>'+p.budgets.map(b=>'<tr><td>'+esc(b.label)+'</td><td>'+(b.daily??"?")+'/day '+(b.weekly??"?")+'/week</td><td>used here: '+(b.dayUsed??0)+' today, '+(b.weekUsed??0)+' this week</td></tr>').join("")+'</table>'
   +p.walls.map(w=>'<div class="wall">'+esc(w.model)+' ('+w.window+') until '+esc(w.resetsAt)+': '+esc(w.message)+'</div>').join("")
   +'<div class="off">metering as of '+esc(p.meteringAt??"never")+'</div>';
  return '<details data-n="'+esc(p.name)+'"'+(open.has(p.name)?" open":"")+'><summary class="'+(p.enabled?"":"off")+'">'+esc(p.name)+' — '+p.conversations+' conv'+tag+'</summary>'+body+'</details>'}).join("");
 document.getElementById("convs").innerHTML=s.conversations.length?'<table>'+s.conversations.map(c=>'<tr><td>'+esc(c.key)+'</td><td>'+esc(c.profile)+'</td></tr>').join("")+'</table>':'none';
 document.getElementById("aux").innerHTML=(s.aux.enabled?"on":"off")+", model "+esc(s.aux.model)+", "+s.aux.slots.length+"/"+s.aux.threads+" threads open: "+(s.aux.slots.map(x=>'<span class="'+(x.busy?"busy":"")+'">'+esc(x.key)+(x.busy?" busy":" idle")+'</span>').join(", ")||"none");
 const L=document.getElementById("logs");stick=L.scrollTop+L.clientHeight>=L.scrollHeight-4;
 L.innerHTML=s.logs.map(l=>'<div class="'+(/\\[ERROR\\]/.test(l)?"err":/\\[WARN\\]/.test(l)?"warn":"")+'">'+esc(l)+'</div>').join("");if(stick)L.scrollTop=L.scrollHeight;
}
document.addEventListener("toggle",e=>{const n=e.target.dataset?.n;if(n)e.target.open?open.add(n):open.delete(n)},true);
async function tick(){try{const r=await fetch("/dashboard/state",{headers:localStorage.m365key?{authorization:"Bearer "+localStorage.m365key}:{}});
 if(!r.ok)throw new Error(r.status===401?"401: open /dashboard#key=<proxy key>":"HTTP "+r.status);render(await r.json())}
 catch(e){document.getElementById("st").textContent="error: "+e.message}finally{setTimeout(tick,1000)}}
tick();
</script></body></html>`;
