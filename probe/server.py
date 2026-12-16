"""Synthetic board memory probe. Serves a static site plus an in-memory fake storage API. No real accounts or data."""
import base64, hashlib, io, json, os, re, sys, threading, time, zipfile
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import quote
from PIL import Image

ROOT, PORT, LOG = sys.argv[1], int(sys.argv[2]), sys.argv[3]
BASE = "/MeldexVault"; HOME = BASE + "/MeldexHome"; PICS = HOME + "/Pictures"
ACCOUNT = {"account_id": "dbid:synthetic", "email": "probe@example.test", "name": {"display_name": "Probe"}, "country": "JP", "locale": "ja",
           "root_info": {".tag": "user", "home_namespace_id": "1", "root_namespace_id": "1"}, "account_type": {".tag": "pro"}}
files, dirs, revs, lock, counter = {}, {BASE, HOME, PICS}, {}, threading.RLock(), [1]
CARDS = 33
WORLD = int(os.environ.get("PROBE_SPREAD", "1"))

def put(path, body):
    with lock:
        parts = path.strip("/").split("/")[:-1]
        for i in range(1, len(parts) + 1): dirs.add("/" + "/".join(parts[:i]))
        counter[0] += 1; files[path] = body; revs[path] = "0%015x" % counter[0]

