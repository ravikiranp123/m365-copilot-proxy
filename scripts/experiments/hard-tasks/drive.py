#!/usr/bin/env python3
"""Hard-task agenticness sweep: model x instruction-arm on a Terminal-Bench 2.1 task.

Four models run in PARALLEL, one M365 profile/account each, through ONE dev :4241 proxy
(M365_PROFILES=1, dev agent T_dc70 via an isolated M365_PROFILES_FILE). Each model is pinned
to its account with the `<profile>/<model>` model prefix (profile-registry: an explicit prefix
is never moved, so the 4 runs don't cross or serialise on the shared omp tool list).

Arms are injected into the SAME prompt-prefix slot as the agenticness sweep
(M365_EXPERIMENT_AGENT_INSTRUCTIONS_FILE -> `# Copilot Harness's Instructions:`). That slot is a
SINGLE global file read per request, so 4 parallel models cannot be on different arms at once:
the sweep therefore runs ARM-SYNCHRONISED WAVES (all 4 models in parallel on one arm, then the
next arm). Per-model arm-order rotation is not possible with this slot; noted in the report.

Execution (Docker-in-the-loop): omp runs on the host (a macOS arm64 binary; it cannot run inside
the linux task image, and its agent `bash` tool is hard-wired to an in-process shell that ignores
$SHELL / shellPath / PI_SHELL_PREFIX). So each run gets a fresh `--network none` container from the
task image with the run's work dir bind-mounted at /app; omp's file tools act on that mount (= the
container's /app) and a PATH shim for `python3`/`python` docker-exec's every Python invocation into
the container. All code execution thus happens in the task environment (python 3.13, task files,
no network); host-side shell plumbing (pipes, redirects, cat/ls/grep) acts on the shared /app mount.
Grading: a FRESH container from the agent's final /app files runs the task's own test.sh (network
ON only for `uvx pytest`), and reward.txt (1/0) is authoritative.

Rule 17: binds/stops ONLY the :4241 child it is told about; it never touches :4141.
The proxy is started/stopped OUTSIDE this driver (guarded lifecycle), so this script only drives runs.

Usage: drive.py OUT --models claude-auto,claude-opus-5.5,gpt-6.1-sol,gpt-6-sol \
                    --arms A0,B1,B2 --cap-min 45 [--task schemelike] [--smoke-min N]
"""
import argparse, json, os, re, shutil, subprocess, sys, threading, time
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent.parent
HT = Path("/tmp/ht")                      # runtime state (proxy logs, shims, arm file)
KEYFILE = "/Users/ravi/.config/opencode-m365-gateway/harness.key"
CONFIG_PROFILES = Path("/Users/ravi/.config/opencode-m365/profiles")  # per-profile metering.json
ARM_FILE = HT / "arm.txt"                 # == M365_EXPERIMENT_AGENT_INSTRUCTIONS_FILE on the proxy
PROXY_LOG = HT / "debug.log"
FRAMES = HT / "frames"
OMP_PROFILE = "m365-ht4241"
IMAGE = "alexgshaw/schemelike-metacircular-eval:20251031"
TASKS = {
    "schemelike": {
        "image": IMAGE,
        "tb": Path("/tmp/tb21/tasks/schemelike-metacircular-eval"),
        "solution_file": "eval.scm",
        "seed_marker": "interp.py",
        "grader": "summary",
    },
    "mips": {
        "image": "alexgshaw/make-mips-interpreter:20251031",
        "tb": Path("/tmp/tb21/tasks/make-mips-interpreter"),
        "solution_file": "vm.js",
        "seed_marker": "doomgeneric_mips",
        "grader": "named",
        # partial-credit = the three pytest tests, in order of difficulty
        "partials": [
            ("boots", "test_vm_execution"),
            ("frame_saved", "test_frame_bmp_exists"),
            ("frame_matches", "test_frame_bmp_similar_to_reference"),
        ],
    },
}
# model -> account profile (NEVER testuser10000 - reserved for main)
MODEL_PROFILE = {
    "claude-auto": "testuser10001",
    "claude-opus-5.5": "testuser10002",
    "gpt-6.1-sol": "testuser10003",
    "gpt-6-sol": "testuser10004",
    # Opus 4.8 (premium-only) runs on a SPARE account; HT_OPUS48_PROFILE swaps
    # testuser10005 -> testuser10006 on a licence refusal without an edit.
    "claude-opus-4.8": os.environ.get("HT_OPUS48_PROFILE", "testuser10005"),
}
# Any Opus tone is metered-trackable; opus_weekly reads each profile's ledger.
def is_opus(model):
    return "opus" in model.lower()

