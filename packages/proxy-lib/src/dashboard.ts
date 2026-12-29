// Live dashboard (GET /dashboard, GET /dashboard/state): a read-only view of
// what the proxy already records — profiles.json, conversations.json,
// tool-bindings.json, each profile's metering.json and budget ledger, the
// in-memory aux pool, and the
// tail of the debug log. Nothing here writes or calls M365; the page's Refresh
// button calls POST /dashboard/refresh, which reruns the metering sweep.
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { resolve } from "node:path";
import {
  activeWalls,
  configDir,
  listModelEntries,
  METERED_BUDGETS,
  meteredAllowance,
  meteredCapacity,
  profileAccount,
  readLedger,
  readMeteringSnapshot,
} from "@m365-copilot/core";
import { auxConfig, auxPool } from "./aux-pool.js";
import { conversationsFile, loadProfilesConfig, parsePin, profilesFile } from "./profile-registry.js";
import { parseToolBinding, toolBindingsFile, toolProfileIdleMs } from "./tool-bindings.js";
import { meteringWarmupState, type WarmupState } from "./metering-warmup.js";

type Budget = keyof typeof METERED_BUDGETS;

/** A conversation shows while its last request is at most this old. */
export const ACTIVE_CONVERSATION_MS = 30 * 60_000;

/** One metered model over the enabled profiles that report it. */
export interface BudgetTotal {
  label: string;
  /** Sum of the last reported remaining allowances. A profile with the week at
   *  0 is refused even with some of today's left, so its daily counts as 0. */
  dailyLeft: number;
  weeklyLeft: number;
  /** Full capacity: the sum of each profile's reported allowance (the `…Word`
   *  keys, `meteredCapacity`), else left + used for a map without them. */
  dailyCapacity: number;
  weeklyCapacity: number;
  /** Spent today / this week: capacity minus what's left, as of each profile's
   *  last reading (spend from outside the proxy included). */
  dailyUsed: number;
  weeklyUsed: number;
  /** Turns an hour at today's / this week's pace: each profile's spend over the
   *  time from the day's (week's) start to its reading, summed. */
  dailyRatePerHour: number;
  weeklyRatePerHour: number;
  /** Hours until what's left runs out at that pace; null with no spend yet. */
  dailyRunwayHours: number | null;
  weeklyRunwayHours: number | null;
  /** When today's and the week's allowances refill (00:00 UTC; Monday). */
  dailyResetsAt: string;
  weeklyResetsAt: string;
  profiles: number;
}

export interface DashboardState {
  now: string;
  totals: BudgetTotal[];
  profiles: Array<{
    name: string;
    enabled: boolean;
    isDefault: boolean;
    /** Conversations active in the last ACTIVE_CONVERSATION_MS. */
    conversations: number;
    meteringAt?: string;
    /** `daily`/`weekly` left and `dayUsed`/`weekUsed` spent, as of the profile's
     *  last reading; a reading from an earlier UTC day (week) counts as a full,
     *  unspent day (week), since the allowance has refilled since. */
    budgets: Array<{ label: string; daily?: number; weekly?: number; dayUsed?: number; weekUsed?: number }>;
    walls: Array<{ model: string; window: string; resetsAt: string; message: string }>;
    /** The tool profile this profile serves (native tool requests), or null when free. */
    toolBinding: {
      toolProfile: string;
      userAgent?: string;
      /** Since its last tool traffic. */
      idleSeconds: number;
      /** `tools/call`s in flight as of the last write. */
      calls: number;
      /** Idle past M365_TOOL_PROFILE_IDLE_MS with no call: freed on the next native tool request. */
      expired: boolean;
    } | null;
  }>;
  /** Conversations active in the last ACTIVE_CONVERSATION_MS, newest first. */
  conversations: Array<{ key: string; profile: string; lastActive: string }>;
  aux: { enabled: boolean; model: string; threads: number; slots: Array<{ key: string; busy: boolean }> };
  logs: string[];
  warmup: WarmupState;
}

const HOUR = 3_600_000;
/** 00:00 UTC of `t`'s day, and of the Monday starting its week. */
function dayStart(t: number): number {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}
function weekStart(t: number): number {
  return dayStart(t) - ((new Date(t).getUTCDay() + 6) % 7) * 24 * HOUR;
}

