#!/usr/bin/env python3
"""Web front panel for Rigol DS1000Z / MSO1000Z scopes. Standard library only.

    python3 server.py SCOPE_ADDRESS

One thread owns the link to the scope. Browsers get state and waveforms as
server-sent events and send changes as JSON to /api.
"""
import argparse
import base64
import json
import math
import pathlib
import signal
import struct
import threading
import time
import webbrowser
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from vxi11 import Instrument, LostReply, VxiError

STATIC = pathlib.Path(__file__).resolve().parent / "static"
FILES = {"/": ("index.html", "text/html; charset=utf-8"), "/app.js": ("app.js", "text/javascript; charset=utf-8"),
         "/style.css": ("style.css", "text/css; charset=utf-8")}
FILES |= {"/tek" + k: ("tek/" + name, ctype) for k, (name, ctype) in FILES.items()}
FILES["/tek"] = FILES["/tek/"]

# Every setting the page may change: float, int, or a set of allowed words.
# The order is the order changes are applied in, because some limit others.
SETTINGS = {}
for _c in "1234":
    SETTINGS |= {f"CHAN{_c}:DISP": int, f"CHAN{_c}:PROB": float, f"CHAN{_c}:COUP": {"DC", "AC", "GND"},
                 f"CHAN{_c}:BWL": {"20M", "OFF"}, f"CHAN{_c}:INV": int, f"CHAN{_c}:SCAL": float, f"CHAN{_c}:OFFS": float}
SETTINGS |= {
    "TIM:MAIN:SCAL": float, "TIM:MAIN:OFFS": float,
    "TRIG:MODE": {"EDGE"}, "TRIG:EDG:SOUR": {"CHAN1", "CHAN2", "CHAN3", "CHAN4", "AC"},
    "TRIG:EDG:SLOP": {"POS", "NEG", "RFAL"}, "TRIG:EDG:LEV": float, "TRIG:SWE": {"AUTO", "NORM", "SING"},
    "TRIG:COUP": {"DC", "AC", "LFR", "HFR"}, "TRIG:HOLD": float, "TRIG:NREJ": int,
    "ACQ:TYPE": {"NORM", "AVER", "PEAK", "HRES"}, "ACQ:AVER": int, "ACQ:MDEP": str}
ORDER = {k: i for i, k in enumerate(SETTINGS)}
MEASURES = {"VPP", "VMAX", "VMIN", "VAVG", "VRMS", "VAMP", "VTOP", "VBAS", "OVER", "FREQ", "PER", "PDUT", "PWID",
            "NWID", "RTIM", "FTIM"}
ACTIONS = {"run": ":RUN", "stop": ":STOP", "single": ":SING", "force": ":TFOR", "auto": ":AUT"}


def check(key, value):
    """Return value if it is safe to send for this setting, else raise ValueError."""
    kind = SETTINGS.get(key)
    number = isinstance(value, (int, float)) and not isinstance(value, bool)
    if kind in (int, float) and number and math.isfinite(value) and (kind is float or value == int(value)):
        return kind(value)
    if isinstance(kind, set) and isinstance(value, str) and value in kind:
        return value
    if kind is str and isinstance(value, str) and (value == "AUTO" or value.isascii() and value.isdigit()):
        return value
    raise ValueError(f"Not a valid setting: {key} = {value}")


def related(key):
    """Settings the scope may adjust by itself when this one changes."""
    if key.startswith("CHAN"):
        return [k for k in SETTINGS if k[:5] == key[:5]] + ["TRIG:EDG:LEV", "ACQ:MDEP"] if key.endswith("DISP") else [
            f"{key[:5]}:SCAL", f"{key[:5]}:OFFS", "TRIG:EDG:LEV", "ACQ:MDEP"]
    return {"TIM:MAIN:SCAL": ["TIM:MAIN:OFFS"], "TRIG:EDG:SOUR": ["TRIG:EDG:LEV"]}.get(key, [])


def bmp_to_png(b):
    """Convert the scope's uncompressed 24-bit BMP screenshot."""
    start, = struct.unpack_from("<I", b, 10)
    w, h = struct.unpack_from("<ii", b, 18)
    bits, = struct.unpack_from("<H", b, 28)
    stride = (w * 3 + 3) // 4 * 4
    if b[:2] != b"BM" or bits != 24 or h <= 0 or len(b) < start + stride * h:
        raise ValueError("The scope sent a screenshot in an unexpected format.")
    raw = bytearray()
    for y in range(h - 1, -1, -1):
        row = bytearray(b[start + y * stride:start + y * stride + w * 3])
        row[0::3], row[2::3] = row[2::3], row[0::3]
        raw += b"\0" + row

    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(bytes(raw), 6)) + chunk(b"IEND", b""))


