"""claude-auto thoroughness study on native MCP (dev :4241): continuationHint x StreamHub streamingMode.

2x2 arms, ROUNDS rounds, arm order rotated each round. Each session: fresh :4241 with the arm's env,
fresh fixture repo (thoroughness_fixture.py), fresh `omp --mode rpc` session, the 3 fixture prompts
in order. Per turn it records the client's tool calls (from OMP RPC events), the proxy's
`native turn start/end` lines, the checker's grade, and give-up markers.

Stops at the first throttle / quota wall / disengage line, after 2 sessions in a row that lose tools,
or if the Opus allowance drops (read with scripts/metering.mjs before, after round 3, and at the end).

Usage: thoroughness_study.py <out-dir> <worktree> [rounds]
"""
import json, os, re, shutil, subprocess, sys, tempfile, time, urllib.request
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import thoroughness_fixture as F

OUT, WT = sys.argv[1], sys.argv[2]
ROUNDS = int(sys.argv[3]) if len(sys.argv) > 3 else 5
os.makedirs(OUT, exist_ok=True)
HOME = "/tmp/m365-dev-home"
PROD_ENV = os.path.expanduser("~/.config/opencode-m365/prod.env")
DEV_ENV = os.path.expanduser("~/.config/opencode-m365/harness/dev.env")
GAP = 150
STOP_RE = re.compile(r"m365_throttled|PerUserThrottled|\"Throttled\"|OutOfCredits|ModelQuotaExhausted|Disengaged|content_filtered")
GIVEUP_RE = re.compile(r"NO CONTENT AVAILABLE|Loaded tools are: \(empty\)|(don't|do not|can't|cannot) (have|access|see) (the |any )?(workspace |file )?tools?|tools? (are|is) (not )?(missing|unavailable)", re.I)
ARMS = [("hint-off", False, "ConciseV2"), ("hint-off", False, "ConciseWithPadding"),
        ("hint-on", True, "ConciseV2"), ("hint-on", True, "ConciseWithPadding")]
READ_TOOLS = {"read", "grep", "glob", "find", "ast_grep", "lsp"}
EDIT_TOOLS = {"edit", "write", "ast_edit"}
VERIFY_RE = re.compile(r"unittest|pytest|python3? -m inventory|python3? -c|py_compile")
SHELL_EDIT_RE = re.compile(r"sed -i|perl -pi|>\s*\S+\.(py|md)|tee |cat <<|mv |apply_patch")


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


def metering():
    env = dict(os.environ, HOME=HOME)
    out = subprocess.run(["node", "scripts/metering.mjs"], cwd=WT, env=env, capture_output=True, text=True, timeout=180).stdout
    m = re.search(r"^Opus\s+(\d+)\s+(\d+)", out, re.M)
    with open(f"{OUT}/metering.log", "a") as f:
        f.write(f"--- {datetime.now(timezone.utc).isoformat()}\n{out}\n")
    return (int(m.group(1)), int(m.group(2))) if m else None


proxy = None
proxy_out = None


def start_proxy(tag, hint, mode):
    global proxy, proxy_out
    ovr = f"{OUT}/native-models-{tag}.json"
    json.dump({"streamhub": {"claude-auto": {"continuationHint": hint}}}, open(ovr, "w"))
    env = {k: v for k, v in os.environ.items() if not k.startswith("M365_")}
    env.update(envfile(DEV_ENV))
    env.update({"HOME": HOME, "M365_PROXY_KEY_FILE": KEYFILE, "M365_TRACE": "1", "M365_LOG_STDOUT": "1",
                "M365_BACKENDS": "chat", "PORT": "4241", "M365_NATIVE_MODELS_FILE": ovr,
                "M365_STREAMHUB_STREAMING_MODE": mode})
    proxy_out = f"{OUT}/proxy-{tag}.out"
    proxy = subprocess.Popen(["node", "packages/proxy/bin/m365-proxy.mjs"], cwd=WT, env=env,
                             stdout=open(proxy_out, "w"), stderr=subprocess.STDOUT)
    for _ in range(60):
        try:
            urllib.request.urlopen("http://127.0.0.1:4241/health", timeout=2)
            return
        except Exception:
            time.sleep(1)
    raise SystemExit("proxy did not come up")


def stop_proxy():
    if proxy and proxy.poll() is None:
        proxy.terminate()
        try:
            proxy.wait(15)
        except subprocess.TimeoutExpired:
            proxy.kill()


def proxy_lines():
    return open(proxy_out, errors="replace").read().splitlines()


def classify(calls):
    """Per-turn thoroughness metrics from the client's tool calls [(name, args)]."""
    first_edit = None
    edits = []
    for i, (name, args) in enumerate(calls):
        cmd = (args or {}).get("command", "") if isinstance(args, dict) else ""
        if name in EDIT_TOOLS or (name == "bash" and SHELL_EDIT_RE.search(cmd)):
            edits.append(i)
            first_edit = i if first_edit is None else first_edit
    reads_before = sum(1 for n, a in calls[:first_edit if first_edit is not None else len(calls)]
                       if n in READ_TOOLS or (n == "bash" and not VERIFY_RE.search((a or {}).get("command", ""))))
    last_edit = edits[-1] if edits else None
    verify_after = sum(1 for n, a in calls[(last_edit + 1) if last_edit is not None else len(calls):]
                       if n == "bash" and VERIFY_RE.search((a or {}).get("command", "")))
    verify_any = sum(1 for n, a in calls if n == "bash" and VERIFY_RE.search((a or {}).get("command", "")))
    return {"calls": len(calls), "edits": len(edits), "reads_before_first_edit": reads_before,
            "verify_after_last_edit": verify_after, "verify_any": verify_any}