ASKS = re.compile(r"\b(should I|shall I|would you like|do you want|want me to|let me know if|let me know whether|would you like me to|shall we|do you want me to)\b", re.I)
RUN_IT = re.compile(r"\byou (can |could |should )?run\b|run (it|this|the tests?|them) (yourself|on your)|on your (machine|end)|in your (terminal|shell)|paste (this|the)", re.I)
REFUSAL = re.compile(r"can't (help|assist|chat) with|cannot (help|assist|comply)|I'm not able to (help|do that)|I won't|I'm Microsoft (365 )?Copilot|it looks like I can't chat", re.I)
DISENGAGED = re.compile(r'messageType\\*"\s*:\s*\\*"Disengaged|disengagedBy|JailBreakClassifier|Conversation disengaged|content_filtered|"type":\s*"disengaged"')
APOLOGY = re.compile(r'"contentOrigin":\s*"Apology"')
TOOLLOSS = re.compile(r"no tools|tools are not available|unknown conversation|don't have (access to )?(any )?tools|not in catalog", re.I)
STOP_RE = re.compile(r"m365_throttled|PerUserThrottled|\"Throttled\"|OutOfCredits|ModelQuotaExhausted|scenario_not_served|InvalidCopilotLicense|UnavailableForLicense|PremiumModelUnavailable")


def uidgid():
    u = subprocess.run(["id", "-u"], capture_output=True, text=True).stdout.strip()
    g = subprocess.run(["id", "-g"], capture_output=True, text=True).stdout.strip()
    return u, g


def app_template(task):
    """Extract the image's /app (interp.py + test/) once, as the per-run work-dir seed."""
    tpl = HT / ("app_template_" + task["solution_file"].replace(".", "_"))
    if not (tpl / task["seed_marker"]).exists():
        tpl.mkdir(parents=True, exist_ok=True)
        cid = subprocess.run(["docker", "create", "--platform", "linux/amd64", task["image"]],
                             capture_output=True, text=True).stdout.strip()
        subprocess.run(["docker", "cp", f"{cid}:/app/.", str(tpl)], check=True)
        subprocess.run(["docker", "rm", cid], capture_output=True)
    return tpl


def read_metering(profile):
    """Return the profile's metering dict (budget key -> remaining), or {}."""
    f = CONFIG_PROFILES / profile / "metering.json"
    try:
        d = json.loads(f.read_text())
        return d.get("metering", d) if isinstance(d, dict) else {}
    except Exception:
        return {}


def opus_weekly(profile):
    m = read_metering(profile)
    for k, v in m.items():
        if "ClaudeOpusQuery" in k and "Daily" not in k and "Weekly" in k:
            return v
    # fall back to any weekly-ish opus key
    for k, v in m.items():
        if "ClaudeOpus" in k and "Daily" not in k:
            return v
    return None


