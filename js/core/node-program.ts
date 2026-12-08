// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Worker-side entry for guest Node.js programs (core/node-exec.ts).
// Sets up a sandboxed Node.js runtime backed by GuestRpc over SharedArrayBuffer,
// runs the requested script or -e code on the host's JS engine, and reports exit
// or transparent fallback to emulated Node. Universal: no node: imports, no DOM.

import type { NodeProgramPort, NodeStartInfo } from "./node-protocol.ts";
import { createBufferModule, KwBuffer } from "./node-compat/buffer.ts";
import { createConsole, createExtraBuiltins, createProcess, FallbackRequest, ProcessExit } from "./node-compat/builtins.ts";
import { createEventsModule } from "./node-compat/events.ts";
import { createFsModule } from "./node-compat/fs.ts";
import { createModuleLoader } from "./node-compat/loader.ts";
import { createPathModule } from "./node-compat/path.ts";
import { GuestRpc } from "./node-compat/rpc.ts";
import { createStreamModule } from "./node-compat/stream.ts";
import { createZlibModule } from "./node-compat/zlib.ts";

interface ParsedCli {
	evalCode?: string;
	print?: boolean;
	version?: boolean;
	inputType?: string;
	requires: string[];
	script?: string;
	scriptArgs: string[];
	execArgv: string[];
	fallbackReason?: string;
}

const UNSUPPORTED_FLAGS = new Set([
	"--inspect", "--inspect-brk", "--inspect-wait", "--debug", "--test", "--check", "-c",
	"--watch", "--experimental-vm-modules", "--loader", "--import", "--prof", "--cpu-prof",
	"--heap-prof", "--v8-options", "--help", "-h", "-i", "--interactive",
]);

function parseCli(argv: string[]): ParsedCli {
	const out: ParsedCli = { requires: [], scriptArgs: [], execArgv: [] };
	let i = 1;
	while (i < argv.length) {
		const a = argv[i]!;
		if (a === "--") {
			i++;
			if (i < argv.length) {
				out.script = argv[i++];
				out.scriptArgs = argv.slice(i);
			}
			break;
		}
		if (!a.startsWith("-") || a === "-") {
			out.script = a;
			out.scriptArgs = argv.slice(i + 1);
			break;
		}
		const eq = a.indexOf("=");
		const flag = eq > 0 ? a.slice(0, eq) : a;
		if (UNSUPPORTED_FLAGS.has(flag)) {
			out.fallbackReason = `unsupported flag ${flag}`;
			return out;
		}
		if (flag === "-v" || flag === "--version") {
			out.version = true;
			return out;
		}
		if (flag === "-e" || flag === "--eval") {
			out.evalCode = eq > 0 ? a.slice(eq + 1) : argv[++i];
			out.execArgv.push(a);
			i++;
			continue;
		}
		if (flag === "-p" || flag === "--print") {
			out.evalCode = eq > 0 ? a.slice(eq + 1) : argv[++i];
			out.print = true;
			out.execArgv.push(a);
			i++;
			continue;
		}
		if (flag === "-r" || flag === "--require") {
			const mod = eq > 0 ? a.slice(eq + 1) : argv[++i];
			if (mod) out.requires.push(mod);
			out.execArgv.push(a);
			i++;
			continue;
		}
		if (flag === "--input-type") {
			out.inputType = eq > 0 ? a.slice(eq + 1) : argv[++i];
			out.execArgv.push(a);
			i++;
			continue;
		}
		// Benign flags commonly passed by tools (npm, eslint, etc.)
		if (flag === "--no-warnings" || flag === "--no-deprecation" || flag === "--enable-source-maps" ||
			flag === "--preserve-symlinks" || flag === "--max-old-space-size" || flag === "--experimental-strip-types" ||
			flag === "--no-experimental-strip-types" || flag === "--no-experimental-require-module") {
			out.execArgv.push(a);
			if (flag === "--max-old-space-size" && eq < 0) i++;
			i++;
			continue;
		}
		// Any unknown flag falls back safely to real emulated node.
		out.fallbackReason = `unknown flag ${flag}`;
		return out;
	}
	return out;
}

