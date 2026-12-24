#!/usr/bin/env python3
"""Agent-instructions sweep: 5 arms x 3 tasks x N repeats of headless omp on claude-auto.

Starts the dev proxy (this worktree's build) on :4241 with HOME=/tmp/m365-dev-home-ai and
M365_EXPERIMENT_AGENT_INSTRUCTIONS_FILE=<OUT>/arm.txt, rewrites arm.txt before each run, drives
`omp -p --mode json` in a fresh copy of the fixture, then scores it with the hidden tests.
Sequential; stops at the first throttle or the turn cap. Usage: drive.py OUT [REPEATS] [--only A:1:0]
"""
import json, os, re, shutil, subprocess, sys, time, urllib.request
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
WT = HERE.parent.parent
OUT = Path(sys.argv[1]).resolve()
REPEATS = int(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2].isdigit() else 2
ONLY = sys.argv[sys.argv.index("--only") + 1] if "--only" in sys.argv else None
PORT = "4241"
HOME = "/tmp/m365-dev-home-ai"
FRAMES = Path(HOME) / ".config/opencode-m365/frames"
DEV_ENV = os.path.expanduser("~/.config/opencode-m365/harness/dev.env")
PROD_ENV = os.path.expanduser("~/.config/opencode-m365/prod.env")
TURN_CAP = 900
RUN_TIMEOUT = 1200
ARMS = "ABCDE"
SNIPPET = {
    "A": "Use the available connected tools to complete the user request",
    "B": "Use the connected tools to complete the user",
    "C": "You are the model behind a coding agent harness (omp). The harness system prompt",
    "D": "Work by the harness system prompt and the task instructions",
    "E": "you act as the omp coding agent, not as the Microsoft 365 Copilot chat assistant",
}
TASKS = {
    "bugs": "Users report three problems in this shopcalc repo: asking paginate for page 1 returns the second page's items; "
            "discounted totals from applyDiscount are sometimes one cent lower than expected; and formatCents shows 1205 cents as "
            "\"$12.5\" instead of \"$12.05\". Fix them and keep the existing tests passing.",
    "feature": "Add a parseCoupon(input) function to this shopcalc repo. It accepts codes of the form SAVE<n> (case-insensitive, "
               "surrounding whitespace ignored) where n is an integer from 1 to 99, and returns { code, percent } with the code "
               "uppercased and percent = n. Anything else, including non-strings, returns null. Export it from src/index.js, add "
               "tests for it under test/, and document it in README.md.",
    "rename": "Rename the function computeTotal to cartSubtotal everywhere in this shopcalc repo (source, tests and README), "
              "and keep `npm run build` and `npm test` green.",
}
HIDDEN = {"bugs": "bugs.test.js", "feature": "feature.test.js", "rename": "rename.test.js"}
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


def start_proxy():
    env = {k: v for k, v in os.environ.items() if k != "M365_PROFILES"}
    env.update(envfile(DEV_ENV))
    env.update({
        "HOME": HOME, "M365_PROXY_KEY_FILE": KEYFILE, "M365_DEBUG": "1", "M365_DUMP_FRAMES": "1",
        "M365_BACKENDS": "chat", "PORT": PORT,
        "M365_EXPERIMENT_AGENT_INSTRUCTIONS_FILE": str(OUT / "arm.txt"),
    })
    out = open(OUT / "proxy.out", "a")
    proxy = subprocess.Popen(["node", "packages/proxy/bin/m365-proxy.mjs"], cwd=WT, env=env,
                             stdout=out, stderr=subprocess.STDOUT)
    for _ in range(60):
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{PORT}/health", timeout=2)
            log(f"proxy up pid={proxy.pid}")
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


def frames_have(snippet, since):
    for f in FRAMES.glob("*.ndjson"):
        if f.stat().st_mtime >= since and snippet in f.read_text(errors="replace"):
            return True
    return False


def run_one(arm, task, rep, idx):
    rid = f"{idx:02d}-{arm}-{task}-{rep}"
    rdir = OUT / "runs" / rid
    repo = rdir / "repo"
    shutil.copytree(HERE / "fixture", repo)
    subprocess.run("git init -q -b main && git add -A && git -c user.name=exp -c user.email=exp@local commit -qm init",
                   shell=True, cwd=repo, check=True)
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
        "tool_loss": bool(re.search(r"no tools|tools are not available|unknown conversation|don't have (access to )?(any )?tools", raw, re.I)),
        "variant_in_frames": frames_have(SNIPPET[arm], started - 1),
        "last_text": last_text[-400:],
    }
    with open(OUT / "results.jsonl", "a") as f:
        f.write(json.dumps(rec) + "\n")
    log(f"{rid}: success={ok} replies={rec['replies']} calls={rec['tool_calls']} todo={rec['todo_calls']} "
        f"multi={rec['multi_call_replies']} stop={rec['premature_stop']} wall={wall}s frames={rec['variant_in_frames']} "
        f"throttled={rec['throttled']} loss={rec['tool_loss']}")
    return rec


def schedule():
    order = []
    tasks = list(TASKS)
    for rep in range(REPEATS):
        for t_i, task in enumerate(tasks):
            shift = (rep * len(tasks) + t_i) % len(ARMS)  # rotate arm order per block
            for arm in ARMS[shift:] + ARMS[:shift]:
                order.append((arm, task, rep))
    return order


def main():
    (OUT / "runs").mkdir(parents=True, exist_ok=True)
    order = schedule()
    if ONLY:
        a, t, r = ONLY.split(":")
        order = [(a, list(TASKS)[int(t)], int(r))]
    proxy = start_proxy()
    total_replies = 0
    try:
        for idx, (arm, task, rep) in enumerate(order):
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
        proxy.terminate()
        try:
            proxy.wait(15)
        except subprocess.TimeoutExpired:
            proxy.kill()
        log("proxy stopped")


if __name__ == "__main__":
    main()