def block(b):
    """Unwrap an IEEE 488.2 block: #9000001200<data>."""
    if b[:1] != b"#":
        raise VxiError(b[:40].decode("ascii", "replace"))
    n = int(b[1:2])
    size = int(b[2:2 + n])
    data = b[2 + n:2 + n + size]
    if len(data) != size:
        raise VxiError("short data block")
    return data


class Scope(threading.Thread):
    def __init__(self, host):
        super().__init__(daemon=True)
        self.host = host
        self.cond = threading.Condition()
        self.jobs = []                 # ("set", {key: value}, seq) | ("act", name) | ("screen", box, event)
        self.wanted = []               # measurements, as "VPP,1"
        self.clients = 0
        self.events = {}               # event name -> (version, JSON text)
        self.version = 0
        self.s, self.waves, self.meas = {}, {}, {}
        self.online, self.error, self.idn, self.srat = False, "Connecting to the scope.", "", None
        self.ack, self.errors, self.st, self.source = 0, [], "", None
        self.inst = None
        self.quit = False

    # -- called from HTTP threads --
    def submit(self, job):
        with self.cond:
            if job[0] == "set" and self.jobs and self.jobs[-1][0] == "set":
                old = self.jobs.pop()  # a drag sends many values: keep only the newest of each
                job = ("set", old[1] | job[1], max(old[2], job[2]))
            self.jobs.append(job)
            self.cond.notify_all()

    def stop(self):
        """Finish the current query and close the link, so the scope is not left mid-reply."""
        with self.cond:
            self.quit = True
            self.cond.notify_all()
        self.join(5)

    # -- called from the scope thread --
    def publish(self, name, data):
        with self.cond:
            self.version += 1
            self.events[name] = (self.version, json.dumps(data, separators=(",", ":")))
            self.cond.notify_all()

    def publish_state(self):
        self.publish("state", {"online": self.online, "error": self.error, "ready": len(self.s) == len(SETTINGS),
                               "s": self.s, "srat": self.srat, "idn": self.idn, "ack": self.ack, "errors": self.errors})
        self.errors = []

    def ask(self, cmd):
        return self.inst.ask(cmd).decode("ascii", "replace").strip()

    def identify(self):
        for _ in range(4):                               # skip replies meant for an earlier client
            parts = self.ask("*IDN?").split(",")
            if len(parts) >= 4:
                return ",".join(parts[:2])
        raise ConnectionError("its replies are out of step")

    def read_setting(self, key):
        raw = self.ask(f":{key}?")
        kind = SETTINGS[key]
        value = kind(float(raw)) if kind in (int, float) else raw
        if kind is str and raw != "AUTO":
            value = str(int(float(raw)))
        changed = self.s.get(key) != value
        self.s[key] = value
        return changed

    def read_all(self):
        for key in SETTINGS:
            self.read_setting(key)
        self.srat = float(self.ask(":ACQ:SRAT?"))

    def run(self):
        while not self.quit:
            try:
                # The scope hands a reply to whichever client reads first, so an answer left over
                # from another program has to be cleared out before replies can be trusted.
                self.inst = Instrument(self.host, timeout=3)
                self.inst.clear()
                self.idn = self.identify()
                self.source = None
                self.read_all()
                self.online, self.error = True, ""
                self.publish_state()
                self.loop()
                self.inst.close()
            except (OSError, VxiError, ValueError, struct.error) as e:
                self.online = False
                self.error = f"No answer from the scope at {self.host} ({e}). Check that it is on and on the network; retrying."
                print(time.strftime("%H:%M:%S"), self.error, flush=True)
                self.fail_jobs()
                self.publish_state()
                if self.inst:
                    self.inst.close()
                    self.inst = None
                time.sleep(1.5)

    def fail_jobs(self):
        with self.cond:
            jobs, self.jobs = self.jobs, []
        for j in jobs:
            if j[0] == "screen":
                j[2].set()

    def loop(self):
        keys, ki, mi, last_poll, last_st, misses = list(SETTINGS), 0, 0, 0, 0, 0
        while not self.quit:
            start = time.monotonic()
            with self.cond:
                if not self.clients and not self.jobs:   # nobody is watching: leave the scope alone
                    self.cond.wait()
                    continue
                job = self.jobs.pop(0) if self.jobs else None
            try:
                if job:
                    self.do(job)
                    continue
                if start - last_st > 0.2:
                    last_st = start
                    self.st = self.ask(":TRIG:STAT?")
                chans = [c for c in "1234" if self.s[f"CHAN{c}:DISP"]]
                self.waves = {c: w for c, w in self.waves.items() if c in chans}
                for c in chans:
                    self.read_wave(c)
                    if self.jobs:
                        break
                if not chans:
                    self.publish("frame", {"st": self.st, "w": {}})
                    time.sleep(0.05)
                # Between frames, follow changes made on the front panel.
                if start - last_poll > 0.12 and not self.jobs:
                    last_poll = start
                    while keys[ki][:4] == "CHAN" and keys[ki][4] not in chans and not keys[ki].endswith("DISP"):
                        ki = (ki + 1) % len(keys)        # a hidden channel's other settings can wait
                    if self.read_setting(keys[ki]):
                        for key in related(keys[ki]):
                            self.read_setting(key)
                        self.srat = float(self.ask(":ACQ:SRAT?"))
                        self.publish_state()
                    ki = (ki + 1) % len(keys)
                    wanted = [m for m in self.wanted if m[-1] in chans]
                    if wanted:
                        mi = (mi + 1) % len(wanted)
                        t, c = wanted[mi].split(",")
                        v = float(self.ask(f":MEAS:ITEM? {t},CHAN{c}"))
                        self.meas = {m: x for m, x in self.meas.items() if m in wanted}
                        self.meas[wanted[mi]] = v if abs(v) < 1e30 else None
                        self.publish("meas", self.meas)
                misses = 0
            except (VxiError, ValueError) as e:
                misses += 1                              # one bad reply is not a lost scope
                if isinstance(e, LostReply):
                    self.inst.clear()
                    self.identify()
                self.source = None
                if misses > 5:
                    raise
            # No pause here: the scope stalls for 0.2 s or more on the first query after an idle gap.

    def read_wave(self, c):
        if self.source != c:
            self.inst.write(f":WAV:SOUR CHAN{c}")
            self.source = c
        s = self.s
        # The page needs the scale each trace was captured with, to redraw it at a newer one.
        self.waves[c] = {"d": base64.b64encode(block(self.inst.ask(":WAV:DATA?"))).decode(),
                         "v": s[f"CHAN{c}:SCAL"], "o": s[f"CHAN{c}:OFFS"], "t": s["TIM:MAIN:SCAL"], "p": s["TIM:MAIN:OFFS"]}
        self.publish("frame", {"st": self.st, "w": self.waves})

    def do(self, job):
        if job[0] == "set":
            _, changes, seq = job
            reread = {}
            try:
                for key in sorted(changes, key=ORDER.get):
                    v = changes[key]
                    self.inst.write(f":{key} {v:.9g}" if isinstance(v, float) else f":{key} {v}")
                    reread |= dict.fromkeys([key, *related(key)])
                for key in reread:                       # show what the scope really did
                    self.read_setting(key)
                self.srat = float(self.ask(":ACQ:SRAT?"))
            finally:
                self.ack = max(self.ack, seq)
                self.publish_state()
        elif job[0] == "act":
            if job[1] == "auto":                         # takes about 10 s; no query is answered until it ends
                self.publish("frame", {"st": "AUTOSET", "w": self.waves})
            self.inst.write(ACTIONS[job[1]])
            if job[1] == "auto":
                time.sleep(1)
                self.inst.ask(":TRIG:STAT?", 30)
                self.read_all()
            else:
                self.read_setting("TRIG:SWE")
            self.st = self.ask(":TRIG:STAT?")
            self.publish_state()
            self.publish("frame", {"st": self.st, "w": self.waves})
        elif job[0] == "screen":
            try:
                job[1].append(bmp_to_png(block(self.inst.ask(":DISP:DATA?", 20))))
            finally:
                job[2].set()