/** One budget window (today or this week) of one profile, as of its reading. */
interface WindowUse {
  left: number;
  cap: number;
  used: number;
  /** Turns an hour. */
  rate: number;
}

/** The pace is measured over at least an hour, so a reading just after the
 *  reset doesn't read as a huge rate. */
function windowUse(left: number | undefined, cap: number | undefined, ledgerUsed: number | undefined, at: number, now: number, start: (t: number) => number): WindowUse {
  if (start(at) !== start(now)) return { left: cap ?? left ?? 0, cap: cap ?? left ?? 0, used: 0, rate: 0 };
  const l = left ?? 0;
  const used = cap !== undefined ? Math.max(0, cap - l) : (ledgerUsed ?? 0);
  return { left: l, cap: cap ?? l + used, used, rate: used / Math.max(1, (at - start(at)) / HOUR) };
}

function readJson<T>(path: string, fallback: T): T {
  try {
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as T) : fallback;
  } catch {
    return fallback;
  }
}

/** The last `maxLines` non-DEBUG lines of the debug log, reading only its tail. */
export function tailLog(path: string, maxLines = 300, tailBytes = 512 * 1024): string[] {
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
  // conversations.json's `at` is written at most once a minute per conversation,
  // so "active" is accurate to about a minute. Old-format pins carry no `at`.
  const since = now.getTime() - ACTIVE_CONVERSATION_MS;
  const active: Array<{ key: string; profile: string; at: number }> = [];
  for (const [key, value] of Object.entries(readJson<Record<string, unknown>>(conversationsFile(profilesFile(env)), {}))) {
    const pin = parsePin(value);
    if (pin?.at !== undefined && pin.at >= since) active.push({ key, profile: pin.profile, at: pin.at });
  }
  active.sort((a, b) => b.at - a.at);
  const counts: Record<string, number> = {};
  for (const c of active) counts[c.profile] = (counts[c.profile] ?? 0) + 1;

  const idleMs = toolProfileIdleMs(env);
  const bindings = readJson<Record<string, unknown>>(toolBindingsFile(profilesFile(env)), {});

  // Models billed in Copilot credits have no priority-access budget to show.
  const credit = new Set(listModelEntries(["chat"]).filter((e) => e.credits).map((e) => e.base));
  const seen = new Map<Budget, Array<{ day: WindowUse; week: WindowUse }>>();
  const nowMs = now.getTime();
  const profiles = Object.entries(config.profiles).map(([name, entry]) => {
    const scope = profileAccount(name);
    const ledger = readLedger(scope);
    const snap = readMeteringSnapshot(scope);
    const budgets: DashboardState["profiles"][number]["budgets"] = [];
    for (const [budget, meta] of Object.entries(METERED_BUDGETS) as Array<[Budget, (typeof METERED_BUDGETS)[Budget]]>) {
      if (credit.has(budget) || meta.app) continue; // an Office app's counters aren't Chat's budgets
      const left = meteredAllowance(snap?.metering, budget);
      const cap = meteredCapacity(snap?.metering, budget);
      const used = ledger.usage[meta.usageKey] ?? ledger.usage[budget];
      if (!left && !used) continue;
      // An account billed in credits reports the keys at 0 and is served anyway
      // (docs/hypotheses.md §73): its allowance keys read 0. Without them, keys
      // at 0 that this proxy didn't spend mean the same.
      if (cap ? !cap.daily && !cap.weekly : left && !left.daily && !left.weekly && !used?.dayUsed && !used?.weekUsed) continue;
      if (!left || !snap) {
        budgets.push({ label: meta.label, dayUsed: used?.dayUsed, weekUsed: used?.weekUsed });
        continue;
      }
      const at = Date.parse(snap.updatedAt);
      const day = windowUse(left.daily, cap?.daily, used?.dayUsed, at, nowMs, dayStart);
      const week = windowUse(left.weekly, cap?.weekly, used?.weekUsed, at, nowMs, weekStart);
      budgets.push({ label: meta.label, daily: day.left, weekly: week.left, dayUsed: day.used, weekUsed: week.used });
      if (!entry.enabled) continue;
      const rows = seen.get(budget) ?? [];
      rows.push({ day: { ...day, left: Math.min(day.left, week.left) }, week });
      seen.set(budget, rows);
    }
    const walls = Object.entries(activeWalls(ledger, now)).filter(([key, w]) => !credit.has(key) && !credit.has(w.model ?? key)).map(([key, w]) => ({
      model: w.model ?? key,
      window: w.window,
      resetsAt: w.resetsAt,
      message: w.message.slice(0, 200),
    }));
    const b = parseToolBinding(bindings[name]);
    const idle = b ? Math.max(0, nowMs - b.at) : 0;
    return {
      name,
      enabled: entry.enabled,
      isDefault: config.default === name,
      conversations: counts[name] ?? 0,
      meteringAt: snap?.updatedAt,
      budgets,
      walls,
      toolBinding: b
        ? { toolProfile: b.toolProfile, ...(b.userAgent ? { userAgent: b.userAgent } : {}), idleSeconds: Math.round(idle / 1000), calls: b.calls, expired: b.calls === 0 && idle >= idleMs }
        : null,
    };
  });

  const sum = (rows: Array<{ day: WindowUse; week: WindowUse }>, w: "day" | "week", k: keyof WindowUse) => rows.reduce((s, r) => s + r[w][k], 0);
  const runway = (left: number, rate: number) => (rate > 0 ? left / rate : null);
  const totals = [...seen].map(([budget, rows]): BudgetTotal => {
    const dailyLeft = sum(rows, "day", "left");
    const weeklyLeft = sum(rows, "week", "left");
    const dailyRatePerHour = sum(rows, "day", "rate");
    const weeklyRatePerHour = sum(rows, "week", "rate");
    return {
      label: METERED_BUDGETS[budget].label,
      dailyLeft,
      weeklyLeft,
      dailyCapacity: sum(rows, "day", "cap"),
      weeklyCapacity: sum(rows, "week", "cap"),
      dailyUsed: sum(rows, "day", "used"),
      weeklyUsed: sum(rows, "week", "used"),
      dailyRatePerHour,
      weeklyRatePerHour,
      dailyRunwayHours: runway(dailyLeft, dailyRatePerHour),
      weeklyRunwayHours: runway(weeklyLeft, weeklyRatePerHour),
      dailyResetsAt: new Date(dayStart(nowMs) + 24 * HOUR).toISOString(),
      weeklyResetsAt: new Date(weekStart(nowMs) + 7 * 24 * HOUR).toISOString(),
      profiles: rows.length,
    };
  });

  const aux = auxConfig(env);
  return {
    now: now.toISOString(),
    totals,
    profiles,
    conversations: active.map((c) => ({ key: c.key, profile: c.profile, lastActive: new Date(c.at).toISOString() })),
    aux: { enabled: aux.enabled, model: aux.model, threads: aux.threads, slots: auxPool.snapshot() },
    logs: tailLog(resolve(configDir(), env.M365_LOG_FILE || "debug.log")),
    warmup: meteringWarmupState(),
  };
}

