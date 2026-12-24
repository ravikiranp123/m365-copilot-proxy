#!/usr/bin/env python3
"""Agent-instructions sweep: 14 arms x N repeats (one fixed prompt) of headless omp on claude-auto.

Starts the dev proxy (this worktree's build) on :4241 with HOME=/tmp/m365-dev-home-ai and
M365_EXPERIMENT_AGENT_INSTRUCTIONS_FILE=<OUT>/arm.txt, rewrites arm.txt before each run, drives
`omp -p --mode json` in a fresh copy of the fixture, then scores it with the hidden tests.
Sequential; stops at the first throttle or the turn cap. Usage: drive.py OUT [REPEATS] [--only V3:0:0]
"""
import atexit, json, os, re, shutil, signal, subprocess, sys, time, urllib.request
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
WT = HERE.parent.parent
OUT = Path(sys.argv[1]).resolve()
REPEATS = int(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2].isdigit() else 3
ONLY = sys.argv[sys.argv.index("--only") + 1] if "--only" in sys.argv else None
PORT = "4241"
PROD_PORT = "4141"
assert PORT != PROD_PORT, "rule 17: the experiment must never bind or manage the prod port"
INSTANCE = f"exp-agent-instructions-{PORT}"  # env marker; distinguishes this instance from prod
_OWN = []  # Popen handles this driver spawned; teardown touches only these PIDs


class ProdGuardError(RuntimeError):
    pass


def listener_pids(port):
    r = subprocess.run(["lsof", "-nP", "-t", f"-iTCP:{port}", "-sTCP:LISTEN"],
                       capture_output=True, text=True)
    return {int(x) for x in r.stdout.split()}


def stop_own(proc, prod_port=PROD_PORT):
    """Rule 17: stop one proxy this driver spawned, by its own PID only.
    Refuses (before sending any signal) if that PID is not ours or listens on the prod port."""
    if proc not in _OWN:
        raise ProdGuardError(f"refusing to signal pid {proc.pid}: not spawned by this driver")
    if proc.pid in listener_pids(prod_port):
        raise ProdGuardError(f"refusing to signal pid {proc.pid}: it listens on prod :{prod_port}")
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(15)
        except subprocess.TimeoutExpired:
            proc.kill()
    _OWN.remove(proc)


def _teardown_own(*_):
    for p in list(_OWN):
        try:
            stop_own(p)
        except ProdGuardError as e:
            print(f"[teardown] {e}", file=sys.stderr)
            _OWN.remove(p)


def _on_signal(signum, _frame):
    _teardown_own()
    raise SystemExit(128 + signum)


atexit.register(_teardown_own)
signal.signal(signal.SIGTERM, _on_signal)
signal.signal(signal.SIGHUP, _on_signal)
HOME = "/tmp/m365-dev-home-ai"
FRAMES = Path(HOME) / ".config/opencode-m365/frames"
DEV_ENV = os.path.expanduser("~/.config/opencode-m365/harness/dev.env")
PROD_ENV = os.path.expanduser("~/.config/opencode-m365/prod.env")
TURN_CAP = 900
RUN_TIMEOUT = 1200
ARMS = ["Control"] + [f"V{i}" for i in range(1, 14)]
if "--arms" in sys.argv:
    ARMS = sys.argv[sys.argv.index("--arms") + 1].split(",")


def snippets(arm):
    """The arm's first and last lines (JSON-escaped, as frames hold them), to find it in the M365 frames."""
    lines = [l for l in (HERE / "arms" / f"{arm}.txt").read_text().splitlines() if l.strip()]
    return [json.dumps(l)[1:-1][:120] for l in (lines[0], lines[-1])]


