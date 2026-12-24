"""None-free reproduction on :4241 (coordinator msg_543f7e2a830e, 2026-12-24).

One dev profile (testuser10005, dev agent) and two harnesses with different tool lists:
  A (OMP-like):   bash(command), read(path)
  B (Goose-like): shell(command), text_editor(path, command)
A binds the only profile. B then arrives with no free profile:
  share mode (today): B's turn runs on A's profile, so M365 holds B's tool list.
  wait mode (fix):    B waits up to M365_TOOL_PROFILE_WAIT_MS, then gets 429; A is untouched.
A keeps working before, during and after B. Each tool result carries a nonce, so a call
whose real result reached the model is one whose nonce is in the answer.

usage: nonefree_repro.py <tag> <share|wait> [rounds]
"""
import glob, json, os, re, subprocess, sys, threading, time, urllib.request, uuid
from datetime import datetime, timezone, timedelta

TAG, MODE = sys.argv[1], sys.argv[2]
ROUNDS = int(sys.argv[3]) if len(sys.argv) > 3 else 2
OUT = f"/tmp/m365-dev-live/runs/{TAG}"
os.makedirs(OUT, exist_ok=True)
WT = "/Users/ravi/projects/proxies/m365-wt-nonefree"
HOME = "/tmp/m365-dev-home-nf"
CFG = f"{HOME}/.config/opencode-m365"
FRAMES = f"{CFG}/frames"
PROD_ENV = os.path.expanduser("~/.config/opencode-m365/prod.env")
DEV_ENV = os.path.expanduser("~/.config/opencode-m365/harness/dev.env")
IST = timezone(timedelta(hours=5, minutes=30))
MISSING = re.compile(r"NO CONTENT AVAILABLE|Loaded tools are|Could not find tool", re.I)
THROTTLE = re.compile(r"Throttled|PerUserThrottled|OutOfCredits|m365_throttled", re.I)


class Throttled(Exception):
    """An M365 throttle (not the proxy's own tool_profile_busy 429): the run stops here."""


def check_throttle(h, n, res):
    err = res["error"] or ""
    if "tool_profile_busy" in err:
        return
    if THROTTLE.search(err) or res["status"] == 429:
        raise Throttled(f"{h} task {n}: {err[:200]}")


def fn(name, props):
    return {"type": "function", "function": {"name": name, "description": f"{name} tool",
            "parameters": {"type": "object", "properties": {p: {"type": "string"} for p in props}, "required": props[:1]}}}


HARNESS = {
    "A": {"tools": [fn("bash", ["command"]), fn("read", ["path"])], "system": "You are omp's coding assistant. Answer briefly.",
          "ask": "run git status with bash and tell me the nonce line it prints."},
    "B": {"tools": [fn("shell", ["command"]), fn("text_editor", ["path", "command"])], "system": "You are goose, a general-purpose agent. Answer briefly.",
          "ask": "run git status with the shell tool and tell me the nonce line it prints."},
}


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
lock = threading.Lock()


def stamp():
    n = datetime.now(timezone.utc)
    return f"{n.astimezone(IST):%H:%M:%S} IST ({n:%H:%M:%SZ})"


def log(msg):
    line = f"[{stamp()}] {msg}"
    with lock:
        print(line, flush=True)
        with open(f"{OUT}/driver.log", "a") as f:
            f.write(line + "\n")


def start_proxy():
    for f in ("tool-bindings.json", "conversations.json"):
        try:
            os.remove(f"{CFG}/{f}")
        except FileNotFoundError:
            pass
    dev = envfile(DEV_ENV)
    env = {k: v for k, v in os.environ.items() if not k.startswith("M365_")}
    env.update({k: v for k, v in dev.items() if k != "M365_NATIVE_MCP_AGENT_ID"})  # the profile carries the agent
    env.update({"HOME": HOME, "M365_PROXY_KEY_FILE": KEYFILE, "M365_TRACE": "1", "M365_DUMP_FRAMES": "1",
                "M365_LOG_STDOUT": "1", "M365_BACKENDS": "chat", "PORT": "4241", "M365_PROFILES": "1",
                "M365_TOOL_PROFILE_NONE_FREE": MODE, "M365_TOOL_PROFILE_WAIT_MS": "60000"})
    out = open(f"{OUT}/proxy.out", "w")
    p = subprocess.Popen(["node", "packages/proxy/bin/m365-proxy.mjs"], cwd=WT, env=env, stdout=out, stderr=subprocess.STDOUT)
    for _ in range(60):
        try:
            urllib.request.urlopen("http://127.0.0.1:4241/health", timeout=2)
            log(f"proxy up pid={p.pid} mode={MODE}")
            return p
        except Exception:
            time.sleep(1)
    raise SystemExit("proxy did not come up")


