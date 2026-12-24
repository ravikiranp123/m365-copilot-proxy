"""Live check of M365_NATIVE_REPLAY_DISCOVERY on the dev instance (:4241).

One OMP session in RPC mode (profile m365-dev4241, model claude-auto) on a small
test repo. The dev proxy runs with the flag on and is restarted between rounds,
so the next turn opens a fresh M365 conversation with fresh reason
history-without-pool and replays the session's history.

  case 2: an ordinary turn in the same conversation (no restart): the proxy log
          must say replayDiscovery=off and the turn text must not hold the sentence.
  case 1: x3, restart :4241, then 4 tool-using turns. The first turn must log
          fresh=history-without-pool replayDiscovery=on, its first workspace call
          must reach /mcp (tools/call >= 1, Action3P frame, no "NO CONTENT
          AVAILABLE" / "Loaded tools are: (empty)" received before it), and the
          next 3 turns must keep calling tools.

Fresh threads are spaced at least 150 s apart. The run stops at the first
throttle, quota wall or disengage the proxy logs.

Usage: replay_discovery_live.py <out-dir> <worktree> <test-repo>
"""
import glob, json, os, re, subprocess, sys, time, urllib.request
from datetime import datetime, timezone

OUT, WT, REPO = sys.argv[1], sys.argv[2], sys.argv[3]
os.makedirs(OUT, exist_ok=True)
HOME = "/tmp/m365-dev-home"
FRAMES = f"{HOME}/.config/opencode-m365/frames"
PROD_ENV = os.path.expanduser("~/.config/opencode-m365/prod.env")
DEV_ENV = os.path.expanduser("~/.config/opencode-m365/harness/dev.env")
SENTENCE = "a tool search comes before the first workspace call"
GAP = 150
STOP_RE = re.compile(r"m365_throttled|PerUserThrottled|\"Throttled\"|OutOfCredits|ModelQuotaExhausted|disengaged|Disengaged|content_filtered| 429 ")
FAIL_RE = re.compile(r"NO CONTENT AVAILABLE|Loaded tools are: \(empty\)")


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


proxy, proxy_n = None, 0


def start_proxy():
    global proxy, proxy_n
    proxy_n += 1
    env = {k: v for k, v in os.environ.items() if not k.startswith("M365_")}
    env.update(envfile(DEV_ENV))
    env.update({
        "HOME": HOME, "M365_PROXY_KEY_FILE": KEYFILE, "M365_TRACE": "1", "M365_DUMP_FRAMES": "1",
        "M365_LOG_STDOUT": "1", "M365_BACKENDS": "chat", "PORT": "4241", "M365_NATIVE_REPLAY_DISCOVERY": "1",
    })
    out = open(f"{OUT}/proxy-{proxy_n}.out", "w")
    proxy = subprocess.Popen(["node", "packages/proxy/bin/m365-proxy.mjs"], cwd=WT, env=env, stdout=out, stderr=subprocess.STDOUT)
    for _ in range(60):
        try:
            urllib.request.urlopen("http://127.0.0.1:4241/health", timeout=2)
            log(f"proxy #{proxy_n} up pid={proxy.pid}")
            return
        except Exception:
            time.sleep(1)
    raise SystemExit("proxy did not come up")


def stop_proxy():
    proxy.terminate()
    try:
        proxy.wait(15)
    except subprocess.TimeoutExpired:
        proxy.kill()
    log(f"proxy #{proxy_n} stopped")


def proxy_lines():
    return open(f"{OUT}/proxy-{proxy_n}.out", errors="replace").read().splitlines()


def recv_check(since_ms):
    """Frame dumps written since `since_ms`: does a failure string arrive before the first Action3P?"""
    out = []
    for f in sorted(glob.glob(f"{FRAMES}/*.ndjson"), key=os.path.getmtime):
        if os.path.getmtime(f) * 1000 < since_ms:
            continue
        sent_sentence, first_fail, first_a3 = False, None, None
        for i, line in enumerate(open(f, errors="replace")):
            if '"dir":"send"' in line:
                sent_sentence = sent_sentence or SENTENCE in line
                continue
            if first_a3 is None and "Action3P" in line:
                first_a3 = i
            if first_fail is None and FAIL_RE.search(line):
                first_fail = i
        out.append({"frames": os.path.basename(f), "sentence_sent": sent_sentence,
                    "action3p": first_a3 is not None,
                    "fail_before_action3p": first_fail is not None and (first_a3 is None or first_fail < first_a3)})
    return out


