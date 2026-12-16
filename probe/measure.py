"""Drive the simulator. At each point the page pauses and the GPU process' surfaces are listed."""
import collections, glob, json, os, re, subprocess, sys, time
udid, out = sys.argv[1], sys.argv[2]; variants = sys.argv[3].split(",")
def run(*a, t=100):
    try: return subprocess.run(a, capture_output=True, text=True, timeout=t).stdout
    except subprocess.TimeoutExpired: return "TIMEOUT"
def gpu():
    return [int(l.split()[0]) for l in run("ps", "-axo", "pid=,command=").splitlines() if "com.apple.WebKit.GPU" in l and "simruntime" in l.lower()]
U = {"K": 1 / 1024, "M": 1, "G": 1024}
def surfaces(pid):
    t = run("vmmap", "-w", str(pid)); r = []
    if not t or t == "TIMEOUT": t = run("vmmap", "-w", str(pid))
    for l in t.splitlines():
        m = re.match(r"IOSurface\s+\S+-\S+\s+\[\s*([\d.]+)([KMG])", l)
        if m: r.append((float(m[1]) * U[m[2]], l))
    return r, t
def sim(*a): return run("xcrun", "simctl", *a)
sim("openurl", udid, "http://localhost:18765/version.json"); time.sleep(10)
for p in gpu(): b = time.time(); r, t = surfaces(p); print("warmup", p, len(r), f"{time.time()-b:.1f}s", flush=True)
for v in variants:
    sim("terminate", udid, "com.apple.mobilesafari"); time.sleep(4)
    print("\n=====", v, flush=True); sim("openurl", udid, f"http://localhost:18765/__seed?variant={v}")
    end = time.time() + 1500; last = []
    while time.time() < end:
        for q in sorted(glob.glob(f"{out}/{v}__*.req")):
            key = os.path.basename(q)[:-4]; b = time.time(); pids = gpu()
            for pid in pids:
                r, t = surfaces(pid)
                sizes = collections.Counter(f"{m:.1f}M" if m >= 1 else "<1M" for m, _ in r)
                top = " ".join(f"{k}x{n}" for k, n in sorted(sizes.items(), key=lambda x: -float(x[0][:-1]) if x[0][0] != "<" else 0)[:9])
                print(f"{key:26} gpu={pid}{' NEW' if last and pid not in last else ''} surfaces={len(r)} total={sum(m for m,_ in r):.0f}MB | {top} ({time.time()-b:.1f}s)", flush=True)
                open(f"{out}/{key}.txt", "w").write("\n".join(l for _, l in r))
            last = pids
            if re.search(r"opened|zoom|none-end|canvas-clip", key): sim("io", udid, "screenshot", f"{out}/{key}.png")
            os.rename(q, q + ".done"); open(q[:-4] + ".ack", "w").close()
        if os.path.exists(f"{out}/events.jsonl") and any('"done"' in l and f'"variant": "{v}"' in l for l in open(f"{out}/events.jsonl")): break
        time.sleep(.05)
    else: print("TIMEOUT"); sim("io", udid, "screenshot", f"{out}/{v}-timeout.png")
for l in open(f"{out}/events.jsonl"): print(l.rstrip()[:380])