class Handler(BaseHTTPRequestHandler):
    scope = None
    hosts = None                       # allowed Host headers, or None for any
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def reply(self, code, body, ctype="application/json"):
        if not isinstance(body, bytes):
            body = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def allowed(self):
        """Stop other web sites from driving the scope through this server."""
        host, origin = self.headers.get("Host", ""), self.headers.get("Origin")
        if (self.hosts and host not in self.hosts) or (origin and origin != f"http://{host}"):
            self.close_connection = True
            self.reply(403, {"error": "Request refused."})
            return False
        return True

    def do_GET(self):
        if not self.allowed():
            return
        if self.path in FILES:
            name, ctype = FILES[self.path]
            self.reply(200, (STATIC / name).read_bytes(), ctype)
        elif self.path == "/events":
            self.stream()
        elif self.path == "/screen":
            box, done = [], threading.Event()
            if self.scope.online:
                self.scope.submit(("screen", box, done))
                done.wait(30)
            if box:
                self.reply(200, box[0], "image/png")
            else:
                self.reply(503, {"error": "The scope did not send its screen. Try again."})
        else:
            self.reply(404, {"error": "Not found."})

    def do_POST(self):
        if not self.allowed():
            return
        try:
            n = int(self.headers.get("Content-Length", 0))
            if self.path != "/api" or self.headers.get_content_type() != "application/json" or not 0 < n < 20000:
                raise ValueError("Request not understood.")
            d = json.loads(self.rfile.read(n))
            if "set" in d:
                self.scope.submit(("set", {k: check(k, v) for k, v in d["set"].items()}, int(d["seq"])))
            elif "act" in d:
                if d["act"] not in ACTIONS:
                    raise ValueError("Unknown action.")
                self.scope.submit(("act", d["act"]))
            elif "meas" in d:
                items = [str(m) for m in d["meas"]][:40]
                if any(m[:-2] not in MEASURES or m[-2:] not in (",1", ",2", ",3", ",4") for m in items):
                    raise ValueError("Unknown measurement.")
                self.scope.wanted = items
            self.reply(200, {})
        except (ValueError, KeyError, TypeError, AttributeError) as e:
            self.close_connection = True
            self.reply(400, {"error": str(e)})

    def stream(self):
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        sc, seen = self.scope, {}
        with sc.cond:
            sc.clients += 1
            sc.cond.notify_all()
        try:
            while True:
                with sc.cond:
                    sc.cond.wait_for(lambda: any(seen.get(n) != v for n, (v, _) in sc.events.items()), 10)
                    # A slow browser skips to the newest frame instead of falling behind.
                    new = [(n, v, t) for n, (v, t) in sc.events.items() if seen.get(n) != v]
                out = "".join(f"event: {n}\ndata: {t}\n\n" for n, _, t in sorted(new, key=lambda x: x[0] != "state"))
                seen |= {n: v for n, v, _ in new}
                self.wfile.write((out or ": idle\n\n").encode())
                self.wfile.flush()
        except OSError:
            pass
        finally:
            with sc.cond:
                sc.clients -= 1