omp = None
rpc_log = open(f"{OUT}/rpc.ndjson", "w")
turns = []
last_fresh = 0.0


def prompt(label, text, fresh=False, timeout=600):
    global last_fresh
    if fresh:
        wait = GAP - (time.time() - last_fresh)
        if wait > 0:
            log(f"pacing {wait:.0f} s before a fresh thread")
            time.sleep(wait)
        last_fresh = time.time()
    since_ms = time.time() * 1000
    n_before = len(proxy_lines())
    log(f"{label} prompt: {text}")
    omp.stdin.write(json.dumps({"id": label, "type": "prompt", "message": text}) + "\n")
    omp.stdin.flush()
    tools, reply = [], ""
    deadline = time.time() + timeout
    while time.time() < deadline:
        line = omp.stdout.readline()
        if not line:
            raise SystemExit("omp exited")
        rpc_log.write(line)
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        t = ev.get("type")
        if t == "tool_execution_start":
            tools.append(ev.get("toolName"))
        elif t == "message_end":
            m = ev.get("message") or {}
            if m.get("role") == "assistant":
                parts = m.get("content") or []
                reply = "".join(p.get("text", "") for p in parts if isinstance(p, dict) and p.get("type") == "text") or reply
        elif t == "prompt_result" and ev.get("id") == label:
            break
        elif t == "response" and ev.get("id") == label and not ev.get("success", True):
            log(f"{label} rejected: {ev}")
            break
    new = proxy_lines()[n_before:]
    starts = [l for l in new if "native turn start" in l]
    ends = [l for l in new if "native turn end" in l]
    stops = [l for l in new if STOP_RE.search(l) and "chat_request sent" not in l]
    rec = {"label": label, "prompt": text, "client_tools": tools, "reply": reply[:400],
           "turn_starts": [l[l.find("native turn start"):][:300] for l in starts],
           "turn_ends": [l[l.find("native turn end"):][:300] for l in ends],
           "frames": recv_check(since_ms), "stop_lines": stops[:5]}
    turns.append(rec)
    json.dump(turns, open(f"{OUT}/turns.json", "w"), indent=1)
    log(f"{label} tools={tools} starts={rec['turn_starts'][:1]} ends={rec['turn_ends'][:1]}")
    if stops:
        log(f"STOP: {stops[0][:300]}")
        finish()
        raise SystemExit(2)
    return rec


def finish():
    if omp:
        omp.stdin.close()
        omp.terminate()
    stop_proxy()


start_proxy()
omp = subprocess.Popen(
    ["omp", "--profile", "m365-dev4241", "--model", "dev4241/claude-auto", "--mode", "rpc"],
    cwd=REPO, env=dict(os.environ, M365_DEV_KEY=KEY), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
    stderr=open(f"{OUT}/omp.err", "w"), text=True, bufsize=1,
)

prompt("w1", "Read README.md in this repo and tell me what config.txt is for.", fresh=True)
time.sleep(5)
prompt("w2", "Run `git log --oneline` with bash and tell me how many commits there are.")
time.sleep(5)
prompt("case2", "Use grep to find every line containing 'lanternfish' in this repo, then tell me which files have it.")

follow = [
    "Now read config.txt and tell me the threads setting.",
    "Run `ls -la` with bash and tell me how many files are in the repo root.",
    "Read notes.txt and tell me what v1.3 shipped.",
]
for r in (1, 2, 3):
    log(f"round {r}: restarting :4241 (OMP session stays open)")
    stop_proxy()
    time.sleep(3)
    start_proxy()
    time.sleep(5)
    prompt(f"r{r}-t0", "Run `git status` in this repo with bash and tell me the branch.", fresh=True)
    for i, text in enumerate(follow, 1):
        time.sleep(5)
        prompt(f"r{r}-t{i}", text)

finish()
log("done")
