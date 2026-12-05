# Dev server for tests: static dist/ with the COOP/COEP headers the public vhost sends, plus Range support via http.server's default (none), port from argv.
import http.server, socketserver, sys, os
os.chdir(os.path.join(os.path.dirname(__file__), "..", "dist"))
class H(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()
    def log_message(self, *a): pass
socketserver.ThreadingTCPServer.allow_reuse_address = True
socketserver.ThreadingTCPServer(("127.0.0.1", int(sys.argv[1]) if len(sys.argv) > 1 else 8792), H).serve_forever()
