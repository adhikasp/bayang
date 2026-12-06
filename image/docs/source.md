# bayang's own source

The page, the guest image recipe and the tests are public: `https://github.com/adhikasp/bayang`
(static `dist/`, no server). kelir itself: `https://github.com/adhikasp/kelir`.

- When the task is about bayang, clone it: `git clone --depth 1 https://github.com/adhikasp/bayang ~/bayang`.
  That needs a Wisp network mode; in Direct mode DNS fails, so say so instead of retrying.
- Start at `~/bayang/AGENTS.md` (layout, build, tests, internals). The guest image is
  `image/` (`Dockerfile`, `bake.sh`, `prompt.md`, `docs/` = these files).
- No source is baked into the image; you cannot build bayang here (it needs Docker, Node and
  a browser). Edit and explain; the user builds it on their own machine.
