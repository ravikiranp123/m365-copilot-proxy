"""Max tool calls in one native M365 turn, per model x variant x turn (dev :4241).

Coordinator dispatch 2026-12-24 (F242). Question: how many tool calls does one
native turn carry when the prompt explicitly lists N numbered calls, is there a
hard cap, where does it sit per model, and is it turn-0 only?

DEV :4241 ONLY. Own data dir, dev agent, free/unmetered models. Never :4141.

Driver: one OMP RPC session per (model, variant, turn, repeat) on a fresh 60-file
fixture (max_tools_fixture). turn 0 = the test prompt is the first prompt in the
thread; turn 1 = a trivial no-tool prompt first, then the test prompt. The proxy
runs with M365_NATIVE_TURN_CALL_LIMIT=0 so our rollover never fires and we see
M365's own ceiling. Metrics for the measured turn come from the proxy's
`native turn end` line (tools/list, tools/call, m365ToolFrames, completedCalls),
the OMP tool-execution events (client-side executed calls, latency) and the frame
dumps (Action3P frames, NO CONTENT AVAILABLE, calls per bot message).

Sequential, GAP between sessions, stop at first throttle/refusal, resumable
(skips (model,variant,turn,repeat) cells already in results.json). Metering read
before the run and after each model; stop if any allowance drops.

After the coordinator's cut (msg_34cc259acbc4) the plan is per-model (PLAN):
full coverage (2 repeats, variants a/b/c) for claude-auto and claude-opus-4.8,
a reduced pass (1 repeat, variants a/b) for claude-sonnet, gpt-5.5, gpt-6.1-sol
— 36 sessions (= fresh threads) at turn 0 and turn 1.

Usage (inside nix develop, from the worktree root):
  python3 scripts/experiments/max_tools_per_turn.py <OUT_DIR> <WORKTREE>
"""
import glob as _glob
import json, os, re, shutil, subprocess, sys, tempfile, time, urllib.request
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import max_tools_fixture as F

OUT = sys.argv[1]
WT = sys.argv[2]
TURNS = [0, 1]
# Per-model plan after the coordinator's cut (msg_34cc259acbc4): to keep the
# thread budget on one account in check, run full coverage (2 repeats, all three
# variants) only for the two headline models, and a reduced pass (1 repeat,
# variants a & b only) for the other three. (model, variants, repeats).
PLAN = [
    ("claude-auto", ["a", "b", "c"], 2),
    ("claude-opus-4.8", ["a", "b", "c"], 2),
    ("claude-sonnet", ["a", "b"], 1),
    ("gpt-5.5", ["a", "b"], 1),
    ("gpt-6.1-sol", ["a", "b"], 1),
]
os.makedirs(OUT, exist_ok=True)

HOME = "/tmp/m365-maxtools-home"
CONFIG_DIR = os.path.join(HOME, ".config", "opencode-m365")
FRAME_DIR = os.path.join(CONFIG_DIR, "frames")
PROD_ENV = os.path.expanduser("~/.config/opencode-m365/prod.env")
DEV_ENV = os.path.expanduser("~/.config/opencode-m365/harness/dev.env")
GAP = 150  # seconds between sessions (thread-rate pacing, AGENTS.md)

STOP_RE = re.compile(r"m365_throttled|PerUserThrottled|\"Throttled\"|OutOfCredits|ModelQuotaExhausted"
                     r"|Disengaged|content_filtered|scenario_not_served|UnavailableForLicense")
END_RE = re.compile(r"native turn end .*?tools/list=(\d+) tools/call=(\d+) m365ToolFrames=(\d+) "
                    r"completedCalls=(\d+) replyChars=(\d+) tools=(\S+)")
GIVEUP_RE = re.compile(r"NO CONTENT AVAILABLE|Loaded tools are: \(empty\)", re.I)


def envfile(path):
    out = {}
    for line in open(path):
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            out[k] = v
    return out


KEYFILE = envfile(PROD_ENV)["M365_PROXY_KEY_FILE"]
KEY = open(KEYFILE).read().strip()


def log(msg):
    line = f"[{datetime.now(timezone.utc):%H:%M:%SZ}] {msg}"
    print(line, flush=True)
    with open(f"{OUT}/driver.log", "a") as f:
        f.write(line + "\n")


