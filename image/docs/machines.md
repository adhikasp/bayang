# Machines and chats

- bayang keeps several named **machines** in one browser. Each has its own disk
  (`/home/user`), RAM and CPUs, model provider and model, network mode, and
  environment variables. The picker lists them; one machine is open per tab.
- A **chat** is one kelir session (`kelir run --name <id>`) on that machine, so the files
  and installed packages are shared by all chats of the machine and invisible to others.
- A chat keeps the provider and model it began with. Switching the machine's model starts a
  new chat; an old one does not change underneath you.
- Settings → Machine lists them (switch, **Reset disk** per machine), creates a new one
  with its own RAM and CPUs, and has Storage & files. A new network mode or model takes
  effect after Save & restart: the kernel boots again, the disk stays.
- What you do on one machine never touches another: do not assume a file made elsewhere
  exists here.