async function runGuestNode(info: NodeStartInfo, sab: SharedArrayBuffer, port: NodeProgramPort): Promise<void> {
	const cli = parseCli(info.argv);
	if (cli.fallbackReason) {
		port.post({ t: "fallback", reason: cli.fallbackReason });
		return;
	}
	// Interactive REPL (no script and no -e) falls back to real node.
	if (!cli.version && cli.evalCode === undefined && !cli.script) {
		if (info.ttys & 1) {
			port.post({ t: "fallback", reason: "interactive REPL" });
			return;
		}
	}

	const rpc = new GuestRpc(sab);
	const nodeArgv = [info.execPath, ...(cli.script ? [cli.script, ...cli.scriptArgs] : cli.scriptArgs)];
	let exitCode: number | undefined;
	let exited = false;
	let canThrowExit = 0;
	let resolveExit!: (code: number) => void;
	const exitPromise = new Promise<number>((r) => { resolveExit = r; });

	// Event loop timer / ref tracking so async programs (like npm) stay alive
	// until process.exit() or all ref'd timers and pending async callbacks settle.
	const rawSetTimeout = globalThis.setTimeout.bind(globalThis);
	const rawClearTimeout = globalThis.clearTimeout.bind(globalThis);
	const rawSetInterval = globalThis.setInterval.bind(globalThis);
	const rawClearInterval = globalThis.clearInterval.bind(globalThis);
	const activeTimers = new Set<{ id: ReturnType<typeof setTimeout>; kind: "t" | "i"; ref: boolean }>();
	let idleNotify: (() => void) | null = null;
	const checkIdle = () => {
		if (idleNotify) {
			for (const t of activeTimers) if (t.ref) return;
			const fn = idleNotify;
			idleNotify = null;
			fn();
		}
	};
	const clearAllTimers = () => {
		for (const t of activeTimers) {
			if (t.kind === "t") rawClearTimeout(t.id);
			else rawClearInterval(t.id);
		}
		activeTimers.clear();
		checkIdle();
	};
	const wrapTimer = (kind: "t" | "i", fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
		const entry = { id: 0 as unknown as ReturnType<typeof setTimeout>, kind, ref: true };
		const run = () => {
			if (exited) return;
			if (kind === "t") activeTimers.delete(entry);
			canThrowExit++;
			try {
				fn(...args);
			} catch (e) {
				if (e instanceof ProcessExit) return;
				if (!exited) {
					if (proc.listenerCount("uncaughtException") > 0) proc.emit("uncaughtException", e);
					else { errMsg += `${(e as Error)?.stack ?? String(e)}\n`; finishExit(1); }
				}
			} finally {
				canThrowExit--;
				checkIdle();
			}
		};
		entry.id = kind === "t" ? rawSetTimeout(run, ms) : rawSetInterval(run, ms);
		activeTimers.add(entry);
		const handle = {
			_entry: entry,
			ref() { entry.ref = true; return handle; },
			unref() { entry.ref = false; checkIdle(); return handle; },
			hasRef() { return entry.ref; },
			refresh() { return handle; },
			[Symbol.toPrimitive]() { return Number(entry.id); },
		};
		return handle;
	};
	const guestSetTimeout = (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => wrapTimer("t", fn, ms, ...args);
	const guestSetInterval = (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => wrapTimer("i", fn, ms, ...args);
	const guestSetImmediate = (fn: (...a: unknown[]) => void, ...args: unknown[]) => wrapTimer("t", fn, 0, ...args);
	const guestClearTimer = (h: unknown) => {
		const entry = (h as { _entry?: { id: ReturnType<typeof setTimeout>; kind: "t" | "i"; ref: boolean } })?._entry;
		if (entry) {
			activeTimers.delete(entry);
			if (entry.kind === "t") rawClearTimeout(entry.id);
			else rawClearInterval(entry.id);
			checkIdle();
		} else if (h !== undefined && h !== null) {
			rawClearTimeout(h as ReturnType<typeof setTimeout>);
			rawClearInterval(h as ReturnType<typeof setInterval>);
		}
	};

	let errMsg = "";
	let fallback: string | undefined;
	const finishExit = (c: number) => {
		if (exited) return;
		exited = true;
		exitCode = c;
		clearAllTimers();
		resolveExit(c);
	};

	const proc = createProcess(info, rpc, nodeArgv, cli.execArgv, (c) => {
		finishExit(c);
		return canThrowExit > 0;
	});

	if (cli.version) {
		proc.stdout.write(`${proc.version}\n`);
		port.post({ t: "exit", code: 0 });
		return;
	}

	const pathMod = createPathModule(() => proc.cwd());
	const fsMod = createFsModule(rpc, pathMod);
	const consoleObj = createConsole(proc);
	const extra = createExtraBuiltins(proc, rpc, pathMod);
	const builtins: Record<string, unknown> = {
		...extra,
		fs: fsMod,
		"fs/promises": fsMod.promises,
		path: pathMod,
		"path/posix": pathMod,
		"path/win32": pathMod,
		buffer: createBufferModule(),
		events: createEventsModule(),
		stream: createStreamModule(),
		"stream/promises": (createStreamModule() as { promises: unknown }).promises,
		zlib: createZlibModule(),
		console: consoleObj,
	};

	const loader = createModuleLoader(rpc, pathMod, proc, consoleObj, builtins);

	// Install guest globals on the worker global scope for libraries that read them directly.
	const g = globalThis as Record<string, unknown>;
	const savedGlobals: Array<[string, unknown, boolean]> = [];
	const setGlobal = (k: string, v: unknown) => {
		savedGlobals.push([k, g[k], Object.prototype.hasOwnProperty.call(g, k)]);
		g[k] = v;
	};
	setGlobal("process", proc);
	setGlobal("Buffer", KwBuffer);
	setGlobal("console", consoleObj);
	setGlobal("global", g);
	setGlobal("setTimeout", guestSetTimeout);
	setGlobal("clearTimeout", guestClearTimer);
	setGlobal("setInterval", guestSetInterval);
	setGlobal("clearInterval", guestClearTimer);
	setGlobal("setImmediate", guestSetImmediate);
	setGlobal("clearImmediate", guestClearTimer);

	// Swallow ProcessExit thrown inside async callbacks / promise chains.
	const onRejection = (e: unknown) => {
		const reason = (e as { reason?: unknown })?.reason ?? e;
		if (reason instanceof ProcessExit) {
			finishExit(reason.code);
			if (typeof (e as { preventDefault?: () => void })?.preventDefault === "function") (e as { preventDefault: () => void }).preventDefault();
			return;
		}
		if (reason instanceof FallbackRequest) {
			fallback = reason.reason;
			finishExit(0);
			if (typeof (e as { preventDefault?: () => void })?.preventDefault === "function") (e as { preventDefault: () => void }).preventDefault();
			return;
		}
		if (!exited && proc.listenerCount("unhandledRejection") > 0) {
			proc.emit("unhandledRejection", reason);
			if (typeof (e as { preventDefault?: () => void })?.preventDefault === "function") (e as { preventDefault: () => void }).preventDefault();
		}
	};
	const hasEventListener = typeof g.addEventListener === "function";
	if (hasEventListener) (g.addEventListener as (t: string, fn: (e: unknown) => void) => void)("unhandledrejection", onRejection);

	try {
		canThrowExit++;
		try {
			for (const reqMod of cli.requires) {
				loader.requireFrom(pathMod.join(proc.cwd(), "[preload]"))(reqMod);
			}
			if (cli.evalCode !== undefined) {
				await loader.evalCode(cli.evalCode, !!cli.print, cli.inputType === "module");
			} else if (cli.script && cli.script !== "-") {
				await loader.runMain(cli.script);
			} else {
				// Read script from stdin
				const chunks: Uint8Array[] = [];
				for (;;) {
					const c = rpc.read(0, 65536);
					if (!c.byteLength) break;
					chunks.push(c);
				}
				const code = KwBuffer.concat(chunks).toString("utf8");
				await loader.evalCode(code, false, cli.inputType === "module");
			}
		} finally {
			canThrowExit--;
		}
		// Wait until process.exit() is called OR all ref'd timers and microtasks settle.
		while (!exited) {
			// Yield macrotask tick so promise chains (fs.promises, etc.) can schedule timers or exit.
			await Promise.race([exitPromise, new Promise<void>((r) => rawSetTimeout(r, 0))]);
			if (exited) break;
			let hasRef = false;
			for (const t of activeTimers) if (t.ref) { hasRef = true; break; }
			if (!hasRef) {
				// One more turn to confirm no newly queued promise work or beforeExit handlers.
				const code = exitCode ?? proc.exitCode ?? 0;
				proc.emit("beforeExit", code);
				await Promise.race([exitPromise, new Promise<void>((r) => rawSetTimeout(r, 0))]);
				if (exited) break;
				for (const t of activeTimers) if (t.ref) { hasRef = true; break; }
				if (!hasRef) break;
			} else {
				await Promise.race([exitPromise, new Promise<void>((r) => { idleNotify = r; })]);
			}
		}
		if (fallback === undefined) {
			const finalCode = exitCode ?? proc.exitCode ?? 0;
			proc.emit("exit", finalCode);
			exitCode = exitCode ?? proc.exitCode ?? finalCode;
		}
	} catch (e) {
		if (e instanceof ProcessExit) {
			finishExit(e.code);
			proc.emit("exit", e.code);
		} else if (e instanceof FallbackRequest) {
			fallback = e.reason;
		} else {
			exitCode = 1;
			const err = e as Error;
			errMsg = `${err?.stack ?? err?.message ?? String(e)}\n`;
		}
	} finally {
		clearAllTimers();
		if (hasEventListener) (g.removeEventListener as (t: string, fn: (e: unknown) => void) => void)("unhandledrejection", onRejection);
		for (let i = savedGlobals.length - 1; i >= 0; i--) {
			const [k, v, had] = savedGlobals[i]!;
			if (had) g[k] = v;
			else delete g[k];
		}
	}

	if (fallback !== undefined) {
		port.post({ t: "fallback", reason: fallback });
	} else {
		port.post({ t: "exit", code: exitCode ?? proc.exitCode ?? 0, msg: errMsg || undefined });
	}
}

export function serveNodeProgram(port: NodeProgramPort): void {
	port.listen((msg) => {
		if (msg.t !== "start") return;
		runGuestNode(msg.info, msg.channel, port).catch((e) => {
			port.post({ t: "exit", code: 1, msg: `kwnode: ${(e as Error)?.stack ?? String(e)}\n` });
		});
	});
}
