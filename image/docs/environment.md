# Environment variables

Settings → Environment holds per-machine variables for your shell: API keys for a tool,
a proxy, a token the user wants you to use. They reach the `kelir run` spawn, so every
`bash` call sees them in `env`, and a change applies from the very next message.

- Names are POSIX (`[A-Za-z_][A-Za-z0-9_]*`). `HOME`, `PATH`, `OPENROUTER_API_KEY` and
  anything starting with `KELIR_` are refused, so they cannot be overridden.
- Values are stored in the browser per machine (`bayang.env.<machine>`), never in the image,
  never in Export home. Do not print them, write them to files or echo them into the chat.
- To use one, read it from the environment (`$NAME`); do not ask the user to paste a secret
  into the chat when a variable would do: point them to this tab.
- No such variable set means the user has not provided it: say what name you need and why.
