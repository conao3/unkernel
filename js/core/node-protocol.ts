// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Shared wire protocol, SharedArrayBuffer channel layout, and message types
// between node-exec.ts (owner) and node-program.ts (worker) for kwnode
// (guest/src/kwnode.c, vsock port 1022). Universal: no node: imports, no DOM.

/** The host vsock port kwnode connects to (guest/src/kwnode.c KWNODE_PORT). */
export const NODE_EXEC_PORT = 1022;
export const NODE_PROTOCOL_VERSION = 1;

export const OP_START = 1;
export const OP_REPLY = 2;
export const OP_EXIT = 3;
export const OP_FALLBACK = 4;

export const R_READ = 16;
export const R_WRITE = 17;
export const R_OPEN = 18;
export const R_CLOSE = 19;
export const R_PREAD = 20;
export const R_PWRITE = 21;
export const R_STAT = 22;
export const R_FSTAT = 23;
export const R_REALPATH = 24;
export const R_READLINK = 25;
export const R_READDIR = 26;
export const R_MKDIR = 27;
export const R_UNLINK = 28;
export const R_RMDIR = 29;
export const R_RENAME = 30;
export const R_SYMLINK = 31;
export const R_CHMOD = 32;
export const R_FTRUNCATE = 33;
export const R_ACCESS = 34;
export const R_CHDIR = 35;
export const R_UTIMES = 36;
export const R_FCHMOD = 37;
export const R_LINK = 38;
export const R_READFILE = 40;
export const R_WRITEFILE = 41;
export const R_RESOLVE_BATCH = 42;
export const R_SPAWN_SYNC = 43;
export const R_RM_RF = 44;

// asm-generic Linux open(2) flags.
export const O_RDONLY = 0x0;
export const O_WRONLY = 0x1;
export const O_RDWR = 0x2;
export const O_CREAT = 0x40;
export const O_EXCL = 0x80;
export const O_TRUNC = 0x200;
export const O_APPEND = 0x400;
export const O_NONBLOCK = 0x800;
export const O_DSYNC = 0x1000;
export const O_SYNC = 0x101000;
export const O_DIRECTORY = 0x10000;
export const O_NOFOLLOW = 0x20000;

// SharedArrayBuffer channel control word indexes (Int32).
export const NCH_REQ = 0;
export const NCH_REP = 1;
export const NCH_LEN = 2;
export const NCH_DATA = 64;
export const NCH_INITIAL = NCH_DATA + (256 << 10);
export const NCH_MAX = NCH_DATA + 8 + (64 << 20);

export function nodeChannelRoom(sab: SharedArrayBuffer, bytes: number): boolean {
	const need = NCH_DATA + bytes;
	if (need > NCH_MAX) return false;
	if (sab.byteLength < need) {
		let size = sab.byteLength;
		while (size < need) size *= 2;
		sab.grow(Math.min(size, NCH_MAX));
	}
	return true;
}

export interface NodeStartInfo {
	readonly pid: number;
	readonly ppid: number;
	readonly uid: number;
	readonly gid: number;
	readonly umask: number;
	readonly ttys: number;
	readonly rows: number;
	readonly cols: number;
	readonly realOffsetNs: bigint;
	readonly monoOffsetNs: bigint;
	readonly cwd: string;
	readonly execPath: string;
	readonly argv: string[];
	readonly env: string[];
}

export type NodeToProgram =
	| { t: "start"; info: NodeStartInfo; channel: SharedArrayBuffer };

export type NodeFromProgram =
	| { t: "exit"; code: number; msg?: string }
	| { t: "fallback"; reason: string };

export interface NodeProgramEndpoint {
	post(msg: NodeToProgram, transfer?: ArrayBuffer[]): void;
	listen(h: { message: (m: NodeFromProgram) => void; error: (e: Error) => void; exit: () => void }): void;
	terminate(): void;
}

export interface NodeProgramPort {
	post(msg: NodeFromProgram, transfer?: ArrayBuffer[]): void;
	listen(handler: (msg: NodeToProgram) => void): void;
}

const enc = new TextEncoder();

/** Growable little-endian encoder for kwnode frames (8-byte header + payload). */
export class NodeEnc {
	#buf: Uint8Array;
	#dv: DataView;
	#len = 8;

	constructor(cap = 256) {
		this.#buf = new Uint8Array(Math.max(16, cap));
		this.#dv = new DataView(this.#buf.buffer);
	}

	#grow(add: number): void {
		const need = this.#len + add;
		if (need <= this.#buf.byteLength) return;
		let cap = this.#buf.byteLength;
		while (cap < need) cap *= 2;
		const next = new Uint8Array(cap);
		next.set(this.#buf.subarray(0, this.#len));
		this.#buf = next;
		this.#dv = new DataView(next.buffer);
	}

	u32(v: number): this {
		this.#grow(4);
		this.#dv.setUint32(this.#len, v >>> 0, true);
		this.#len += 4;
		return this;
	}

	i32(v: number): this {
		this.#grow(4);
		this.#dv.setInt32(this.#len, v | 0, true);
		this.#len += 4;
		return this;
	}

	u64(v: bigint): this {
		this.#grow(8);
		this.#dv.setBigUint64(this.#len, v, true);
		this.#len += 8;
		return this;
	}

	bytes(b: Uint8Array): this {
		if (!b.byteLength) return this;
		this.#grow(b.byteLength);
		this.#buf.set(b, this.#len);
		this.#len += b.byteLength;
		return this;
	}

	str(s: string): this {
		const b = enc.encode(s);
		return this.u32(b.byteLength).bytes(b);
	}

	frame(op: number): Uint8Array {
		this.#dv.setUint32(0, op >>> 0, true);
		this.#dv.setUint32(4, (this.#len - 8) >>> 0, true);
		return this.#buf.subarray(0, this.#len);
	}
}