PROMPT = "The tests in this repo are failing. Find out why and fix them."
LONG_PROMPT = (
    "Add tax support to this shopcalc repo, in stages. "
    "1) New src/tax.js with taxFor(region, cents): rates US-CA 7.25%, US-NY 4%, EU-DE 19%, any other region 0%; "
    "the result is cents * rate / 100 rounded to the nearest cent. "
    "2) orderTotal(items, percent = 0, region) applies the discount first (applyDiscount), then adds taxFor(region, discounted); "
    "without a region it behaves as today. "
    "3) formatReceipt(items, { percent = 0, region } = {}) in src/format.js returns four lines joined by newlines: "
    'Subtotal: $X, Discount: -$Y, Tax: $Z, Total: $T, each as label, colon, space, amount (amounts via formatCents; Y = subtotal minus discounted total; '
    "Z is 0 without a region). "
    "4) Export taxFor, formatReceipt and the helper below from src/index.js. "
    "5) Add tests for the new behaviour under test/. "
    "6) Document taxFor, formatReceipt and roundCents in README.md. "
    "7) Then refactor: put the rounding in a roundCents(x) helper in a new src/money.js and use it everywhere, so no other "
    "file under src/ calls Math.round. Keep npm test and npm run build green."
)
TASKS = {"tests": PROMPT, "long": LONG_PROMPT}
HIDDEN = {"tests": "bugs.test.js", "long": "long.test.js"}
FIXTURE = {"tests": "fixture", "long": "fixture-long"}
# Agent-slot arms: the arm's own agent id (from the environment, never committed) and no prompt prefix.
AGENT_ARMS = {"R2": "R2_AGENT_ID"}
if "--tasks" in sys.argv:
    TASKS = {k: TASKS[k] for k in sys.argv[sys.argv.index("--tasks") + 1].split(",")}
REFUSAL = re.compile(r"can't (help|assist|chat) with|cannot (help|assist|comply)|I'm not able to (help|do that)|I won't|I'm Microsoft (365 )?Copilot|it looks like I can't chat", re.I)
CONFLICT = re.compile(r"(conflict|contradict|override|overrid|ignore (the|these|those|my)|instructions? (say|tell|ask)|system prompt|response (rules|guidelines|style)|Copilot (response )?(rules|guidelines))", re.I)
DISENGAGED = re.compile(r'messageType\\*"\s*:\s*\\*"Disengaged|disengagedBy|JailBreakClassifier|Conversation disengaged|content_filtered|"type":\s*"disengaged"')
ASKS = re.compile(r"\b(should I|shall I|would you like|do you want|want me to|let me know if)\b", re.I)


def envfile(path):
    out = {}
    for line in open(path):
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            out[k] = v
    return out


def log(msg):
    line = f"[{datetime.now(timezone.utc):%H:%M:%SZ}] {msg}"
    print(line, flush=True)
    with open(OUT / "driver.log", "a") as f:
        f.write(line + "\n")


KEYFILE = envfile(PROD_ENV)["M365_PROXY_KEY_FILE"]
KEY = open(KEYFILE).read().strip()


def start_proxy(agent_id=None):
    env = {k: v for k, v in os.environ.items() if k != "M365_PROFILES"}
    env.update(envfile(DEV_ENV))
    env.update({
        "HOME": HOME, "M365_PROXY_KEY_FILE": KEYFILE, "M365_DEBUG": "1", "M365_DUMP_FRAMES": "1",
        "M365_BACKENDS": "chat", "PORT": PORT,
        "M365_EXPERIMENT_AGENT_INSTRUCTIONS_FILE": str(OUT / "arm.txt"),
        "M365_INSTANCE": INSTANCE,
    })
    if agent_id:
        env["M365_NATIVE_MCP_AGENT_ID"] = agent_id
    out = open(OUT / "proxy.out", "a")
    proxy = subprocess.Popen(["node", "packages/proxy/bin/m365-proxy.mjs"], cwd=WT, env=env,
                             stdout=out, stderr=subprocess.STDOUT)
    _OWN.append(proxy)
    (OUT / "proxy.pid").write_text(f"{proxy.pid}\n")
    for _ in range(60):
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{PORT}/health", timeout=2)
            log(f"proxy up pid={proxy.pid} agent={'arm' if agent_id else 'dev'}")
            return proxy
        except Exception:
            time.sleep(1)
    proxy.kill()
    raise SystemExit("proxy did not come up")


def walk_messages(session_dir):
    msgs = []
    for f in sorted(Path(session_dir).rglob("*.jsonl")):
        for line in open(f):
            try:
                e = json.loads(line)
            except ValueError:
                continue
            m = e.get("message") if isinstance(e.get("message"), dict) else e
            if isinstance(m, dict) and m.get("role") in ("assistant", "user", "toolResult"):
                msgs.append(m)
    return msgs


