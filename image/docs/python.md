# Python

`python3` and `pip` are installed. There is no venv: this machine is discardable, so
install straight into it.

    pip install requests          # goes to ~/.local (user site), on PATH via ~/.local/bin
    python3 -m pip list --user

- `pip` is configured for the user site, and the "externally managed" (PEP 668) guard is
  removed, so no `--user`, `--break-system-packages` or venv is needed.
- Installs need a network mode that reaches PyPI (`pypi.org`, `files.pythonhosted.org`),
  i.e. a Wisp one. In the default Direct mode pip fails with "could not resolve host"
  (see network.md): say so instead of retrying.
- Pure-Python wheels work. Compiled ones need an `aarch64` musl (`musllinux`) wheel; there
  is no compiler in the image, so a package that must build from source will fail.
- Packages live in `/home/user/.local` and persist with the disk.
