"""Rule 17 guard test for drive.py: the driver must never signal a prod (:4141) listener.

Run: python3 scripts/exp-agent-instructions/test_prod_guard.py
Never signals the real prod process: the :4141 case uses a recording fake.
"""
import importlib.util, socket, subprocess, sys, tempfile, time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.argv = ["drive.py", tempfile.mkdtemp(prefix="guard-")]
spec = importlib.util.spec_from_file_location("drive", HERE / "drive.py")
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)


class FakeProc:
    def __init__(self, pid):
        self.pid, self.calls = pid, []
    def poll(self): return None
    def terminate(self): self.calls.append("terminate")
    def kill(self): self.calls.append("kill")
    def wait(self, t=None): self.calls.append("wait")


def expect_refusal(proc, **kw):
    try:
        d.stop_own(proc, **kw)
    except d.ProdGuardError as e:
        return str(e)
    raise AssertionError(f"guard did not refuse pid {proc.pid}")


# 1. Real prod listener on :4141 (if up): refused with no signal sent.
prod = d.listener_pids(d.PROD_PORT)
if prod:
    fake = FakeProc(next(iter(prod)))
    d._OWN.append(fake)
    print("prod :4141 ->", expect_refusal(fake))
    assert fake.calls == [], fake.calls
    d._OWN.remove(fake)
else:
    print("prod :4141 not listening; skipping live-pid case")

# 2. Real child listening on a stand-in "prod" port: refused, and it stays alive.
s = socket.socket(); s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]; s.close()
child = subprocess.Popen([sys.executable, "-m", "http.server", str(port), "--bind", "127.0.0.1"],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    for _ in range(50):
        if child.pid in d.listener_pids(port):
            break
        time.sleep(0.1)
    assert child.pid in d.listener_pids(port), "stand-in listener did not come up"
    d._OWN.append(child)
    print(f"stand-in :{port} ->", expect_refusal(child, prod_port=port))
    assert child.poll() is None, "guard signalled the protected process"
    # 3. Same own child, not on the protected port: stopped normally.
    d.stop_own(child)
    assert child.poll() is not None and child not in d._OWN
finally:
    if child.poll() is None:
        child.kill()

# 4. A PID the driver did not spawn: refused.
stranger = FakeProc(1)
print("not ours ->", expect_refusal(stranger))
assert stranger.calls == []
print("OK")
