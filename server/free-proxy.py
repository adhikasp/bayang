#!/usr/bin/env python3
"""bayang free-trial proxy: lets a visitor with no key try bayang.

Accepts OpenRouter-style chat completions, accepts ONLY free models (`:free`
suffix or `openrouter/free`), swaps in the server's key (a $0-limit OpenRouter key,
so paid models fail upstream anyway) and streams the answer back. Stdlib only.

Env: OPENROUTER_FREE_KEY (required), BIND (127.0.0.1:8792), PER_IP (100 requests per
WINDOW seconds, default 60), DAILY_CAP (total requests/day, default 1500).
"""
import http.client, json, os, threading, time
from collections import defaultdict, deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

KEY = os.environ["OPENROUTER_FREE_KEY"]
HOST, PORT = os.environ.get("BIND", "127.0.0.1:8792").rsplit(":", 1)
PER_IP = int(os.environ.get("PER_IP", "100"))
WINDOW = int(os.environ.get("WINDOW", "60"))
DAILY_CAP = int(os.environ.get("DAILY_CAP", "1500"))
# zero-priced models that lack the :free suffix (the $0 key is the real guard; this keeps the relay tight too)
EXTRA = set((os.environ.get("EXTRA_MODELS") or "openrouter/free,stealth/tinsel-alpha").split(","))
MAX_BODY = 1_000_000
MAX_TOKENS = 4096
PATH = "/free/v1/chat/completions"
slots = threading.BoundedSemaphore(8)
lock = threading.Lock()
hits = defaultdict(deque)
day = {"d": time.strftime("%Y-%m-%d"), "n": 0}


def allowed(model):
    return isinstance(model, str) and (model.endswith(":free") or model in EXTRA)


def admit(ip):
    now = time.time()
    with lock:
        today = time.strftime("%Y-%m-%d")
        if day["d"] != today:
            day.update(d=today, n=0)
        if day["n"] >= DAILY_CAP:
            return "Free trial is at its daily limit. Add your own OpenRouter key in Settings, or come back tomorrow."
        q = hits[ip]
        while q and q[0] < now - WINDOW:
            q.popleft()
        if len(q) >= PER_IP:
            return "Too many free-trial requests from your network. Wait a few minutes or add your own OpenRouter key."
        q.append(now)
        day["n"] += 1
        if len(hits) > 5000:
            for k in [k for k, v in hits.items() if not v or v[-1] < now - WINDOW]:
                hits.pop(k, None)
    return None


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"  # body streams until close

    def log_message(self, fmt, *a):
        pass

    def cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "content-type, authorization")
        self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")

    def fail(self, code, msg):
        b = json.dumps({"error": {"message": msg, "code": code}}).encode()
        self.send_response(code)
        self.cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_OPTIONS(self):
        self.send_response(204)
        self.cors()
        self.send_header("Access-Control-Max-Age", "86400")
        self.end_headers()

    def do_POST(self):
        if self.path.split("?")[0] != PATH:
            return self.fail(404, "not found")
        try:
            n = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            n = -1
        if n <= 0 or n > MAX_BODY:
            return self.fail(413, "request body missing or too large")
        try:
            body = json.loads(self.rfile.read(n))
        except ValueError:
            return self.fail(400, "bad json")
        if not isinstance(body, dict) or not allowed(body.get("model")):
            return self.fail(403, "The free trial only runs free models (ids ending in :free). Add your own OpenRouter key for others.")
        mt = body.get("max_tokens")
        if not isinstance(mt, int) or mt > MAX_TOKENS:
            body["max_tokens"] = MAX_TOKENS
        body.pop("models", None)  # no fallback lists that could route to a paid model
        body.pop("route", None)
        ip = (self.headers.get("X-Forwarded-For") or self.client_address[0]).split(",")[0].strip()
        why = admit(ip)
        if why:
            return self.fail(429, why)
        if not slots.acquire(blocking=False):
            return self.fail(503, "Free trial is busy, try again in a moment.")
        try:
            c = http.client.HTTPSConnection("openrouter.ai", timeout=120)
            c.request(
                "POST",
                "/api/v1/chat/completions",
                json.dumps(body),
                {"Authorization": "Bearer " + KEY, "Content-Type": "application/json", "HTTP-Referer": "https://bayang.adhikasp.id", "X-Title": "bayang free trial"},
            )
            r = c.getresponse()
            self.send_response(r.status)
            self.cors()
            self.send_header("Content-Type", r.getheader("Content-Type", "application/json"))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()
            while True:
                chunk = r.read1(8192) if hasattr(r, "read1") else r.read(8192)
                if not chunk:
                    break
                self.wfile.write(chunk)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:  # upstream unreachable
            try:
                self.fail(502, f"upstream error: {type(e).__name__}")
            except Exception:
                pass
        finally:
            slots.release()


if __name__ == "__main__":
    ThreadingHTTPServer((HOST, int(PORT)), H).serve_forever()
