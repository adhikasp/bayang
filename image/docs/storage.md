# Storage and files

- `/home/user` is the persistent disk: IndexedDB in Direct mode, OPFS in the Wisp modes.
  It survives reloads and restarts, not **Reset disk** (Settings → Machine) or clearing the
  browser's site data. Everything outside `/home/user` is the image, read-only.
- The browser may evict storage under pressure unless it grants persistence (bayang asks;
  Settings → Machine → Storage & files shows the state). Export anything important.
- Files the user pastes, drops, shares from Android or attaches arrive in
  `/home/user/uploads/`. Look there when the message mentions a file you cannot find.
- Settings → Machine → Storage & files → **Export home** downloads `/home/user` as a `.tar.gz`; **Import home**
  unpacks one back. Environment variables are not part of the export.
- To give the user a file back, put it under `/home/user` and name the path; they can fetch
  it with Export home. There is no upload from the guest to the outside.
- Free space is the browser quota, not a fixed disk: check `df -h /home/user`.
