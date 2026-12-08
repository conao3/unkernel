// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Host-accelerated Node.js execution server (owner side of guest/src/kwnode.c).
// Listens on vsock port 1022, pools warm worker threads, and pumps synchronous
// POSIX RPC frames between the worker's SharedArrayBuffer channel and kwnode.
// Universal: no node: imports, no DOM.

import type { Vsock, VsockConnection, VsockListener } from "./vsock.ts";
import {
	NCH_DATA, NCH_INITIAL, NCH_LEN, NCH_MAX, NCH_REP, NCH_REQ, NODE_EXEC_PORT, NODE_PROTOCOL_VERSION,
	NodeEnc, nodeChannelRoom, OP_EXIT, OP_FALLBACK, OP_REPLY, OP_START,
	type NodeFromProgram, type NodeProgramEndpoint, type NodeStartInfo,
} from "./node-protocol.ts";
import { hostClockNs } from "./wasi-program.ts";
import { sharedMemoryAvailable } from "./worker-shared.ts";
import { errorText } from "./output.ts";

export type { NodeFromProgram, NodeProgramEndpoint, NodeProgramPort, NodeStartInfo, NodeToProgram } from "./node-protocol.ts";
export { NODE_EXEC_PORT } from "./node-protocol.ts";

export interface NodeExecOptions {
	/** vsock port to listen on (default NODE_EXEC_PORT, 1022). */
	port?: number;
	log?: (msg: string) => void;
	/** Idle workers kept warm for subsequent invocations (default 2). */
	idleWorkers?: number;
}

export interface NodeExecSpawn {
	spawn: () => NodeProgramEndpoint;
}

export interface NodeExecStats {
	started: number;
	running: number;
	fallbacks: number;
	failed: number;
	requests: number;
	workers: number;
	idle: number;
}

export interface NodeExecServer {
	readonly port: number;
	readonly stats: NodeExecStats;
	close(): void;
}

export function nodeSharedChannelAvailable(): boolean {
	return sharedMemoryAvailable() && typeof Atomics.waitAsync === "function" &&
		typeof (SharedArrayBuffer.prototype as { grow?: unknown }).grow === "function";
}

const utf8 = new TextEncoder();
const utf8d = new TextDecoder();

class ByteReader {
	#reader: ReadableStreamDefaultReader<Uint8Array>;
	#buf: Uint8Array[] = [];
	#off = 0;
	#avail = 0;
	#eof = false;

	constructor(stream: ReadableStream<Uint8Array>) {
		this.#reader = stream.getReader();
	}