def post(h, messages, timeout=300):
    body = {"model": "claude-auto", "stream": True, "messages": messages, "tools": HARNESS[h]["tools"]}
    req = urllib.request.Request("http://127.0.0.1:4241/v1/chat/completions", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json", "Authorization": f"Bearer {KEY}", "User-Agent": f"harness-{h}"})
    res = {"text": "", "call": None, "error": None, "status": 200}
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            for raw in r:
                line = raw.decode("utf-8", "replace").strip()
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if data == "[DONE]":
                    break
                ev = json.loads(data)
                if "error" in ev:
                    res["error"] = json.dumps(ev["error"])[:300]
                    break
                ch = (ev.get("choices") or [{}])[0]
                d = ch.get("delta") or {}
                res["text"] += d.get("content") or ""
                for tc in d.get("tool_calls") or []:
                    res["call"] = {"id": tc["id"], "name": tc["function"]["name"], "arguments": tc["function"].get("arguments", "{}")}
                if ch.get("finish_reason"):
                    break
    except urllib.error.HTTPError as e:
        res["status"] = e.code
        res["error"] = f"HTTP {e.code} Retry-After={e.headers.get('Retry-After')}: {e.read()[:300].decode('utf-8', 'replace')}"
    except Exception as e:
        res["error"] = f"{type(e).__name__}: {e}"
    return res


def task(h, conv, n):
    """One user request in harness h's conversation `conv` (a list, extended in place)."""
    conv.append({"role": "user", "content": f"Task {n}: {HARNESS[h]['ask']}"})
    t0, calls, nonces = time.time(), [], []
    res = post(h, conv)
    check_throttle(h, n, res)
    while res["call"] and len(calls) < 3:
        nonce = uuid.uuid4().hex[:10]
        nonces.append(nonce)
        calls.append(res["call"]["name"])
        conv += [{"role": "assistant", "content": res["text"] or None, "tool_calls": [{"id": res["call"]["id"], "type": "function", "function": {"name": res["call"]["name"], "arguments": res["call"]["arguments"]}}]},
                 {"role": "tool", "tool_call_id": res["call"]["id"], "content": f"On branch main\nnothing to commit, working tree clean\nnonce: {nonce}"}]
        res = post(h, conv)
        check_throttle(h, n, res)
    conv.append({"role": "assistant", "content": res["text"]})
    own = {t["function"]["name"] for t in HARNESS[h]["tools"]}
    rec = {"harness": h, "task": n, "at": stamp(), "t0": t0, "elapsed_s": round(time.time() - t0, 1), "calls": calls,
           "foreign_call_names": [c for c in calls if c not in own], "nonce_in_answer": any(x in res["text"] for x in nonces),
           "status": res["status"], "error": res["error"], "answer_head": res["text"][:200]}
    log(f"{h} task {n}: calls={calls} nonce={rec['nonce_in_answer']} status={res['status']} err={(res['error'] or '')[:120]} ({rec['elapsed_s']} s)")
    return rec


def evidence(t_start):
    """Per conversation: tool-profile routing, /mcp calls and not-in-catalog names, CoT markers."""
    lines = open(f"{OUT}/proxy.out", errors="replace").read().splitlines()
    routing = [l[26:].strip()[:160] for l in lines if "tool-profile " in l]
    not_cat = [re.sub(r".*tools/call ", "", l)[:120] for l in lines if "not in catalog" in l]
    mcp_calls = [re.sub(r".*tools/call ", "", l)[:120] for l in lines if "[mcp] tools/call" in l and "not in catalog" not in l]
    lists = [re.sub(r".*tools/list ", "", l)[:120] for l in lines if "[mcp] tools/list" in l]
    markers = 0
    for f in glob.glob(f"{FRAMES}/*.ndjson"):
        if os.path.getmtime(f) < t_start:
            continue
        for line in open(f, errors="replace"):
            if '"recv"' in line and "ChainOfThought" in line and MISSING.search(line):
                markers += 1
                break
    return {"routing": routing, "mcp_tools_list": lists, "mcp_tools_call": mcp_calls, "not_in_catalog": not_cat, "turns_with_cot_marker": markers}


def main():
    t_start = time.time()
    proxy = start_proxy()
    recs, throttled = [], None
    try:
        for r in range(1, ROUNDS + 1):
            a, b = [{"role": "system", "content": HARNESS["A"]["system"]}], [{"role": "system", "content": HARNESS["B"]["system"]}]
            recs.append(task("A", a, f"{r}.1"))  # A binds the only profile
            time.sleep(5)
            # B arrives with no free profile; A keeps working while B is in flight.
            out = {}

            def run_b():
                try:
                    out["b"] = task("B", b, f"{r}.1")
                except Throttled as e:
                    out["throttled"] = e
            tb = threading.Thread(target=run_b)
            tb.start()
            time.sleep(3)
            recs.append(task("A", a, f"{r}.2"))
            tb.join()
            if "throttled" in out:
                raise out["throttled"]
            recs.append(out["b"])
            time.sleep(5)
            recs.append(task("A", a, f"{r}.3"))
            if r < ROUNDS:
                log("cooldown 6 min (bindings and M365's tool-list cache expire)")
                time.sleep(360)
    except Throttled as e:
        throttled = str(e)
        log(f"STOP: throttled: {throttled}")
    finally:
        time.sleep(5)
        proxy.terminate()
        try:
            proxy.wait(15)
        except subprocess.TimeoutExpired:
            proxy.kill()
    ev = evidence(t_start)
    json.dump({"mode": MODE, "tasks": recs, "throttled": throttled, "evidence": ev}, open(f"{OUT}/result.json", "w"), indent=1)
    log(f"done mode={MODE}: not_in_catalog={len(ev['not_in_catalog'])} cot_marker_turns={ev['turns_with_cot_marker']}")


if __name__ == "__main__":
    main()