def metering(tag):
    """Full metering map from one Magic Chathub turn (lowers no allowance). Returns
    {key: number} for every numeric allowance, and writes the raw output."""
    env = dict(os.environ, HOME=HOME)
    try:
        out = subprocess.run(["node", "scripts/metering.mjs"], cwd=WT, env=env,
                             capture_output=True, text=True, timeout=180)
    except subprocess.TimeoutExpired:
        log(f"metering {tag}: TIMEOUT")
        return {}
    txt = out.stdout + "\n" + out.stderr
    with open(f"{OUT}/metering.log", "a") as f:
        f.write(f"--- {tag} {datetime.now(timezone.utc).isoformat()}\n{txt}\n")
    vals = {}
    # budget table rows: "Opus  40  61  ClaudeOpusQueryDaily / ClaudeOpusQuery75"
    for m in re.finditer(r"^(\S.*?)\s+(\d+|-)\s+(\d+|-)\s+\S+Query", out.stdout, re.M):
        name = m.group(1).strip()
        if m.group(2) != "-":
            vals[f"{name} daily"] = int(m.group(2))
        if m.group(3) != "-":
            vals[f"{name} weekly"] = int(m.group(3))
    # other keys: "  SomeKey    40"
    for m in re.finditer(r"^\s+([A-Za-z]\w+)\s+(\d+)\s*$", out.stdout, re.M):
        vals[m.group(1)] = int(m.group(2))
    return vals


def allowance_dropped(before, after):
    drops = []
    for k, v in before.items():
        if k in after and after[k] < v:
            drops.append(f"{k}: {v} -> {after[k]}")
    return drops


proxy = None
proxy_out = None


def start_proxy():
    global proxy, proxy_out
    os.makedirs(FRAME_DIR, exist_ok=True)
    env = {k: v for k, v in os.environ.items() if not k.startswith("M365_")}
    env.update(envfile(DEV_ENV))
    # PORT is hardcoded 4241; this instance NEVER binds :4141. The M365_INSTANCE
    # marker identifies our own test proxy (RULE 17, coordinator msg_32a1fb7c14e2).
    env.update({"HOME": HOME, "M365_PROXY_KEY_FILE": KEYFILE, "M365_TRACE": "1",
                "M365_LOG_STDOUT": "1", "M365_DEBUG": "1", "M365_DUMP_FRAMES": "1",
                "M365_BACKENDS": "chat", "PORT": "4241", "M365_INSTANCE": "maxtools-4241",
                "M365_NATIVE_TURN_CALL_LIMIT": "0"})  # rollover OFF: see M365's own cap
    proxy_out = f"{OUT}/proxy.out"
    proxy = subprocess.Popen(["node", "packages/proxy/bin/m365-proxy.mjs"], cwd=WT, env=env,
                             stdout=open(proxy_out, "a"), stderr=subprocess.STDOUT)
    for _ in range(60):
        try:
            urllib.request.urlopen("http://127.0.0.1:4241/health", timeout=2)
            log("proxy up on :4241 (M365_NATIVE_TURN_CALL_LIMIT=0)")
            return
        except Exception:
            time.sleep(1)
    raise SystemExit("proxy did not come up")


def stop_proxy():
    # RULE 17 (coordinator msg_32a1fb7c14e2): stop ONLY the instance we own, by its
    # own PID. Signal the Popen child directly -- never pkill/killall, never by port
    # or process name, never `proxyctl stop`. poll() guarantees we never signal a
    # recycled PID after our child has already exited (which is how prod :4141 was
    # hit). PORT is 4241, so this child never bound :4141.
    if proxy and proxy.poll() is None:
        proxy.terminate()
        try:
            proxy.wait(15)
        except subprocess.TimeoutExpired:
            proxy.kill()


def proxy_lines():
    return open(proxy_out, errors="replace").read().splitlines()


def parse_frames(since_ts):
    """Across frame ndjson files touched since `since_ts`: Action3P frame count, any
    NO CONTENT AVAILABLE, and calls grouped per bot message id (batching)."""
    action3p = 0
    no_content = False
    per_msg = {}
    files = [p for p in _glob.glob(os.path.join(FRAME_DIR, "*.ndjson"))
             if os.path.getmtime(p) >= since_ts - 1]
    for p in sorted(files, key=os.path.getmtime):
        for line in open(p, errors="replace"):
            if "NO CONTENT AVAILABLE" in line:
                no_content = True
            if "Action3P" not in line:
                continue
            try:
                fr = json.loads(line)
            except json.JSONDecodeError:
                continue
            blob = json.dumps(fr)
            if "Action3P" not in blob:
                continue
            action3p += 1
            mid = str(fr.get("messageId") or fr.get("messageType") or "?")
            per_msg[mid] = per_msg.get(mid, 0) + 1
    return {"action3p_frames": action3p, "no_content": no_content,
            "calls_per_message": sorted(per_msg.values(), reverse=True),
            "frame_files": [os.path.basename(p) for p in files]}