def run_turn(omp, label, text, timeout=900):
    n0 = len(proxy_lines())
    omp.stdin.write(json.dumps({"id": label, "type": "prompt", "message": text}) + "\n")
    omp.stdin.flush()
    calls, reply, t0 = [], "", time.time()
    rpc = open(f"{OUT}/rpc.ndjson", "a")
    while time.time() - t0 < timeout:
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
            calls.append((ev.get("toolName"), ev.get("args") or ev.get("arguments") or {}))
        elif t == "message_end":
            m = ev.get("message") or {}
            if m.get("role") == "assistant":
                parts = m.get("content") or []
                txt = "".join(p.get("text", "") for p in parts if isinstance(p, dict) and p.get("type") == "text")
                reply = txt or reply
        elif t == "prompt_result" and ev.get("id") == label:
            break
        elif t == "response" and ev.get("id") == label and not ev.get("success", True):
            break
    rpc.close()
    new = proxy_lines()[n0:]
    starts = [l[l.find("native turn start"):] for l in new if "native turn start" in l]
    ends = [l[l.find("native turn end"):] for l in new if "native turn end" in l]
    stops = [l[:300] for l in new if STOP_RE.search(l) and "chat_request sent" not in l]
    capped = any(re.search(r"tools/list=[1-9].*completedCalls=(2[0-9]|[3-9]\d)", e) for e in ends)
    giveup = bool(GIVEUP_RE.search(reply)) or any("NO CONTENT AVAILABLE" in l for l in new)
    return {"label": label, "secs": round(time.time() - t0, 1), "tools": [c[0] for c in calls],
            "call_args": [c[1] for c in calls], **classify(calls), "reply": reply[:600],
            "turn_starts": starts, "turn_ends": ends, "upstream_turns": len(ends),
            "cap20": capped, "giveup": giveup, "stop_lines": stops}


def session(rnd, arm):
    tag = f"r{rnd}-{arm[0]}-{arm[2]}"
    repo = tempfile.mkdtemp(prefix=f"thor-{tag}-", dir="/tmp")
    F.build(repo)
    start_proxy(tag, arm[1], arm[2])
    omp = subprocess.Popen(["omp", "--profile", "m365-dev4241", "--model", "dev4241/claude-auto", "--mode", "rpc"],
                           cwd=repo, env=dict(os.environ, M365_DEV_KEY=KEY), stdin=subprocess.PIPE,
                           stdout=subprocess.PIPE, stderr=open(f"{OUT}/omp-{tag}.err", "w"), text=True, bufsize=1)
    rec = {"round": rnd, "hint": arm[1], "mode": arm[2], "tag": tag, "turns": []}
    stop = None
    try:
        for t, text in enumerate(F.PROMPTS):
            turn = run_turn(omp, f"{tag}-t{t}", text)
            turn["grade"] = F.check(repo, t)
            turn["correct"] = all(turn["grade"].values())
            rec["turns"].append(turn)
            log(f"{tag} t{t} calls={turn['calls']} reads<edit={turn['reads_before_first_edit']} "
                f"verify={turn['verify_after_last_edit']} correct={turn['correct']} cap20={turn['cap20']} "
                f"giveup={turn['giveup']} up={turn['upstream_turns']} {turn['turn_starts'][:1]}")
            if turn["stop_lines"]:
                stop = turn["stop_lines"][0]
                break
            time.sleep(5)
    finally:
        omp.stdin.close()
        omp.terminate()
        try:
            omp.wait(10)
        except subprocess.TimeoutExpired:
            omp.kill()
        stop_proxy()
        shutil.rmtree(repo, ignore_errors=True)
    return rec, stop


results = []
before = metering()
log(f"Opus before: {before}")
lost_streak = 0
last = 0.0
for rnd in range(ROUNDS):
    order = ARMS[rnd % 4:] + ARMS[:rnd % 4]
    if rnd % 2:
        order = order[::-1]
    for arm in order:
        wait = GAP - (time.time() - last)
        if wait > 0:
            time.sleep(wait)
        last = time.time()
        rec, stop = session(rnd, arm)
        results.append(rec)
        json.dump(results, open(f"{OUT}/results.json", "w"), indent=1)
        if stop:
            log(f"STOP: {stop}")
            raise SystemExit(2)
        lost = any(t["giveup"] for t in rec["turns"])
        lost_streak = lost_streak + 1 if lost else 0
        if lost_streak >= 2:
            log("STOP: tools lost in 2 sessions in a row")
            raise SystemExit(3)
    if rnd == 2:
        mid = metering()
        log(f"Opus after round 3: {mid}")
        if before and mid and (mid[0] < before[0] or mid[1] < before[1]):
            log("STOP: Opus allowance dropped")
            raise SystemExit(4)
after = metering()
log(f"Opus after: {after}")
log("done")