def picture(i):
    w, h = [(1200, 1800), (1600, 1200), (1400, 2000)][i % 3]
    im = Image.effect_noise((w // 8, h // 8), 60).resize((w, h)).convert("RGB")
    im = Image.blend(im, Image.new("RGB", (w, h), ((i * 37) % 256, (i * 91) % 256, (i * 53) % 256)), .5)
    b = io.BytesIO(); im.save(b, "JPEG", quality=85); return b.getvalue()

def board():
    out = ["---", "type: board", "positions:"]
    pos = []
    for i in range(CARDS):
        if i < 27: pos.append((200 + (i % 9) * 260, 400 + (i // 9) * 480, 250))
        else: pos.append((-1800 + (i % 3) * 620, 400 + ((i - 27) // 3) * 850, 560))
    out += [f"  n{i}: {{x: {x}, y: {y}}}" for i, (x, y, w) in enumerate(pos)] + ["ids:"]
    out += [f'  n{i}: "tprobe{i:02d}_{i:06x}"' for i in range(CARDS)] + ["sizes:"]
    out += [f"  n{i}: {{w: {w}, h: 0}}" for i, (x, y, w) in enumerate(pos)] + ["links:"]
    src = [f"D:/Dropbox/Example User{PICS}/pic{i:02d}.jpg" for i in range(CARDS)]
    out += [f"  n{i}: {s}" for i, s in enumerate(src)] + ["linkTypes:"] + [f"  n{i}: image" for i in range(CARDS)]
    out += ["schema_version: 1", "---"]
    for s in src: out += ["# [img]http://localhost:8001/api/file-raw?path=" + quote(s, safe=""), "", ""]
    b = io.BytesIO()
    with zipfile.ZipFile(b, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("manifest.json", json.dumps({"format": "meldex-document", "version": 1, "kind": "board", "body": "board.md"}))
        z.writestr("board.md", "\n".join(out) + "\n")
    return b.getvalue()

for i in range(CARDS): put(f"{PICS}/pic{i:02d}.jpg", picture(i))
put(HOME + "/probe.mbrd", board())

def resolve(p):
    if p.startswith("rev:"): return next((k for k, r in revs.items() if r == p[4:]), p)
    if p.startswith("id:"): return next((k for k in list(files) + list(dirs) if ident(k) == p), p)
    if p in files or p in dirs: return p
    low = p.lower(); return next((k for k in list(files) + list(dirs) if k.lower() == low), p)
def ident(p): return "id:" + hashlib.sha256(p.lower().encode()).hexdigest()[:24]
def meta(p):
    m = {".tag": "folder" if p in dirs else "file", "name": p.rsplit("/", 1)[-1], "path_display": p, "path_lower": p.lower(), "id": ident(p)}
    if p in files:
        b = files[p]; h = hashlib.sha256(b"".join(hashlib.sha256(b[i:i + 4194304]).digest() for i in range(0, len(b), 4194304))).hexdigest()
        m.update(rev=revs[p], size=len(b), content_hash=h, is_downloadable=True, server_modified="2026-01-01T00:00:00Z", client_modified="2026-01-01T00:00:00Z")
    return m
def kids(p, rec):
    b = p.rstrip("/") + "/"
    return [k for k in sorted(list(dirs) + list(files)) if k.startswith(b) and k != p and (rec or "/" not in k[len(b):])]
memo = {}
def thumb(p, size, fmt):
    k = (p, size, fmt)
    if k not in memo:
        im = Image.open(io.BytesIO(files[p])).convert("RGB"); im.thumbnail(tuple(map(int, re.findall(r"\d+", size or "w64h64"))))
        b = io.BytesIO(); im.save(b, "PNG" if fmt == "png" else "JPEG"); memo[k] = b.getvalue()
    return memo[k]

class H(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def __init__(self, *a, **k): super().__init__(*a, directory=ROOT, **k)
    def log_message(self, *a): pass
    def out(self, body, status=200, ctype="application/json", extra=None):
        if not isinstance(body, bytes): body = json.dumps(body).encode()
        self.send_response(status); self.send_header("Content-Type", ctype); self.send_header("Content-Length", str(len(body)))
        for k, v in (extra or {}).items(): self.send_header(k, v)
        self.end_headers(); self.wfile.write(body)
    def miss(self): self.out({"error_summary": "path/not_found/", "error": {".tag": "path", "path": {".tag": "not_found"}}}, 409)
    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/__probe.js": return self.out(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "probe.js"), "rb").read(), ctype="text/javascript")
        if path == "/__seed": return self.out(b"<!doctype html><meta charset=utf-8><script src=/__probe.js></script>", ctype="text/html")
        if path == "/Meldex.html":
            h = open(os.path.join(ROOT, "Meldex.html"), encoding="utf-8").read()
            h = re.sub(r"(<head[^>]*>)", r"\1<script src=/__probe.js></script>", h, count=1)
            h = re.sub(r'<meta[^>]*Content-Security-Policy[^>]*>', "", h, flags=re.I)
            return self.out(h.encode(), ctype="text/html; charset=utf-8")
        return super().do_GET()
    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if self.path == "/__log":
            with lock, open(LOG, "a", encoding="utf-8") as f: f.write(json.dumps({"t": time.time(), **json.loads(raw)}) + "\n")
            return self.out({})
        if self.path == "/__sync":  # hold the page until the sampler has finished this point
            e = json.loads(raw); d = os.path.dirname(LOG); key = f"{e['variant']}__{e['point']}"
            with open(os.path.join(d, key + ".req"), "w") as f: f.write(key)
            end = time.time() + 120
            while time.time() < end and not os.path.exists(os.path.join(d, key + ".ack")): time.sleep(.05)
            return self.out({})
        if not self.path.startswith("/__dbx/"): return self.out({}, 404)
        end = self.path[7:].split("?")[0]; hdr = self.headers.get("Dropbox-API-Arg")
        try: arg = json.loads(hdr or raw or b"{}") or {}
        except ValueError: arg = {}
        with lock: self.api(end, arg, raw)
    def api(self, end, arg, raw):
        res = arg.get("resource"); p = resolve((res or {}).get("path", "") if isinstance(res, dict) else arg.get("path") or "")
        if end == "users/get_current_account": return self.out(ACCOUNT)
        if end == "users/get_space_usage": return self.out({"used": 1, "allocation": {".tag": "individual", "allocated": 10 ** 12}})
        if end == "files/list_folder/longpoll": return self.out({"changes": False, "backoff": 60})
        if end in ("files/list_folder", "files/list_folder/get_latest_cursor"):
            if p and p not in dirs: return self.miss()
            cur = "c:" + p
            return self.out({"cursor": cur} if end.endswith("cursor") else {"entries": [meta(k) for k in kids(p, arg.get("recursive"))], "cursor": cur, "has_more": False})
        if end == "files/list_folder/continue": return self.out({"entries": [], "cursor": arg.get("cursor"), "has_more": False})
        if end == "files/get_metadata": return self.out(meta(p)) if p in files or p in dirs else self.miss()
        if end == "files/download":
            return self.out(files[p], ctype="application/octet-stream", extra={"Dropbox-API-Result": json.dumps(meta(p))}) if p in files else self.miss()
        if end == "files/get_thumbnail_v2":
            if p not in files: return self.miss()
            f = arg.get("format", "jpeg"); f = f.get(".tag") if isinstance(f, dict) else f; s = arg.get("size"); s = s.get(".tag") if isinstance(s, dict) else s
            return self.out(thumb(p, s, f), ctype="image/" + f, extra={"Dropbox-API-Result": json.dumps({"file_metadata": meta(p)})})
        if end == "files/get_thumbnail_batch":
            r = []
            for e in arg.get("entries") or []:
                q = resolve(e.get("path", ""))
                r.append({".tag": "success", "metadata": meta(q), "thumbnail": base64.b64encode(thumb(q, e.get("size"), e.get("format", "jpeg"))).decode()} if q in files else {".tag": "failure", "failure": {".tag": "path"}})
            return self.out({"entries": r})
        if end == "files/upload":
            q = arg.get("path", ""); q = resolve(q) if q.startswith(("id:", "rev:")) else q; mode = arg.get("mode"); tag = mode.get(".tag") if isinstance(mode, dict) else mode
            q0 = resolve(q)
            if q0 in files and (tag in (None, "add") or (tag == "update" and mode.get("update") != revs[q0])):
                return self.out({"error_summary": "path/conflict/file/", "error": {".tag": "path", "reason": {".tag": "conflict", "conflict": {".tag": "file"}}}}, 409)
            put(q0, raw); return self.out(meta(q0))
        if end == "files/create_folder_v2":
            q = arg.get("path", "")
            if resolve(q) in dirs: return self.out({"error_summary": "path/conflict/folder/", "error": {".tag": "path", "path": {".tag": "conflict", "conflict": {".tag": "folder"}}}}, 409)
            parts = q.strip("/").split("/"); [dirs.add("/" + "/".join(parts[:i])) for i in range(1, len(parts) + 1)]
            return self.out({"metadata": meta(q)})
        if end == "files/delete_v2":
            if p not in files and p not in dirs: return self.miss()
            m = meta(p); [(files.pop(k, None), dirs.discard(k)) for k in [p, *kids(p, True)]]
            return self.out({"metadata": m})
        if end.startswith("sharing/list"): return self.out({"entries": [], "users": [], "groups": [], "invitees": [], "cursor": None})
        self.out({"error_summary": "unsupported/" + end}, 409)

print("ready", flush=True)
ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