	async exact(n: number): Promise<Uint8Array | null> {
		if (n === 0) return new Uint8Array(0);
		while (this.#avail < n) {
			if (this.#eof) return null;
			let r: ReadableStreamReadResult<Uint8Array>;
			try {
				r = await this.#reader.read();
			} catch {
				this.#eof = true;
				return null;
			}
			if (r.done) {
				this.#eof = true;
				return null;
			}
			if (r.value.byteLength) {
				this.#buf.push(r.value);
				this.#avail += r.value.byteLength;
			}
		}
		const first = this.#buf[0]!;
		if (this.#off === 0 && first.byteLength === n) {
			this.#buf.shift();
			this.#avail -= n;
			return first;
		}
		const out = new Uint8Array(n);
		let pos = 0;
		while (pos < n) {
			const c = this.#buf[0]!;
			const take = Math.min(n - pos, c.byteLength - this.#off);
			out.set(c.subarray(this.#off, this.#off + take), pos);
			pos += take;
			this.#off += take;
			this.#avail -= take;
			if (this.#off === c.byteLength) {
				this.#buf.shift();
				this.#off = 0;
			}
		}
		return out;
	}

	async exactInto(dst: Uint8Array): Promise<boolean> {
		const n = dst.byteLength;
		if (n === 0) return true;
		let pos = 0;
		while (pos < n) {
			while (this.#buf.length === 0) {
				if (this.#eof) return false;
				let r: ReadableStreamReadResult<Uint8Array>;
				try {
					r = await this.#reader.read();
				} catch {
					this.#eof = true;
					return false;
				}
				if (r.done) {
					this.#eof = true;
					return false;
				}
				if (r.value.byteLength) {
					this.#buf.push(r.value);
					this.#avail += r.value.byteLength;
				}
			}
			const c = this.#buf[0]!;
			const take = Math.min(n - pos, c.byteLength - this.#off);
			dst.set(c.subarray(this.#off, this.#off + take), pos);
			pos += take;
			this.#off += take;
			this.#avail -= take;
			if (this.#off === c.byteLength) {
				this.#buf.shift();
				this.#off = 0;
			}
		}
		return true;
	}

	cancel(): void {
		this.#eof = true;
		this.#reader.cancel().catch(() => {});
	}
}

interface PooledWorker {
	ep: NodeProgramEndpoint;
	onMessage: ((m: NodeFromProgram) => void) | undefined;
	onError: ((e: Error) => void) | undefined;
	alive: boolean;
}

class WorkerPool {
	#spawn: () => NodeProgramEndpoint;
	#limit: number;
	#idle: PooledWorker[] = [];
	#stats: NodeExecStats;
	#closed = false;

	constructor(spawn: () => NodeProgramEndpoint, limit: number, stats: NodeExecStats) {
		this.#spawn = spawn;
		this.#limit = Math.max(0, limit);
		this.#stats = stats;
	}

	acquire(onMessage: (m: NodeFromProgram) => void, onError: (e: Error) => void): PooledWorker {
		while (this.#idle.length) {
			const w = this.#idle.pop()!;
			this.#stats.idle = this.#idle.length;
			if (w.alive) {
				w.onMessage = onMessage;
				w.onError = onError;
				return w;
			}
		}
		const ep = this.#spawn();
		const w: PooledWorker = { ep, onMessage, onError, alive: true };
		this.#stats.workers++;
		ep.listen({
			message: (m) => w.onMessage?.(m),
			error: (e) => w.onError?.(e),
			exit: () => {
				if (!w.alive) return;
				w.alive = false;
				this.#stats.workers--;
				const i = this.#idle.indexOf(w);
				if (i >= 0) {
					this.#idle.splice(i, 1);
					this.#stats.idle = this.#idle.length;
				}
				w.onError?.(new Error("node worker exited unexpectedly"));
			},
		});
		return w;
	}

	release(w: PooledWorker, reusable: boolean): void {
		w.onMessage = undefined;
		w.onError = undefined;
		if (!w.alive) return;
		if (reusable && !this.#closed && this.#idle.length < this.#limit) {
			this.#idle.push(w);
			this.#stats.idle = this.#idle.length;
		} else {
			w.alive = false;
			w.ep.terminate();
		}
	}

	close(): void {
		this.#closed = true;
		while (this.#idle.length) {
			const w = this.#idle.pop()!;
			w.alive = false;
			w.ep.terminate();
		}
		this.#stats.idle = 0;
	}
}

function parseStart(buf: Uint8Array, nowNs: bigint): NodeStartInfo {
	const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	let off = 0;
	const u16 = () => {
		if (off + 2 > buf.byteLength) throw new Error("truncated u16");
		const v = dv.getUint16(off, true);
		off += 2;
		return v;
	};
	const u32 = () => {
		if (off + 4 > buf.byteLength) throw new Error("truncated u32");
		const v = dv.getUint32(off, true);
		off += 4;
		return v;
	};
	const u64 = () => {
		if (off + 8 > buf.byteLength) throw new Error("truncated u64");
		const v = dv.getBigUint64(off, true);
		off += 8;
		return v;
	};
	const str = () => {
		const n = u32();
		if (off + n > buf.byteLength) throw new Error("truncated string");
		const s = utf8d.decode(buf.subarray(off, off + n));
		off += n;
		return s;
	};
	const version = u32();
	if (version !== NODE_PROTOCOL_VERSION) throw new Error(`unsupported protocol version ${version}`);
	const pid = u32(), ppid = u32(), uid = u32(), gid = u32(), umask = u32(), ttys = u32();
	const rows = u16(), cols = u16();
	const realNs = u64(), monoNs = u64();
	const cwd = str();
	const execPath = str();
	const argc = u32();
	const argv = Array.from({ length: argc }, str);
	const envc = u32();
	const env = Array.from({ length: envc }, str);
	return {
		pid, ppid, uid, gid, umask, ttys, rows, cols,
		realOffsetNs: realNs - nowNs,
		monoOffsetNs: monoNs - nowNs,
		cwd, execPath, argv, env,
	};
}

/**
 * Listen on vsock port 1022 and run guest kwnode processes on the host's JS engine.
 */
export function serveNodeProgramsWith(vsock: Vsock, opts: NodeExecOptions & NodeExecSpawn): NodeExecServer {
	const port = opts.port ?? NODE_EXEC_PORT;
	const log = opts.log ?? (() => {});
	const stats: NodeExecStats = {
		started: 0, running: 0, fallbacks: 0, failed: 0, requests: 0, workers: 0, idle: 0,
	};
	const pool = new WorkerPool(opts.spawn, opts.idleWorkers ?? 2, stats);
	const sabOk = nodeSharedChannelAvailable();
	let listener: VsockListener | undefined;

	const handleConn = async (conn: VsockConnection): Promise<void> => {
		const reader = new ByteReader(conn.readable);
		const writer = conn.writable.getWriter();
		const send = (b: Uint8Array) => { writer.write(b).catch(() => {}); };
		const sendFallback = (reason: string) => {
			stats.fallbacks++;
			send(new NodeEnc().bytes(utf8.encode(reason)).frame(OP_FALLBACK));
			writer.close().catch(() => {});
		};
		const sendExit = (code: number, msg = "") => {
			send(new NodeEnc().u32(code).bytes(utf8.encode(msg)).frame(OP_EXIT));
			writer.close().catch(() => {});
		};

		const hdr = await reader.exact(8);
		if (!hdr) return conn.reset();
		const hdv = new DataView(hdr.buffer, hdr.byteOffset, 8);
		const op = hdv.getUint32(0, true);
		const plen = hdv.getUint32(4, true);
		if (op !== OP_START || plen > (16 << 20)) return conn.reset();
		const payload = await reader.exact(plen);
		if (!payload) return conn.reset();

		let info: NodeStartInfo;
		try {
			info = parseStart(payload, hostClockNs());
		} catch (e) {
			log(`[node] bad START: ${errorText(e)}`);
			return sendFallback("bad START frame");
		}
		if (!sabOk) {
			return sendFallback("SharedArrayBuffer unavailable");
		}

		const sab = new SharedArrayBuffer(NCH_INITIAL, { maxByteLength: NCH_MAX });
		const ctl = new Int32Array(sab, 0, 16);
		let stopped = false;
		let worker: PooledWorker | undefined;
		stats.started++;
		stats.running++;

		const finish = (reusable: boolean) => {
			if (stopped) return;
			stopped = true;
			stats.running--;
			reader.cancel();
			Atomics.store(ctl, NCH_LEN, -1);
			Atomics.store(ctl, NCH_REP, -1);
			Atomics.notify(ctl, NCH_REP);
			Atomics.notify(ctl, NCH_REQ);
			if (worker) {
				const w = worker;
				worker = undefined;
				pool.release(w, reusable);
			}
		};

		void conn.closed.then(() => {
			// Guest process died (SIGINT / SIGKILL / kernel stopped): terminate worker at once.
			finish(false);
		});

		worker = pool.acquire(
			(msg) => {
				if (stopped) return;
				if (msg.t === "exit") {
					sendExit(msg.code, msg.msg);
					finish(true);
				} else if (msg.t === "fallback") {
					sendFallback(msg.reason);
					finish(true);
				}
			},
			(err) => {
				if (stopped) return;
				stats.failed++;
				log(`[node] worker error: ${errorText(err)}`);
				sendExit(1, `kwnode: ${errorText(err)}\n`);
				finish(false);
			},
		);

		worker.ep.post({ t: "start", info, channel: sab });

		// Pump synchronous RPC frames from worker SAB -> vsock -> kwnode -> reply -> worker SAB.
		let seq = 0;
		const replyHdr = new Uint8Array(8);
		const replyDv = new DataView(replyHdr.buffer);
		while (!stopped) {
			const cur = Atomics.load(ctl, NCH_REQ);
			if (cur === seq) {
				const w = Atomics.waitAsync(ctl, NCH_REQ, seq);
				if (w.async) await w.value;
				if (stopped) break;
				if (Atomics.load(ctl, NCH_REQ) === seq) continue;
			}
			seq = Atomics.load(ctl, NCH_REQ);
			const reqLen = Atomics.load(ctl, NCH_LEN);
			if (reqLen < 8 || NCH_DATA + reqLen > sab.byteLength) {
				stats.failed++;
				sendExit(126, "kwnode: invalid channel request\n");
				finish(false);
				break;
			}
			stats.requests++;
			// Copy out of SAB because WritableStream / vsock may retain view briefly.
			const frame = new Uint8Array(reqLen);
			frame.set(new Uint8Array(sab, NCH_DATA, reqLen));
			send(frame);

			// Read kwnode's OP_REPLY frame.
			if (!(await reader.exactInto(replyHdr))) {
				finish(false);
				break;
			}
			const rop = replyDv.getUint32(0, true);
			const rlen = replyDv.getUint32(4, true);
			if (rop !== OP_REPLY || !nodeChannelRoom(sab, rlen)) {
				stats.failed++;
				conn.reset();
				finish(false);
				break;
			}
			const dst = new Uint8Array(sab, NCH_DATA, rlen);
			if (!(await reader.exactInto(dst))) {
				finish(false);
				break;
			}
			if (stopped) break;
			Atomics.store(ctl, NCH_LEN, rlen);
			Atomics.store(ctl, NCH_REP, seq);
			Atomics.notify(ctl, NCH_REP);
		}
	};

	listener = vsock.listen(port, (conn) => {
		handleConn(conn).catch((e) => {
			log(`[node] connection error: ${errorText(e)}`);
			conn.reset();
		});
	});

	return {
		port,
		stats,
		close() {
			listener?.close();
			pool.close();
		},
	};
}
