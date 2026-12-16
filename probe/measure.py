"""Drive the simulator and sample the memory of its WebKit processes."""
import ctypes, json, os, subprocess, sys, time
udid, out = sys.argv[1], sys.argv[2]; variants = sys.argv[3].split(",")
lib = ctypes.CDLL("/usr/lib/libproc.dylib")
def footprint(pid):
    buf = (ctypes.c_uint64 * 64)()
    if lib.proc_pid_rusage(pid, 4, ctypes.byref(buf)): return None
    return buf[2 + 7]  # 16-byte uuid, then user, system, pkg, interrupt, pageins, wired, resident, phys_footprint
def procs():
    r = {}
    for line in subprocess.run(["ps", "-axo", "pid=,command="], capture_output=True, text=True).stdout.splitlines():
        pid, cmd = line.strip().split(None, 1)
        if "com.apple.WebKit" in cmd and ("CoreSimulator" in cmd or "simruntime" in cmd.lower()):
            r[int(pid)] = "GPU" if "WebKit.GPU" in cmd else "WebContent" if "WebKit.WebContent" in cmd else "Network"
    return r
def sim(*a): return subprocess.run(["xcrun", "simctl", *a], capture_output=True, text=True)
for v in variants:
    log = f"{out}/events.jsonl"; seen = os.path.getsize(log) if os.path.exists(log) else 0
    sim("terminate", udid, "com.apple.mobilesafari"); time.sleep(4)
    print("\n=====", v, sim("openurl", udid, f"http://localhost:18765/__seed?variant={v}").stderr.strip(), flush=True)
    began = time.time(); stage = "launch"; peaks, gpu_pids, known, kinds_at = {}, [], procs(), time.time(); snap = {"opened", "end-rotate", "done"}
    samples = open(f"{out}/samples-{v}.csv", "w")
    while time.time() - began < 420:
        if time.time() - kinds_at > .5: known, kinds_at = procs(), time.time()
        row = {}
        for pid, kind in known.items():
            m = footprint(pid)
            if m is None: continue
            row[kind] = max(row.get(kind, 0), m / 1e6)
            if kind == "GPU" and pid not in gpu_pids: gpu_pids.append(pid); print(f"  GPU process {pid} at {time.time()-began:.1f}s stage {stage}", flush=True)
        for k, m in row.items():
            p = peaks.setdefault(stage, {}); p[k] = max(p.get(k, 0), m)
        samples.write(f"{time.time()-began:.2f},{stage},{row.get('GPU',0):.0f},{row.get('WebContent',0):.0f}\n")
        done = False
        if os.path.exists(log) and os.path.getsize(log) > seen:
            with open(log) as f: f.seek(seen); text = f.read()
            end = text.rfind("\n") + 1; seen += len(text[:end].encode())
            for line in text[:end].splitlines():
                e = json.loads(line); print(" ", {k: w for k, w in row.items()} and " ".join(f"{k}={w:.0f}MB" for k, w in row.items()), line[:360], flush=True)
                if e["stage"] == "pageerror": continue
                stage = e["stage"] + ("#%d" % sum(s.startswith(e["stage"]) for s in peaks) if e["stage"].startswith(("begin", "end")) else "")
                if e["stage"] in snap:
                    for pid, kind in known.items():
                        if kind == "GPU": open(f"{out}/vmmap-{v}-{stage.replace('#','_')}.txt", "w").write(subprocess.run(["vmmap", "-summary", str(pid)], capture_output=True, text=True).stdout)
                    sim("io", udid, "screenshot", f"{out}/{v}-{stage.replace('#','_')}.png")
                done = e["stage"] == "done"
        if done: break
        time.sleep(.05)
    else:
        print("  TIMEOUT"); sim("io", udid, "screenshot", f"{out}/{v}-timeout.png")
    print("  PEAKS", v, "gpu processes", len(gpu_pids)); [print(f"    {s:18}", " ".join(f"{k}={m:.0f}" for k, m in sorted(p.items()))) for s, p in peaks.items()]
