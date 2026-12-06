# Network

What the guest can reach depends on the machine's network mode (Settings → Network):

| Mode | Reaches | Notes |
|---|---|---|
| **Direct** (default) | `openrouter.ai` only | plain HTTP, replayed by the page's `fetch`; every other name fails with `could not resolve host` |
| **Custom Wisp** (a `wss://` URL) | the internet through that Wisp server | `curl`, `git clone`, `pip install` work; a server may block private IPs, UDP, direct IPs |
| **On this machine** (`ws://127.0.0.1:5001`) | the internet through a Wisp the visitor runs locally | Chrome/Chromium only |
| **On-device model** | `http://local.llm/v1` | the model itself; no internet |

- Find out which one you have before relying on it: `curl -sI -m 10 https://example.com`.
  "could not resolve host" means Direct; do not retry, tell the user to add a Wisp URL in
  Settings → Network (a new message picks it up after Save & restart).
- HTTPS to anything is fine once a Wisp mode is on; there is no proxy to configure.
- Never try to reach the user's own LAN or localhost: the guest cannot, and a Wisp server
  refuses it.