class Server(ThreadingHTTPServer):
    daemon_threads = True


def main():
    p = argparse.ArgumentParser(description="Web front panel for Rigol DS1000Z scopes")
    p.add_argument("scope", help="scope address, shown on the scope under Utility > IO Setting > LAN Conf.")
    p.add_argument("--port", type=int, default=8054)
    p.add_argument("--listen", default="127.0.0.1", metavar="ADDRESS",
                   help="use 0.0.0.0 to allow other computers; there is no password (default: this computer only)")
    p.add_argument("--no-browser", action="store_true", help="do not open the page")
    a = p.parse_args()
    Handler.scope = Scope(a.scope)
    if a.listen in ("127.0.0.1", "localhost"):
        Handler.hosts = {f"127.0.0.1:{a.port}", f"localhost:{a.port}"}
    try:
        httpd = Server((a.listen, a.port), Handler)
    except OSError as e:
        p.exit(1, f"Cannot use port {a.port}: {e.strerror}. Is the panel already running?\n")
    Handler.scope.start()
    url = f"http://localhost:{a.port}/"
    print(f"Scope panel: {url}  (Ctrl+C to stop)", flush=True)
    if not a.no_browser:
        webbrowser.open(url)
    for sig in (signal.SIGTERM, signal.SIGHUP):          # closing the terminal also ends cleanly
        signal.signal(sig, signal.default_int_handler)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    Handler.scope.stop()


if __name__ == "__main__":
    main()
