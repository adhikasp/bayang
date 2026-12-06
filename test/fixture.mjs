// A realistic transcript for design review, injected through window.__kelirUi.
export const FIXTURE_SCRIPT = () => {
	const u = window.__kelirUi;
	u.clearEmpty();
	u.addMessage(
		"user",
		"What machine am I actually running on? Check the kernel, the CPU and how much memory the guest has, then write me a tiny script that prints the first 10 primes.",
	);
	u.resetFlow();
	u.addMessage("agent", "I'll look at the kernel and hardware first, then write the script.");
	let c = u.addCall({
		name: "bash",
		input: { description: "Inspect kernel, CPU and memory", command: "uname -a && nproc && free -m && head -3 /proc/cpuinfo" },
	});
	u.settleCall(c, {
		exit_code: 0,
		result:
			"Linux unkernel 7.3.4+ #1 SMP aarch64 Linux\n2\n              total        used        free      shared  buff/cache   available\nMem:           2012          88        1790           0         133        1883\nSwap:             0           0           0\nprocessor\t: 0\nBogoMIPS\t: 50.00",
	});
	u.addMessage("agent", "A **real Linux 7.3 kernel** on `aarch64`, with 2 CPUs and ~2 GB of RAM, running inside WebAssembly. Now the primes:", {
		unlabeled: true,
	});
	c = u.addCall({
		name: "bash",
		input: {
			description: "Write and run primes.py",
			command: "cat > primes.py <<'EOF'\nprint([n for n in range(2, 30) if all(n % d for d in range(2, n))][:10])\nEOF\npython3 primes.py",
		},
	});
	u.settleCall(c, { exit_code: 127, result: "sh: python3: not found" });
	c = u.addCall({
		name: "bash",
		input: {
			description: "Same thing in plain shell",
			command:
				"seq 2 40 | while read n; do i=2; p=1; while [ $((i*i)) -le $n ]; do [ $((n%i)) -eq 0 ] && p=0; i=$((i+1)); done; [ $p = 1 ] && echo $n; done | head -10 | tr '\\n' ' '",
		},
	});
	u.settleCall(c, { exit_code: 0, result: "2 3 5 7 11 13 17 19 23 29" });
	u.addMessage(
		"agent",
		"There's no Python in the image, so I used shell instead.\n\n## Result\n\nThe first ten primes are `2 3 5 7 11 13 17 19 23 29`.\n\n```sh\nseq 2 40 | while read n; do\n  i=2; p=1\n  while [ $((i*i)) -le $n ]; do\n    [ $((n%i)) -eq 0 ] && p=0\n    i=$((i+1))\n  done\n  [ $p = 1 ] && echo $n\ndone | head -10\n```\n\n| Check | Value |\n|---|---|\n| arch | aarch64 |\n| cpus | 2 |\n| memory | 2 GB |\n\n- install Python with a Wisp network mode: `apk add python3`\n- or keep going in shell\n\nSee the [unkernel project](https://github.com/pithings/unkernel).",
		{ unlabeled: true },
	);
};