/** The page. It holds no data: it polls /dashboard/state every second with the
 *  proxy key from `#key=…` (kept in localStorage, never sent in a URL).
 *  String.raw keeps the client script's regexes and escapes verbatim. */
export const DASHBOARD_HTML = String.raw`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>M365 proxy</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{--bg:#0b0d12;--panel:#141821;--panel2:#1b2030;--line:#262c3a;--fg:#e6e9ef;--muted:#8a93a6;--accent:#7aa2f7;--ok:#4ade80;--warn:#fbbf24;--err:#f87171;--busy:#c084fc}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif}
header{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:14px;padding:12px 24px;background:rgba(11,13,18,.88);backdrop-filter:blur(8px);border-bottom:1px solid var(--line)}
header h1{font-size:16px;margin:0;font-weight:650}
.live{display:flex;align-items:center;gap:7px;color:var(--muted);font-size:12px}
.dot{width:8px;height:8px;border-radius:50%;background:var(--ok);animation:pulse 2s infinite}
.dot.stale{background:var(--err);animation:none}
@keyframes pulse{0%{box-shadow:0 0 0 0 rgba(74,222,128,.55)}70%{box-shadow:0 0 0 7px rgba(74,222,128,0)}100%{box-shadow:0 0 0 0 rgba(74,222,128,0)}}
main{padding:20px 24px 40px;max-width:1440px;margin:0 auto;display:grid;gap:18px}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px 16px}
.kpi .label{color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.07em}
.kpi .value{font-size:30px;font-weight:650;margin:4px 0 2px;font-variant-numeric:tabular-nums}
.kpi .value small{font-size:14px;color:var(--muted);font-weight:500}
.kpi .sub{color:var(--muted);font-size:12px}
.kpi.hero{border-color:#2f3a55;background:linear-gradient(180deg,#18203a,#141821)}
.meter{height:7px;border-radius:4px;background:var(--panel2);overflow:hidden;margin-top:9px}
.meter i{display:block;height:100%;border-radius:4px;background:var(--ok);transition:width .4s}
.meter i.mid{background:var(--warn)}.meter i.low{background:var(--err)}
h2{font-size:12px;text-transform:uppercase;letter-spacing:.07em;color:var(--muted);margin:0 0 10px;display:flex;align-items:center;gap:10px;font-weight:600}
.count{background:var(--panel2);border-radius:10px;padding:1px 8px;font-size:11px;color:var(--fg);letter-spacing:0}
.tools{margin-left:auto;display:flex;gap:8px;align-items:center;text-transform:none;letter-spacing:0;font-weight:400}
input[type=search]{background:var(--panel2);border:1px solid var(--line);color:var(--fg);border-radius:8px;padding:5px 10px;font:inherit;font-size:12px;width:170px;outline:none}
input[type=search]:focus{border-color:var(--accent)}
button{background:var(--panel2);border:1px solid var(--line);color:var(--fg);border-radius:8px;padding:4px 10px;font:inherit;font-size:12px;cursor:pointer}
button:hover{border-color:var(--muted)}button.on{border-color:var(--accent);color:var(--accent)}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
th{color:var(--muted);font-weight:500;font-size:12px;text-align:left;padding:6px 8px;border-bottom:1px solid var(--line)}
td{padding:7px 8px;border-bottom:1px solid var(--line)}tr:last-child td{border-bottom:0}
.num{text-align:right}.muted{color:var(--muted)}
.cell{display:flex;align-items:center;gap:10px}.cell .meter{flex:1;margin:0;min-width:80px}.cell span{min-width:78px;text-align:right;font-size:12px;color:var(--muted)}
.prof{border-bottom:1px solid var(--line)}.prof:last-child{border-bottom:0}
.prow{display:grid;grid-template-columns:14px 10px minmax(150px,1.3fr) 64px minmax(220px,3fr) 80px;gap:12px;align-items:center;padding:8px 8px;cursor:pointer;border-radius:8px;user-select:none}
.chip{display:inline-block;font-size:12px;padding:2px 8px;margin-right:6px;border-radius:7px;background:var(--panel2);border:1px solid var(--line);color:var(--muted)}.chip b{color:var(--fg);font-weight:600}.chip.low b{color:var(--err)}
.prow:hover{background:var(--panel2)}
.caret{color:var(--muted);font-size:11px;transition:transform .15s}.prof.open .caret{transform:rotate(90deg)}
.sdot{width:9px;height:9px;border-radius:50%}
.s-ok{background:var(--ok)}.s-out{background:var(--err)}.s-off{background:#4b5263}.s-unk{background:transparent;border:1.5px solid var(--muted)}
.name{font-weight:600}
.badge{display:inline-block;font-size:10px;padding:1px 6px;border-radius:6px;margin-left:6px;background:var(--panel2);color:var(--muted);border:1px solid var(--line);font-weight:500;vertical-align:1px}
.badge.def{color:var(--accent);border-color:#33467a}.badge.out{color:var(--err);border-color:#6b2a2a}.badge.prof-b{margin:0;color:var(--fg)}
.pdetail{display:none;padding:2px 12px 14px 44px}.prof.open .pdetail{display:block}
.wall{color:var(--err);font-size:12px;margin-top:8px}
.grid2{display:grid;grid-template-columns:3fr 2fr;gap:18px}
.scroll{max-height:320px;overflow:auto}
.slots{display:flex;flex-wrap:wrap;gap:8px}
.slot{padding:10px 14px;border-radius:10px;background:var(--panel2);border:1px solid var(--line);font-size:12px;min-width:120px}
.slot b{display:block;font-size:13px;color:var(--fg)}
.slot.busy{border-color:var(--busy)}.slot.busy b{color:var(--busy)}
.slot.empty{border-style:dashed;color:var(--muted)}.slot.empty b{color:var(--muted)}
#logs{font:12px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;max-height:440px;overflow:auto;background:#07090d;border:1px solid var(--line);border-radius:8px;padding:6px 0}
.ll{display:grid;grid-template-columns:78px 46px 96px 1fr;gap:10px;padding:1px 12px;white-space:pre-wrap;word-break:break-word}
.ll:hover{background:#10141c}
.lv-INFO{color:var(--accent)}.lv-WARN{color:var(--warn)}.lv-ERROR{color:var(--err)}
.ll.ERROR{background:rgba(248,113,113,.06)}.tag{color:var(--busy);overflow:hidden;text-overflow:ellipsis}
.empty-note{color:var(--muted);padding:10px 4px}
code{font:12px ui-monospace,SFMono-Regular,Menlo,monospace}
#err{display:none;background:#2a1215;border:1px solid #6b2a2a;color:#fecaca;padding:10px 14px;border-radius:10px}
@media(max-width:960px){.grid2{grid-template-columns:1fr}.prow{grid-template-columns:14px 10px 1fr 60px 1fr}.prow .wide{display:none}}
</style></head><body>
<header><h1>M365 Copilot Proxy</h1><div class="live"><span class="dot" id="dot"></span><span id="st">connecting…</span></div><div class="tools"><button id="refresh" title="Read every enabled profile's allowances again: one free Chathub turn each, one at a time">Refresh budgets</button><button id="pause">Pause</button></div></header>
<main>
<div id="err"></div>
<div class="kpis" id="kpis"></div>
<section class="card"><h2>Profiles <span class="count" id="pcount"></span><span class="tools"><input type="search" id="pfilter" placeholder="Filter profiles"><button id="hideOff">Hide disabled</button><button id="expand">Expand all</button></span></h2><div id="profiles"></div></section>
<div class="grid2">
<section class="card"><h2>Conversations <span class="muted" style="text-transform:none;letter-spacing:0;font-weight:400">last 30 min</span> <span class="count" id="ccount"></span><span class="tools"><input type="search" id="cfilter" placeholder="Filter by id or profile"></span></h2><div id="convs" class="scroll"></div></section>
<section class="card"><h2>Aux pool</h2><div id="aux"></div></section>
</div>
<section class="card"><h2>Recent log<span class="tools"><button class="on" data-lv="INFO">info</button><button class="on" data-lv="WARN">warn</button><button class="on" data-lv="ERROR">error</button><input type="search" id="lfilter" placeholder="Filter log"></span></h2><div id="logs"></div></section>
</main>
<script>
const $=id=>document.getElementById(id);
const hk=location.hash.match(/key=([^&]+)/);if(hk){localStorage.m365key=decodeURIComponent(hk[1]);history.replaceState(null,"",location.pathname)}
const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const fmt=n=>Number(n||0).toLocaleString();
const pct=(l,c)=>c?Math.max(0,Math.min(100,Math.round(100*l/c))):0;
const meter=(l,c)=>{const p=pct(l,c);return '<div class="meter"><i class="'+(p<20?"low":p<50?"mid":"")+'" style="width:'+p+'%"></i></div>'};
const ago=iso=>{if(!iso)return "never";const s=Math.max(0,(Date.now()-Date.parse(iso))/1e3);return s<60?Math.round(s)+"s ago":s<3600?Math.round(s/60)+"m ago":s<86400?Math.round(s/3600)+"h ago":Math.round(s/86400)+"d ago"};
const until=iso=>{const s=(Date.parse(iso)-Date.now())/1e3;return s<=0?"now":s<3600?Math.round(s/60)+"m":s<86400?(s/3600).toFixed(1)+"h":(s/86400).toFixed(1)+"d"};
const dur=h=>h<1?Math.round(h*60)+"m":h<48?h.toFixed(1)+"h":(h/24).toFixed(1)+"d";
const pace=(used,rate,left,runway,resetsAt,per)=>{const reset=(Date.parse(resetsAt)-Date.now())/36e5;
 if(!used)return 'nothing used yet';
 const r=per==="day"?fmt(Math.round(rate*24*10)/10)+'/day':(Math.round(rate*10)/10)+'/h';
 if(runway===null)return 'used '+fmt(used)+' · '+r;
 const short=runway<reset;
 return 'used '+fmt(used)+' · '+r+' · <span style="color:var('+(short?'--warn':'--ok')+')" title="resets in '+dur(Math.max(0,reset))+'">'+(left<=0?'none left':short?'runs out in '+dur(runway)+', before the reset':'lasts past the reset')+'</span>'};
const LEVELS=["INFO","WARN","ERROR"];
const ui={open:new Set(JSON.parse(localStorage.m365open||"[]")),hideOff:localStorage.m365hideOff==="1",lv:new Set(LEVELS),paused:false};
let last=null,lastAt=0;const prev={};
function put(id,html){if(prev[id]!==html){prev[id]=html;$(id).innerHTML=html}}
function kpi(label,value,sub,extra,cls){return '<div class="card kpi'+(cls?" "+cls:"")+'"><div class="label">'+label+'</div><div class="value">'+value+'</div><div class="sub">'+sub+'</div>'+(extra||"")+'</div>'}
function render(s){
 const enabled=s.profiles.filter(p=>p.enabled),out=enabled.filter(p=>p.walls.length),busy=s.aux.slots.filter(x=>x.busy).length;
 const unmetered=enabled.filter(p=>!p.meteringAt).length,w=s.warmup;
 const warming=w.running?'checking '+esc(w.current||"")+' ('+(w.done+1)+'/'+w.total+')':'';
 put("kpis",
  (s.totals.length?s.totals.map(t=>'<div class="card kpi hero"><div class="label">'+esc(t.label)+'</div><div class="value">'+fmt(t.dailyLeft)+' <small>/ '+fmt(t.dailyCapacity)+' today</small></div>'+meter(t.dailyLeft,t.dailyCapacity)
   +'<div class="sub" style="margin-top:6px">Today: '+pace(t.dailyUsed,t.dailyRatePerHour,t.dailyLeft,t.dailyRunwayHours,t.dailyResetsAt,"hour")+'</div>'
   +'<div class="sub" style="margin-top:9px">'+fmt(t.weeklyLeft)+' / '+fmt(t.weeklyCapacity)+' this week · '+t.profiles+' profile'+(t.profiles===1?'':'s')+'</div>'+meter(t.weeklyLeft,t.weeklyCapacity)
   +'<div class="sub" style="margin-top:6px">Week: '+pace(t.weeklyUsed,t.weeklyRatePerHour,t.weeklyLeft,t.weeklyRunwayHours,t.weeklyResetsAt,"day")+'</div></div>').join("")
   :kpi("Budget","—",warming||"no metering recorded yet","","hero"))
  +kpi("Profiles",enabled.length+' <small>/ '+s.profiles.length+' enabled</small>',(out.length?'<span style="color:var(--err)">'+out.length+' out of budget</span>':'none out of budget')+(unmetered?' · '+unmetered+' not metered yet':'')+(warming?'<br>'+warming:''))
  +kpi("Conversations",fmt(s.conversations.length),'active in the last 30 min · on '+new Set(s.conversations.map(c=>c.profile)).size+' profile(s)')
  +kpi("Aux threads",busy+' <small>busy · '+s.aux.slots.length+'/'+s.aux.threads+' open</small>',s.aux.enabled?'model '+esc(s.aux.model):'pool off'));
 const q=$("pfilter").value.trim().toLowerCase();
 const list=s.profiles.filter(p=>(!ui.hideOff||p.enabled)&&(!q||p.name.toLowerCase().includes(q)));
 put("pcount",list.length===s.profiles.length?String(list.length):list.length+' of '+s.profiles.length);
 put("profiles",list.length?list.map(p=>{
  const tb=p.toolBinding;
  const st=!p.enabled?"off":p.walls.length?"out":p.meteringAt?"ok":"unk";
  const title={off:"disabled",out:"out of budget",ok:"has budget",unk:"no metering yet"}[st];
  const head='<div class="prow" data-n="'+esc(p.name)+'"><span class="caret">▶</span><span class="sdot s-'+st+'" title="'+title+'"></span>'
   +'<span><span class="name">'+esc(p.name)+'</span>'+(p.isDefault?'<span class="badge def">default</span>':'')+(p.enabled?'':'<span class="badge">disabled</span>')+(p.walls.length?'<span class="badge out">out: '+esc(p.walls.map(w=>w.model).join(", "))+'</span>':'')+(tb?'<span class="badge" title="tool profile this profile serves">'+esc(tb.toolProfile)+'</span>':'')+'</span>'
   +'<span class="muted" title="active in the last 30 min">'+p.conversations+' conv</span>'
   +'<span class="wide">'+(p.budgets.length?p.budgets.map(b=>'<span class="chip'+(b.daily===0||b.weekly===0?' low':'')+'" title="left today / this week">'+esc(b.label)+' <b>'+(b.daily??"?")+'</b> / '+(b.weekly??"?")+'</span>').join(""):'<span class="muted">'+(w.running&&w.current===p.name?'checking now…':p.meteringAt?'no metered models':'no metering yet')+'</span>')+'</span>'
   +'<span class="muted wide" title="metering '+esc(p.meteringAt||"never")+'">'+ago(p.meteringAt)+'</span></div>';
  const tbLine=tb?'<div class="muted" style="font-size:12px;margin-top:8px">Tool profile <code>'+esc(tb.toolProfile)+'</code> from <code>'+esc(tb.userAgent||"unknown client")+'</code> · idle '+(tb.idleSeconds<60?tb.idleSeconds+'s':dur(tb.idleSeconds/3600))+(tb.calls?' · '+tb.calls+' tool call(s) in flight':'')+(tb.expired?' · free on the next native tool request':'')+'</div>':'<div class="muted" style="font-size:12px;margin-top:8px">No tool profile bound: free for any harness.</div>';
  const det='<div class="pdetail">'+(p.budgets.length?'<table><tr><th>Model</th><th class="num">Left today</th><th class="num">Left this week</th><th class="num">Used today</th><th class="num">Used this week</th></tr>'
    +p.budgets.map(b=>'<tr><td>'+esc(b.label)+'</td><td class="num">'+(b.daily??"?")+'</td><td class="num">'+(b.weekly??"?")+'</td><td class="num">'+(b.dayUsed??0)+'</td><td class="num">'+(b.weekUsed??0)+'</td></tr>').join("")+'</table>'
    :'<div class="empty-note">No metering recorded yet.</div>')
   +p.walls.map(w=>'<div class="wall">Out of '+esc(w.model)+' ('+esc(w.window)+'), resets in '+until(w.resetsAt)+': '+esc(w.message)+'</div>').join("")
   +tbLine
   +'<div class="muted" style="font-size:12px;margin-top:8px">'+p.conversations+' conversation(s) in the last 30 min · metering '+(p.meteringAt?'as of '+esc(new Date(p.meteringAt).toLocaleString()):'never recorded')+'</div></div>';
  return '<div class="prof'+(ui.open.has(p.name)?" open":"")+'">'+head+det+'</div>';
 }).join(""):'<div class="empty-note">No profiles match.</div>');
 const cq=$("cfilter").value.trim().toLowerCase();
 const cs=s.conversations.filter(c=>!cq||(c.key+" "+c.profile).toLowerCase().includes(cq));
 put("ccount",String(s.conversations.length));
 put("convs",cs.length?'<table><tr><th>Conversation</th><th>Profile</th><th class="num">Last request</th></tr>'+cs.map(c=>'<tr><td title="'+esc(c.key)+'"><code>'+esc(c.key.length>40?c.key.slice(0,18)+"…"+c.key.slice(-12):c.key)+'</code>'+(c.key.startsWith("aux:")?'<span class="badge">aux</span>':'')+'</td><td><span class="badge prof-b">'+esc(c.profile)+'</span></td><td class="num muted" title="'+esc(c.lastActive)+'">'+ago(c.lastActive)+'</td></tr>').join("")+'</table>':'<div class="empty-note">'+(s.conversations.length?'No conversations match.':'No conversations in the last 30 minutes.')+'</div>');
 const slots=[];
 for(let i=0;i<Math.max(s.aux.threads,s.aux.slots.length);i++){const x=s.aux.slots[i];slots.push(x?'<div class="slot'+(x.busy?" busy":"")+'"><b>'+esc(x.key)+'</b>'+(x.busy?"serving a request":"idle")+'</div>':'<div class="slot empty"><b>aux:'+i+'</b>not opened yet</div>')}
 put("aux",'<div style="margin-bottom:12px">'+(s.aux.enabled?'<span style="color:var(--ok)">● on</span>':'<span class="muted">○ off</span>')+' <span class="muted">· model</span> <code>'+esc(s.aux.model)+'</code> <span class="muted">· max '+s.aux.threads+' thread(s)</span></div><div class="slots">'+slots.join("")+'</div>');
 const lq=$("lfilter").value.trim().toLowerCase();
 const rows=s.logs.map(l=>{const m=/^\[([^\]]+)\] \[(\w+)\] \[([^\]]+)\] ?([\s\S]*)$/.exec(l);return m?{ts:m[1],lv:m[2],tag:m[3],msg:m[4]}:{ts:"",lv:"",tag:"",msg:l}})
  .filter(r=>(!LEVELS.includes(r.lv)||ui.lv.has(r.lv))&&(!lq||(r.tag+" "+r.msg).toLowerCase().includes(lq)));
 const L=$("logs"),stick=L.scrollTop+L.clientHeight>=L.scrollHeight-8;
 put("logs",rows.length?rows.map(r=>'<div class="ll '+esc(r.lv)+'"><span class="muted" title="'+esc(r.ts)+'">'+esc(r.ts?new Date(r.ts).toLocaleTimeString():"")+'</span><span class="lv-'+esc(r.lv)+'">'+esc(r.lv)+'</span><span class="tag">'+esc(r.tag)+'</span><span>'+esc(r.msg)+'</span></div>').join(""):'<div class="empty-note" style="padding:10px 12px">No matching log lines.</div>');
 if(stick)L.scrollTop=L.scrollHeight;
}
const rerender=()=>last&&render(last);
$("profiles").addEventListener("click",e=>{const row=e.target.closest(".prow");if(!row)return;const n=row.dataset.n;ui.open.has(n)?ui.open.delete(n):ui.open.add(n);localStorage.m365open=JSON.stringify([...ui.open]);row.parentElement.classList.toggle("open",ui.open.has(n))});
$("expand").addEventListener("click",()=>{const names=last?last.profiles.map(p=>p.name):[];const all=names.length&&names.every(n=>ui.open.has(n));ui.open=new Set(all?[]:names);localStorage.m365open=JSON.stringify([...ui.open]);$("expand").textContent=all?"Expand all":"Collapse all";rerender()});
$("hideOff").classList.toggle("on",ui.hideOff);
$("hideOff").addEventListener("click",()=>{ui.hideOff=!ui.hideOff;localStorage.m365hideOff=ui.hideOff?"1":"0";$("hideOff").classList.toggle("on",ui.hideOff);rerender()});
for(const b of document.querySelectorAll("[data-lv]"))b.addEventListener("click",()=>{const v=b.dataset.lv;ui.lv.has(v)?ui.lv.delete(v):ui.lv.add(v);b.classList.toggle("on",ui.lv.has(v));rerender()});
for(const id of ["pfilter","cfilter","lfilter"])$(id).addEventListener("input",rerender);
$("refresh").addEventListener("click",async()=>{const b=$("refresh");b.disabled=true;
 try{const r=await fetch("/dashboard/refresh",{method:"POST",headers:localStorage.m365key?{authorization:"Bearer "+localStorage.m365key}:{}});
  b.textContent=r.status===202?"Refreshing…":r.status===409?"Already refreshing":"Refresh failed ("+r.status+")"}
 catch(e){b.textContent="Refresh failed"}
 setTimeout(()=>{b.disabled=false;b.textContent="Refresh budgets"},4e3)});
$("pause").addEventListener("click",()=>{ui.paused=!ui.paused;$("pause").textContent=ui.paused?"Resume":"Pause";$("pause").classList.toggle("on",ui.paused)});
async function tick(){
 if(!ui.paused){try{
  const r=await fetch("/dashboard/state",{cache:"no-store",headers:localStorage.m365key?{authorization:"Bearer "+localStorage.m365key}:{}});
  if(!r.ok)throw new Error(r.status===401?"Unauthorized. Open /dashboard#key=<proxy key> once; the key is then kept in this browser.":"HTTP "+r.status);
  last=await r.json();lastAt=Date.now();$("err").style.display="none";render(last);
 }catch(e){$("err").style.display="block";$("err").textContent="Can't load state: "+e.message}}
 const stale=ui.paused||!lastAt||Date.now()-lastAt>5e3;
 $("dot").className="dot"+(stale?" stale":"");
 $("st").textContent=ui.paused?"paused":lastAt?"live · updated "+new Date(lastAt).toLocaleTimeString():"connecting…";
 setTimeout(tick,1e3);
}
tick();
</script></body></html>`;