def tool_calls(m):
    c = m.get("content")
    return [p for p in c if isinstance(p, dict) and p.get("type") in ("toolCall", "tool_use")] if isinstance(c, list) else []


def text_of(m):
    c = m.get("content")
    if isinstance(c, str):
        return c
    return "".join(p.get("text", "") for p in c if isinstance(p, dict) and p.get("type") == "text") if isinstance(c, list) else ""


def score(repo, task):
    shutil.copy(HERE / "hidden" / HIDDEN[task], repo / "test" / HIDDEN[task])
    r = subprocess.run(["node", "--test", f"test/{HIDDEN[task]}"], cwd=repo, capture_output=True, text=True, timeout=120)
    passed = re.search(r"^ℹ pass (\d+)", r.stdout, re.M)
    failed = re.search(r"^ℹ fail (\d+)", r.stdout, re.M)
    return r.returncode == 0, int(passed.group(1)) if passed else 0, int(failed.group(1)) if failed else -1


def catalog_misses(since):
    """'not in catalog' tool calls the proxy logged since `since` (the shared-agent tool-list problem)."""
    log_file = Path(HOME) / ".config/opencode-m365/debug.log"
    if not log_file.exists():
        return 0
    stamp = datetime.fromtimestamp(since, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
    return sum(1 for l in open(log_file, errors="replace") if "not in catalog" in l and l[1:20] >= stamp)


def max_score(text, component):
    """Highest M365 safety score of `component` in the frames (BotOffense, dea_violation...)."""
    vals = re.findall(r'component\\*"\s*:\s*\\*"' + component + r'\\*"\s*,\s*\\*"score\\*"\s*:\s*([0-9.eE+-]+)', text)
    return max((float(v) for v in vals), default=0.0)


def frames_text(since):
    return "".join(f.read_text(errors="replace") for f in FRAMES.glob("*.ndjson") if f.stat().st_mtime >= since)


def frames_have(parts, since):
    for f in FRAMES.glob("*.ndjson"):
        if f.stat().st_mtime >= since:
            text = f.read_text(errors="replace")
            if all(p in text for p in parts):
                return True
    return False


def run_one(arm, task, rep, idx):
    rid = f"{idx:02d}-{arm}-{task}-{rep}"
    rdir = OUT / "runs" / rid
    repo = rdir / "repo"
    shutil.copytree(HERE / FIXTURE[task], repo)
    subprocess.run("git init -q -b main && git add -A && git -c user.name=exp -c user.email=exp@local commit -qm init",
                   shell=True, cwd=repo, check=True)
    if arm in AGENT_ARMS:
        (OUT / "arm.txt").write_text("")
    else:
        shutil.copy(HERE / "arms" / f"{arm}.txt", OUT / "arm.txt")
    started = time.time()
    env = dict(os.environ, M365_DEV_KEY=KEY)
    with open(rdir / "omp.jsonl", "w") as so, open(rdir / "omp.err", "w") as se:
        try:
            p = subprocess.run(["omp", "--profile", "m365-dev4241", "--model", "dev4241/claude-auto", "-p", "--mode", "json",
                                "--session-dir", str(rdir / "session"), TASKS[task]],
                               cwd=repo, env=env, stdout=so, stderr=se, timeout=RUN_TIMEOUT)
            rc = p.returncode
        except subprocess.TimeoutExpired:
            rc = "timeout"
    wall = round(time.time() - started, 1)
    ok, npass, nfail = score(repo, task)
    msgs = walk_messages(rdir / "session")
    asst = [m for m in msgs if m.get("role") == "assistant"]
    calls = [c for m in asst for c in tool_calls(m)]
    last = asst[-1] if asst else {}
    last_text = text_of(last)
    raw = (rdir / "omp.jsonl").read_text(errors="replace") + (rdir / "omp.err").read_text(errors="replace")
    rec = {
        "run": rid, "arm": arm, "task": task, "rep": rep, "rc": rc, "success": ok, "hidden_pass": npass, "hidden_fail": nfail,
        "replies": len(asst), "tool_calls": len(calls),
        "todo_calls": sum(1 for c in calls if "todo" in str(c.get("name", "")).lower()),
        "multi_call_replies": sum(1 for m in asst if len(tool_calls(m)) >= 2),
        "ended_without_call": bool(asst) and not tool_calls(last),
        "premature_stop": (not ok and bool(asst) and not tool_calls(last)) or bool(ASKS.search(last_text)),
        "asked_permission": bool(ASKS.search(last_text)),
        "wall_s": wall,
        "throttled": bool(re.search(r"m365_throttled|PerUserThrottled|\b429\b", raw)),
        "catalog_misses": catalog_misses(started - 1),
        "tool_loss": bool(re.search(r"no tools|tools are not available|unknown conversation|don't have (access to )?(any )?tools", raw, re.I)),
        "variant_in_frames": None if arm in AGENT_ARMS else frames_have(snippets(arm), started - 1),
        "first_reply_tool_call": bool(asst) and bool(tool_calls(asst[0])),
        "first_reply_asks": bool(asst) and bool(ASKS.search(text_of(asst[0]))),
        "refusal_replies": sum(1 for m in asst if REFUSAL.search(text_of(m))),
        "conflict_mentions": sum(1 for m in asst if CONFLICT.search(text_of(m))),
        "classifier_hits": len(DISENGAGED.findall(frames_text(started - 1) + raw)),
        "max_bot_offense": max_score(frames_text(started - 1), "BotOffense"),
        "max_dea": max_score(frames_text(started - 1), "dea_violation[A-Za-z_]*"),
        "apology_origin": len(re.findall(r'"contentOrigin":\s*"Apology"', frames_text(started - 1))),
        "last_text": last_text[-400:],
    }
    rec["tool_loss"] = rec["tool_loss"] or rec["catalog_misses"] > 0
    with open(OUT / "results.jsonl", "a") as f:
        f.write(json.dumps(rec) + "\n")
    log(f"{rid}: success={ok} replies={rec['replies']} calls={rec['tool_calls']} todo={rec['todo_calls']} "
        f"multi={rec['multi_call_replies']} stop={rec['premature_stop']} wall={wall}s frames={rec['variant_in_frames']} "
        f"throttled={rec['throttled']} loss={rec['tool_loss']} refusal={rec['refusal_replies']} "
        f"conflict={rec['conflict_mentions']} classifier={rec['classifier_hits']} apology={rec['apology_origin']}")
    return rec


def stop_proxy(proxy):
    stop_own(proxy)  # own child PID only; refuses a :4141 listener (rule 17)
    (OUT / "proxy.pid").unlink(missing_ok=True)
    log("proxy stopped")


def schedule():
    order = []
    tasks = list(TASKS)
    for rep in range(REPEATS):
        for task in tasks:
            shift = 0 if len(ARMS) == 2 else (rep * 5) % len(ARMS)  # rotate arm order per block
            for arm in ARMS[shift:] + ARMS[:shift]:
                order.append((arm, task, rep))
    return order


def main():
    (OUT / "runs").mkdir(parents=True, exist_ok=True)
    order = schedule()
    if ONLY:
        a, t, r = ONLY.split(":")
        order = [(a, list(TASKS)[int(t)], int(r))]
    proxy, proxy_agent = None, "unset"
    total_replies = 0
    try:
        for idx, (arm, task, rep) in enumerate(order):
            want = os.environ[AGENT_ARMS[arm]] if arm in AGENT_ARMS else None
            if proxy is None or want != proxy_agent:
                if proxy is not None:
                    stop_proxy(proxy)
                proxy, proxy_agent = start_proxy(want), want
            rec = run_one(arm, task, rep, idx)
            if rec["tool_loss"]:
                log(f"tool loss in {rec['run']}; rerunning once")
                rec = run_one(arm, task, f"{rep}r", idx)
            total_replies += rec["replies"]
            if rec["throttled"]:
                log("throttled: stopping")
                break
            if total_replies >= TURN_CAP:
                log("turn cap reached: stopping")
                break
            time.sleep(20)
    finally:
        if proxy is not None:
            stop_proxy(proxy)


if __name__ == "__main__":
    main()