def run_turn(omp, label, text, measure, timeout=1800):
    """Send one prompt over OMP RPC. When `measure`, collect the per-turn metrics."""
    n0 = len(proxy_lines())
    t_start = time.time()
    omp.stdin.write(json.dumps({"id": label, "type": "prompt", "message": text}) + "\n")
    omp.stdin.flush()
    calls, reply = [], ""
    rpc = open(f"{OUT}/rpc.ndjson", "a")
    while time.time() - t_start < timeout:
        line = omp.stdout.readline()
        if not line:
            break
        rpc.write(json.dumps({"label": label, "ev": line.rstrip()}) + "\n")
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        t = ev.get("type")
        if t == "tool_execution_start":
            calls.append(ev.get("toolName"))
        elif t == "message_end":
            m = ev.get("message") or {}
            if m.get("role") == "assistant":
                parts = m.get("content") or []
                txt = "".join(p.get("text", "") for p in parts
                              if isinstance(p, dict) and p.get("type") == "text")
                reply = txt or reply
        elif t == "prompt_result" and ev.get("id") == label:
            break
        elif t == "response" and ev.get("id") == label and not ev.get("success", True):
            break
    rpc.close()
    secs = round(time.time() - t_start, 1)
    if not measure:
        return {"label": label, "secs": secs, "client_calls": len(calls)}
    new = proxy_lines()[n0:]
    ends = []
    for l in new:
        m = END_RE.search(l)
        if m:
            ends.append({"list": int(m.group(1)), "call": int(m.group(2)),
                         "frames": int(m.group(3)), "completed": int(m.group(4)),
                         "replyChars": int(m.group(5)), "verdict": m.group(6)})
    stops = [l[:300] for l in new if STOP_RE.search(l) and "chat_request sent" not in l]
    frames = parse_frames(t_start)
    # Headline cap for this turn: the most calls M365 completed in one upstream turn.
    max_completed = max((e["completed"] for e in ends), default=0)
    turn0_end = next((e for e in ends if e["list"] >= 1), None)
    return {"label": label, "secs": secs, "client_calls": len(calls),
            "client_tools": calls, "ends": ends, "max_completed_one_turn": max_completed,
            "turn0_end": turn0_end, "upstream_turns": len(ends),
            "frames": frames, "giveup": bool(GIVEUP_RE.search(reply)) or frames["no_content"],
            "reply": reply[:800], "stop_lines": stops}


def session(model, variant, turn, rep):
    tag = f"{model}-{variant}-t{turn}-r{rep}"
    repo = tempfile.mkdtemp(prefix=f"maxtools-{tag}-", dir="/tmp")
    F.build(repo)
    omp = subprocess.Popen(
        ["omp", "--profile", "m365-dev4241", "--model", f"dev4241/{model}", "--mode", "rpc"],
        cwd=repo, env=dict(os.environ, M365_DEV_KEY=KEY), stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, stderr=open(f"{OUT}/omp-{tag}.err", "w"), text=True, bufsize=1)
    rec = {"model": model, "variant": variant, "turn": turn, "rep": rep, "tag": tag}
    stop = None
    try:
        if turn == 1:
            rec["trivial"] = run_turn(omp, f"{tag}-trivial", F.TRIVIAL, measure=False, timeout=300)
            time.sleep(3)
        test = run_turn(omp, f"{tag}-test", F.VARIANTS[variant], measure=True)
        rec["test"] = test
        stop = test["stop_lines"][0] if test["stop_lines"] else None
        log(f"{tag}: client_calls={test['client_calls']} max_one_turn={test['max_completed_one_turn']} "
            f"turn0_end={test['turn0_end']} action3p={test['frames']['action3p_frames']} "
            f"batches={test['frames']['calls_per_message'][:5]} giveup={test['giveup']} "
            f"upstream_turns={test['upstream_turns']} secs={test['secs']}")
    finally:
        try:
            omp.stdin.close()
        except Exception:
            pass
        omp.terminate()
        try:
            omp.wait(10)
        except subprocess.TimeoutExpired:
            omp.kill()
        shutil.rmtree(repo, ignore_errors=True)
    return rec, stop


def load_results():
    try:
        return json.load(open(f"{OUT}/results.json"))
    except Exception:
        return []


def main():
    results = load_results()
    done = {(r["model"], r["variant"], r["turn"], r["rep"]) for r in results}
    start_proxy()
    last = 0.0
    try:
        base = metering("before-run")
        log(f"metering before run: {base}")
        for model, variants, repeats in PLAN:
            before = metering(f"before-{model}")
            for variant in variants:
                for turn in TURNS:
                    for rep in range(repeats):
                        key = (model, variant, turn, rep)
                        if key in done:
                            continue
                        wait = GAP - (time.time() - last)
                        if wait > 0:
                            time.sleep(wait)
                        last = time.time()
                        rec, stop = session(model, variant, turn, rep)
                        results.append(rec)
                        json.dump(results, open(f"{OUT}/results.json", "w"), indent=1)
                        if stop:
                            log(f"STOP (throttle/refusal): {stop}")
                            return
            after = metering(f"after-{model}")
            drops = allowance_dropped(before, after)
            if drops:
                log(f"STOP: metered allowance dropped on {model}: {drops}")
                return
            log(f"{model} done; no allowance drop")
        log("all cells done")
    finally:
        stop_proxy()


if __name__ == "__main__":
    main()