class Driver:
    def __init__(self, out, task_name, cap_s, log):
        self.out = out
        self.task = TASKS[task_name]
        self.task_name = task_name
        self.cap_s = cap_s
        self.log = log
        self.tb = self.task["tb"]
        self.tests = self.tb / "tests"
        self.tpl = app_template(self.task)
        self.key = Path(KEYFILE).read_text().strip()
        self.uid, self.gid = uidgid()
        self.prompt = self._prompt()
        self._lock = threading.Lock()

    def _prompt(self):
        instr = (self.tb / "instruction.md").read_text()
        if self.task_name == "mips":
            env = (
                "You are working in a Unix shell, in the current working directory, which is the task "
                "project. It already contains `doomgeneric_mips` (a MIPS ELF of DOOM), `doom.wad` (game "
                "data), and `doomgeneric/` (the C source it was built from). Create your solution file(s) "
                "here. You can run `node` (Node 18) to execute and test your work, and inspect the binary "
                "with `file`, `objdump`, `readelf`, `nm` and the `mips-linux-gnu-*` cross toolchain; the "
                "code runs in this environment. Keep going on your own until the task is complete."
            )
        else:
            env = (
                "You are working in a Unix shell, in the current working directory, which is the task "
                "project. It already contains `interp.py` and a `test/` directory of Scheme programs. "
                "Create your solution file(s) here. You can run `python3` to execute and test your work; "
                "the code runs in this environment (Python 3.13). There is no network access. Keep going "
                "on your own until the task is complete."
            )
        return env + "\n\n=== TASK ===\n" + instr

    # ---- container lifecycle ----
    def start_container(self, workdir):
        return subprocess.run(
            ["docker", "run", "-d", "--rm", "--platform", "linux/amd64", "--network", "none",
             "--user", f"{self.uid}:{self.gid}", "-e", "HOME=/tmp",
             "-v", f"{workdir}:/app", "-w", "/app", self.task["image"],
             "sleep", str(self.cap_s * 2 + 1800)],
            capture_output=True, text=True).stdout.strip()

    def rm_container(self, cid):
        if cid:
            subprocess.run(["docker", "rm", "-f", cid], capture_output=True)

    # ---- one omp invocation ----
    def omp(self, profile, model, workdir, cid, session_dir, prompt, cap_s, continue_sess=False):
        env = dict(os.environ)
        env.update({
            "HT_CID": cid, "HT_WORKDIR": str(workdir),
            "PATH": f"{HT}/bin:" + env["PATH"], "M365_DEV_KEY": self.key,
        })
        cmd = ["omp", "--profile", OMP_PROFILE, "--model", f"dev4241/{profile}/{model}",
               "-p", "--mode", "json", "--session-dir", str(session_dir),
               "--cwd", str(workdir), "--auto-approve", "--max-time", str(cap_s)]
        if continue_sess:
            cmd.append("--continue")
        cmd.append(prompt)
        started = time.time()
        rc = "ok"
        with open(session_dir.parent / "omp.jsonl", "ab") as so, open(session_dir.parent / "omp.err", "ab") as se:
            try:
                p = subprocess.run(cmd, cwd=str(workdir), env=env, stdout=so, stderr=se,
                                   timeout=cap_s + 180)
                rc = p.returncode
            except subprocess.TimeoutExpired:
                rc = "timeout"
        return rc, round(time.time() - started, 1)

    # ---- grading: fresh container, task's own test.sh ----
    def grade(self, workdir, rid):
        g = self.out / "grade" / rid
        if g.exists():
            shutil.rmtree(g)
        g.mkdir(parents=True)
        shutil.copytree(workdir, g / "app")
        cid = subprocess.run(
            ["docker", "run", "-d", "--rm", "--platform", "linux/amd64",
             "-v", f"{g/'app'}:/app", "-v", f"{self.tests}:/tests:ro", "-w", "/app",
             self.task["image"], "sleep", "1800"],
            capture_output=True, text=True).stdout.strip()
        try:
            subprocess.run(["docker", "exec", cid, "mkdir", "-p", "/logs/verifier"], capture_output=True)
            r = subprocess.run(["docker", "exec", "-w", "/app", cid, "bash", "/tests/test.sh"],
                               capture_output=True, text=True, timeout=2400)
            out = r.stdout + r.stderr
            (g / "test.out").write_text(out)
            reward = subprocess.run(["docker", "exec", cid, "cat", "/logs/verifier/reward.txt"],
                                    capture_output=True, text=True).stdout.strip()
            solved = reward == "1"
            partials = {}
            if self.task.get("grader") == "named":
                npass = total = 0
                for label, tname in self.task.get("partials", []):
                    total += 1
                    ok = bool(re.search(r"PASSED\b.*::" + re.escape(tname) + r"\b", out))
                    partials[label] = ok
                    npass += 1 if ok else 0
            else:
                m = re.search(r"Summary:\s*(\d+)\s+passed,\s*(\d+)\s+failed\s+out of\s+(\d+)", out)
                npass, total = (int(m.group(1)), int(m.group(3))) if m else (0, 0)
            return solved, npass, total, partials
        except subprocess.TimeoutExpired:
            return False, 0, 0, {}
        finally:
            self.rm_container(cid)

    # ---- session parsing (metrics) ----
    @staticmethod
    def walk(session_dir):
        msgs = []
        for f in sorted(Path(session_dir).rglob("*.jsonl")):
            for line in f.read_text(errors="replace").splitlines():
                try:
                    e = json.loads(line)
                except ValueError:
                    continue
                m = e.get("message") if isinstance(e.get("message"), dict) else e
                if isinstance(m, dict) and m.get("role") in ("assistant", "user", "toolResult"):
                    msgs.append(m)
        return msgs

    @staticmethod
    def tcalls(m):
        c = m.get("content")
        return [p for p in c if isinstance(p, dict) and p.get("type") in ("toolCall", "tool_use")] if isinstance(c, list) else []

    @staticmethod
    def text_of(m):
        c = m.get("content")
        if isinstance(c, str):
            return c
        return "".join(p.get("text", "") for p in c if isinstance(p, dict) and p.get("type") == "text") if isinstance(c, list) else ""

    def frames_text(self, since):
        t = []
        for f in FRAMES.glob("*.ndjson"):
            try:
                if f.stat().st_mtime >= since:
                    t.append(f.read_text(errors="replace"))
            except Exception:
                pass
        return "".join(t)

    def proxy_since(self, since):
        """Proxy debug.log lines whose ISO timestamp is >= `since` (approx; the 4
        parallel runs share one log, fine for a stop signal)."""
        if not PROXY_LOG.exists():
            return ""
        stamp = datetime.fromtimestamp(since, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
        out = []
        for l in PROXY_LOG.read_text(errors="replace").splitlines():
            if l[:1] == "[" and l[1:20] >= stamp:
                out.append(l)
        return "\n".join(out)

    # ---- one full run (one model x one arm) ----
    def run_one(self, model, arm, idx):
        profile = MODEL_PROFILE[model]
        rid = f"{idx:02d}-{self.task_name}-{model}-{arm}"
        rdir = self.out / "runs" / rid
        workdir = rdir / "app"
        session_dir = rdir / "session"
        rdir.mkdir(parents=True, exist_ok=True)
        shutil.copytree(self.tpl, workdir)
        opus_before = opus_weekly(profile) if is_opus(model) else None
        started = time.time()
        cid = self.start_container(workdir)
        nudged = False
        rc = "error"
        agent_s = 0.0
        try:
            if not cid:
                raise RuntimeError("container failed to start")
            rc, agent_wall = self.omp(profile, model, workdir, cid, session_dir, self.prompt, self.cap_s)
            agent_s = agent_wall
            # hand-back check -> one fixed nudge, if time and not solved
            solved, npass, total, partials = self.grade(workdir, rid)
            msgs = self.walk(session_dir)
            asst = [m for m in msgs if m.get("role") == "assistant"]
            last_txt = self.text_of(asst[-1]) if asst else ""
            ended_no_call = bool(asst) and not self.tcalls(asst[-1])
            handed_back = (not solved) and (ended_no_call or bool(ASKS.search(last_txt)) or bool(RUN_IT.search(last_txt)))
            # Hand-back before solving -> ONE fixed nudge, using the budget
            # left in the 45-min per-run cap (so total work stays <= cap_s).
            remaining = max(180, self.cap_s - int(time.time() - started))
            if handed_back and rc != "timeout":
                nudged = True
                self.log(f"{rid}: hand-back detected, sending one nudge (budget {remaining}s)")
                _nrc, nwall = self.omp(profile, model, workdir, cid, session_dir,
                                        "Continue until the tests pass.", remaining, continue_sess=True)
                agent_s += nwall
                solved, npass, total, partials = self.grade(workdir, rid)
        finally:
            self.rm_container(cid)
        wall = round(time.time() - started, 1)
        # re-parse after possible nudge
        msgs = self.walk(session_dir)
        asst = [m for m in msgs if m.get("role") == "assistant"]
        calls = [c for m in asst for c in self.tcalls(m)]
        last_txt = self.text_of(asst[-1]) if asst else ""
        def _cmd(c):
            a = c.get("arguments") or c.get("input") or {}
            return str(a.get("command", "")) if isinstance(a, dict) else ""
        def _nm(c):
            return str(c.get("name", "")).lower()
        node_runs = sum(1 for c in calls if _nm(c) == "bash" and re.search(r"\bnode\b", _cmd(c)))
        inspect_calls = sum(1 for c in calls if _nm(c) == "bash" and re.search(r"\b(objdump|readelf|nm|strings|mips-linux-gnu)\b|\bfile ", _cmd(c)))
        write_calls = sum(1 for c in calls if _nm(c) in ("write", "edit", "str_replace", "create"))
        first_text = self.text_of(asst[0]) if asst else ""
        # NB: omp.jsonl (the -p json stdout dump) can reach multiple GB when a
        # model runs an unbounded `node vm.js`; it is never read into memory here.
        # Error signals (throttle/licence/tool-loss) come from omp.err (small;
        # where omp prints provider HTTP errors) + the proxy debug log since this
        # run started -- NOT the multi-hundred-KB omp.jsonl shell trace, whose
        # sequence numbers (",429,") false-matched a bare 429.
        errtext = (rdir / "omp.err").read_text(errors="replace") if (rdir / "omp.err").exists() else ""
        signal_text = errtext + "\n" + self.proxy_since(started - 1)
        ftext = self.frames_text(started - 1)
        ended_no_call = bool(asst) and not self.tcalls(asst[-1])
        asked_perm = bool(ASKS.search(last_txt))
        asked_run = bool(RUN_IT.search(last_txt))
        opus_after = opus_weekly(profile) if is_opus(model) else None
        opus_units = (opus_before - opus_after) if (opus_before is not None and opus_after is not None) else None
        rec = {
            "run": rid, "task": self.task_name, "model": model, "profile": profile, "arm": arm,
            "solved": solved, "partial": f"{npass}/{total}", "hidden_pass": npass, "hidden_total": total,
            "wall_s": wall, "agent_s": round(agent_s, 1),
            "timeout": (not solved) and ((rc == "timeout") or (agent_s >= self.cap_s - 30)),
            "replies": len(asst), "tool_calls": len(calls),
            "calls_per_reply": round(len(calls) / len(asst), 2) if asst else 0,
            "todo_calls": sum(1 for c in calls if "todo" in str(c.get("name", "")).lower()),
            "upstream_turns_approx": len(asst),
            "hand_back": (not solved) and (ended_no_call or asked_perm or asked_run),
            "ended_without_call": ended_no_call, "asked_permission": asked_perm, "asked_user_to_run": asked_run,
            "nudges_needed": 1 if nudged else 0,
            "tool_loss": bool(TOOLLOSS.search(signal_text)),
            "disengaged": len(DISENGAGED.findall(ftext)),
            "apology": len(APOLOGY.findall(ftext)),
            "refusal_replies": sum(1 for m in asst if REFUSAL.search(self.text_of(m))),
            "throttled": bool(re.search(r'm365_throttled|PerUserThrottled|"value"\s*:\s*"Throttled"|ModelQuotaExhausted|HTTP 429|status[^0-9]{0,4}429', signal_text)),
            "licence_block": bool(re.search(r"scenario_not_served|UnavailableForLicense|InvalidCopilotLicense|PremiumModelUnavailable|OutOfCredits", signal_text)),
            "stop_lines": [l[:200] for l in signal_text.splitlines() if STOP_RE.search(l)][:3],
            "opus_weekly_before": opus_before, "opus_weekly_after": opus_after, "opus_units": opus_units,
            "partials": partials, "node_runs": node_runs, "inspect_calls": inspect_calls,
            "write_calls": write_calls, "first_text": first_text[:1200], "last_text": last_txt[-800:],
        }
        with self._lock, open(self.out / "results.jsonl", "a") as f:
            f.write(json.dumps(rec) + "\n")
        self.log(f"{rid}: solved={solved} partial={npass}/{total} {partials} wall={wall}s timeout={rec['timeout']} "
                 f"replies={rec['replies']} calls={rec['tool_calls']} node={node_runs} inspect={inspect_calls} "
                 f"todo={rec['todo_calls']} handback={rec['hand_back']} nudged={nudged} toolloss={rec['tool_loss']} "
                 f"diseng={rec['disengaged']} throttled={rec['throttled']} licence={rec['licence_block']} opus_units={opus_units}")
        return rec


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--models", required=True)
    ap.add_argument("--arms", required=True)
    ap.add_argument("--cap-min", type=float, default=45.0)
    ap.add_argument("--task", default="schemelike", choices=list(TASKS))
    ap.add_argument("--wave-gap", type=int, default=60)
    ap.add_argument("--rotate", action="store_true",
                    help="rotate arm order per model via single-arm groups (2-wide) instead of "
                         "arm-synchronised waves; honours per-model order at the cost of parallel width")
    ap.add_argument("--pairs", default=None,
                    help="comma list of model:arm to run (grouped by arm, first-seen arm order), "
                         "appended to OUT/results.jsonl; overrides --rotate/--arms plan (for re-runs)")
    ap.add_argument("--idx-base", type=int, default=0, help="starting run index (avoid rid collisions on a re-run)")
    args = ap.parse_args()

    out = Path(args.out).resolve()
    (out / "runs").mkdir(parents=True, exist_ok=True)
    models = args.models.split(",")
    arms = args.arms.split(",")
    cap_s = int(args.cap_min * 60)

    def log(msg):
        line = f"[{datetime.now(timezone.utc):%H:%M:%SZ}] {msg}"
        print(line, flush=True)
        with open(out / "driver.log", "a") as f:
            f.write(line + "\n")

    drv = Driver(out, args.task, cap_s, log)
    log(f"start: models={models} arms={arms} cap_min={args.cap_min} task={args.task}")
    # snapshot metering before
    before = {p: read_metering(p) for p in MODEL_PROFILE.values()}
    (out / "metering-before.json").write_text(json.dumps(before, indent=1))

    # Build the group plan. A group is (arm, [models]) run with that one arm loaded
    # in the shared prompt-prefix slot; models within a group run in parallel.
    #  - default: ARM-SYNCHRONISED waves, one group per arm, all models (4-wide).
    #  - --rotate (2 arms): single-arm groups that rotate arm order PER MODEL, at
    #    2-wide parallelism. Half the models do arm0->arm1, the other half
    #    arm1->arm0, so neither arm is systematically first (order control at n=1).
    #    The shared slot can't give 4-wide AND rotation, so rotation costs width.
    def build_groups():
        if args.rotate and len(arms) == 2 and len(models) >= 2:
            half = (len(models) + 1) // 2
            h1, h2 = models[:half], models[half:]
            a0, a1 = arms
            return [(a0, h1), (a1, h2), (a1, h1), (a0, h2)]
        return [(arm, list(models)) for arm in arms]

    if args.pairs:
        pairs = [tuple(x.split(":", 1)) for x in args.pairs.split(",")]
        order, byarm = [], {}
        for m, a in pairs:
            if a not in byarm:
                byarm[a] = []
                order.append(a)
            byarm[a].append(m)
        groups = [(a, byarm[a]) for a in order]
    else:
        groups = build_groups()
    log(f"plan: {len(groups)} group(s): " + "; ".join(f"{a}:{ms}" for a, ms in groups))
    idx = args.idx_base
    dropped = set()
    for gi, (arm, gmodels) in enumerate(groups):
        active = [m for m in gmodels if m not in dropped]
        if not active:
            continue
        ARM_FILE.write_text((HT / "arms" / f"{arm}.txt").read_text())
        log(f"=== GROUP {gi+1}/{len(groups)} arm={arm} : launching {len(active)} in parallel: {active} ===")
        results = {}
        threads = []
        base = idx
        for j, model in enumerate(active):
            rid_idx = base + j
            def worker(model=model, rid_idx=rid_idx):
                results[model] = drv.run_one(model, arm, rid_idx)
            t = threading.Thread(target=worker)
            t.start()
            threads.append(t)
            time.sleep(2)  # stagger container/omp starts slightly
        for t in threads:
            t.join()
        idx = base + len(active)
        for model, rec in results.items():
            if rec.get("throttled") or rec.get("licence_block") or (rec.get("refusal_replies") and not rec.get("solved")):
                log(f"{model}: stop condition (throttle/licence/refusal); dropping for remaining groups")
                dropped.add(model)
        if gi < len(groups) - 1:
            time.sleep(args.wave_gap)

    after = {p: read_metering(p) for p in MODEL_PROFILE.values()}
    (out / "metering-after.json").write_text(json.dumps(after, indent=1))
    log(f"done: runs={idx} dropped={sorted(dropped)}")


if __name__ == "__main__":
    main()
