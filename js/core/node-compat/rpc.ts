// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Synchronous guest POSIX RPC client over a SharedArrayBuffer channel
// (worker side of core/node-exec.ts -> guest/src/kwnode.c). Universal.

import {
	NCH_DATA, NCH_LEN, NCH_REP, NCH_REQ, NodeEnc, nodeChannelRoom,
	R_ACCESS, R_CHDIR, R_CHMOD, R_CLOSE, R_FCHMOD, R_FSTAT, R_FTRUNCATE, R_LINK, R_MKDIR,
	R_OPEN, R_PREAD, R_PWRITE, R_READ, R_READDIR, R_READFILE, R_READLINK,
	R_REALPATH, R_RENAME, R_RESOLVE_BATCH, R_RM_RF, R_RMDIR, R_SPAWN_SYNC, R_STAT,
	R_SYMLINK, R_UNLINK, R_UTIMES, R_WRITE, R_WRITEFILE,
} from "../node-protocol.ts";

const SPIN_MS = 0.2;
const pause: (() => void) | undefined = (Atomics as { pause?: () => void }).pause;
const utf8d = new TextDecoder();

const LINUX_ERRNO: Record<number, [string, string]> = {
	1: ["EPERM", "operation not permitted"],
	2: ["ENOENT", "no such file or directory"],
	3: ["ESRCH", "no such process"],
	4: ["EINTR", "interrupted system call"],
	5: ["EIO", "i/o error"],
	9: ["EBADF", "bad file descriptor"],
	11: ["EAGAIN", "resource temporarily unavailable"],
	12: ["ENOMEM", "not enough memory"],
	13: ["EACCES", "permission denied"],
	14: ["EFAULT", "bad address"],
	16: ["EBUSY", "resource busy or locked"],
	17: ["EEXIST", "file already exists"],
	18: ["EXDEV", "cross-device link not permitted"],
	20: ["ENOTDIR", "not a directory"],
	21: ["EISDIR", "illegal operation on a directory"],
	22: ["EINVAL", "invalid argument"],
	24: ["EMFILE", "too many open files"],
	27: ["EFBIG", "file too large"],
	28: ["ENOSPC", "no space left on device"],
	29: ["ESPIPE", "invalid seek"],
	30: ["EROFS", "read-only file system"],
	32: ["EPIPE", "broken pipe"],
	36: ["ENAMETOOLONG", "name too long"],
	38: ["ENOSYS", "function not implemented"],
	39: ["ENOTEMPTY", "directory not empty"],
	40: ["ELOOP", "too many symbolic links encountered"],
};

export interface NodeFsError extends Error {
	errno: number;
	code: string;
	syscall: string;
	path?: string;
}

export function makeErrnoError(errno: number, syscall: string, path?: string): NodeFsError {
	const [code, desc] = LINUX_ERRNO[errno] ?? [`ERRNO_${errno}`, `errno ${errno}`];
	const msg = path ? `${code}: ${desc}, ${syscall} '${path}'` : `${code}: ${desc}, ${syscall}`;
	const err = new Error(msg) as NodeFsError;
	err.errno = -errno;
	err.code = code;
	err.syscall = syscall;
	if (path !== undefined) err.path = path;
	return err;
}

export interface GuestStat {
	dev: number;
	ino: number;
	nlink: number;
	size: number;
	atimeNs: bigint;
	mtimeNs: bigint;
	ctimeNs: bigint;
	blocks: number;
	mode: number;
	uid: number;
	gid: number;
	blksize: number;
	rdev: number;
}

export interface GuestDirent {
	dType: number;
	name: string;
}

export interface GuestSpawnResult {
	status: number | null;
	signal: number;
	stdout: Uint8Array;
	stderr: Uint8Array;
}

export class GuestRpc {
	#sab: SharedArrayBuffer;
	#ctl: Int32Array;
	#seq = 0;

	constructor(sab: SharedArrayBuffer) {
		this.#sab = sab;
		this.#ctl = new Int32Array(sab, 0, 16);
	}

	/** Send a kwnode request frame and block synchronously for OP_REPLY payload. */
	#call(frame: Uint8Array): Uint8Array {
		const sab = this.#sab;
		if (!nodeChannelRoom(sab, frame.byteLength)) {
			throw makeErrnoError(27, "rpc");
		}
		new Uint8Array(sab, NCH_DATA, frame.byteLength).set(frame);
		const seq = ++this.#seq;
		Atomics.store(this.#ctl, NCH_LEN, frame.byteLength);
		Atomics.store(this.#ctl, NCH_REQ, seq);
		Atomics.notify(this.#ctl, NCH_REQ);

		// Short spin before Atomics.wait (matches wasi-program.ts). Loop on spurious wakeups.
		const deadline = performance.now() + SPIN_MS;
		for (;;) {
			const rep = Atomics.load(this.#ctl, NCH_REP);
			if (rep === seq || rep === -1) break;
			if (performance.now() >= deadline) {
				Atomics.wait(this.#ctl, NCH_REP, rep);
			} else {
				pause?.();
			}
		}
		const rlen = Atomics.load(this.#ctl, NCH_LEN);
		if (rlen < 4) throw new Error("kwnode: host channel closed");
		const out = new Uint8Array(rlen);
		out.set(new Uint8Array(sab, NCH_DATA, rlen));
		return out;
	}

	#check(reply: Uint8Array, syscall: string, path?: string): DataView {
		const dv = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
		const err = dv.getInt32(0, true);
		if (err !== 0) throw makeErrnoError(err, syscall, path);
		return dv;
	}

	read(fd: number, maxLen: number): Uint8Array {
		const rep = this.#call(new NodeEnc(16).i32(fd).u32(maxLen).frame(R_READ));
		this.#check(rep, "read");
		return rep.subarray(4);
	}

	write(fd: number, data: Uint8Array): number {
		const rep = this.#call(new NodeEnc(16 + data.byteLength).i32(fd).bytes(data).frame(R_WRITE));
		const dv = this.#check(rep, "write");
		return dv.getUint32(4, true);
	}

	open(path: string, flags: number, mode: number): number {
		const rep = this.#call(new NodeEnc(32 + path.length).str(path).u32(flags).u32(mode).frame(R_OPEN));
		const dv = this.#check(rep, "open", path);
		return dv.getInt32(4, true);
	}

	close(fd: number): void {
		const rep = this.#call(new NodeEnc(12).i32(fd).frame(R_CLOSE));
		this.#check(rep, "close");
	}

	pread(fd: number, offset: number, maxLen: number): Uint8Array {
		const rep = this.#call(new NodeEnc(24).i32(fd).u64(BigInt(offset)).u32(maxLen).frame(R_PREAD));
		this.#check(rep, "read");
		return rep.subarray(4);
	}

	pwrite(fd: number, offset: number, data: Uint8Array): number {
		const rep = this.#call(new NodeEnc(24 + data.byteLength).i32(fd).u64(BigInt(offset)).bytes(data).frame(R_PWRITE));
		const dv = this.#check(rep, "write");
		return dv.getUint32(4, true);
	}

	#decodeStat(dv: DataView): GuestStat {
		return {
			dev: Number(dv.getBigUint64(4, true)),
			ino: Number(dv.getBigUint64(12, true)),
			nlink: Number(dv.getBigUint64(20, true)),
			size: Number(dv.getBigUint64(28, true)),
			atimeNs: dv.getBigUint64(36, true),
			mtimeNs: dv.getBigUint64(44, true),
			ctimeNs: dv.getBigUint64(52, true),
			blocks: Number(dv.getBigUint64(60, true)),
			mode: dv.getUint32(68, true),
			uid: dv.getUint32(72, true),
			gid: dv.getUint32(76, true),
			blksize: dv.getUint32(80, true),
			rdev: dv.getUint32(84, true),
		};
	}

	stat(path: string, follow = true): GuestStat {
		const rep = this.#call(new NodeEnc(24 + path.length).str(path).u32(follow ? 1 : 0).frame(R_STAT));
		const dv = this.#check(rep, follow ? "stat" : "lstat", path);
		return this.#decodeStat(dv);
	}

	fstat(fd: number): GuestStat {
		const rep = this.#call(new NodeEnc(12).i32(fd).frame(R_FSTAT));
		const dv = this.#check(rep, "fstat");
		return this.#decodeStat(dv);
	}

	realpath(path: string): string {
		const rep = this.#call(new NodeEnc(16 + path.length).str(path).frame(R_REALPATH));
		const dv = this.#check(rep, "realpath", path);
		const n = dv.getUint32(4, true);
		return utf8d.decode(rep.subarray(8, 8 + n));
	}

	readlink(path: string): string {
		const rep = this.#call(new NodeEnc(16 + path.length).str(path).frame(R_READLINK));
		const dv = this.#check(rep, "readlink", path);
		const n = dv.getUint32(4, true);
		return utf8d.decode(rep.subarray(8, 8 + n));
	}

	readdir(path: string): GuestDirent[] {
		const rep = this.#call(new NodeEnc(16 + path.length).str(path).frame(R_READDIR));
		const dv = this.#check(rep, "scandir", path);
		const count = dv.getUint32(4, true);
		const entries: GuestDirent[] = new Array(count);
		let off = 8;
		for (let i = 0; i < count; i++) {
			const dType = rep[off++]!;
			const n = dv.getUint32(off, true);
			off += 4;
			const name = utf8d.decode(rep.subarray(off, off + n));
			off += n;
			entries[i] = { dType, name };
		}
		return entries;
	}

	mkdir(path: string, mode = 0o777, recursive = false): void {
		const rep = this.#call(new NodeEnc(24 + path.length).str(path).u32(mode).u32(recursive ? 1 : 0).frame(R_MKDIR));
		this.#check(rep, "mkdir", path);
	}

	unlink(path: string): void {
		const rep = this.#call(new NodeEnc(16 + path.length).str(path).frame(R_UNLINK));
		this.#check(rep, "unlink", path);
	}

	rmdir(path: string): void {
		const rep = this.#call(new NodeEnc(16 + path.length).str(path).frame(R_RMDIR));
		this.#check(rep, "rmdir", path);
	}

	rename(oldPath: string, newPath: string): void {
		const rep = this.#call(new NodeEnc(24 + oldPath.length + newPath.length).str(oldPath).str(newPath).frame(R_RENAME));
		this.#check(rep, "rename", oldPath);
	}

	symlink(target: string, linkPath: string): void {
		const rep = this.#call(new NodeEnc(24 + target.length + linkPath.length).str(target).str(linkPath).frame(R_SYMLINK));
		this.#check(rep, "symlink", linkPath);
	}

	chmod(path: string, mode: number): void {
		const rep = this.#call(new NodeEnc(20 + path.length).str(path).u32(mode).frame(R_CHMOD));
		this.#check(rep, "chmod", path);
	}

	ftruncate(fd: number, len: number): void {
		const rep = this.#call(new NodeEnc(20).i32(fd).u64(BigInt(len)).frame(R_FTRUNCATE));
		this.#check(rep, "ftruncate");
	}

	access(path: string, mode = 0): void {
		const rep = this.#call(new NodeEnc(20 + path.length).str(path).u32(mode).frame(R_ACCESS));
		this.#check(rep, "access", path);
	}

	chdir(path: string): string {
		const rep = this.#call(new NodeEnc(16 + path.length).str(path).frame(R_CHDIR));
		const dv = this.#check(rep, "chdir", path);
		const n = dv.getUint32(4, true);
		return utf8d.decode(rep.subarray(8, 8 + n));
	}

	utimes(path: string, atimeNs: bigint, mtimeNs: bigint): void {
		const rep = this.#call(new NodeEnc(32 + path.length).str(path).u64(atimeNs).u64(mtimeNs).frame(R_UTIMES));
		this.#check(rep, "utimes", path);
	}

	fchmod(fd: number, mode: number): void {
		const rep = this.#call(new NodeEnc(16).i32(fd).u32(mode).frame(R_FCHMOD));
		this.#check(rep, "fchmod");
	}

	link(existingPath: string, newPath: string): void {
		const rep = this.#call(new NodeEnc(24 + existingPath.length + newPath.length).str(existingPath).str(newPath).frame(R_LINK));
		this.#check(rep, "link", newPath);
	}

	/** Compound: recursive rm -rf inside the guest in 1 RTT. */
	rmRf(path: string, force = false): void {
		const rep = this.#call(new NodeEnc(20 + path.length).str(path).u32(force ? 1 : 0).frame(R_RM_RF));
		this.#check(rep, "rm", path);
	}

	/** Compound: open + fstat + read entire file + close in 1 RTT. */
	readFile(path: string): Uint8Array {
		const rep = this.#call(new NodeEnc(16 + path.length).str(path).frame(R_READFILE));
		this.#check(rep, "open", path);
		return rep.subarray(4);
	}

	/** Compound: open + write entire buffer + close in 1 RTT. */
	writeFile(path: string, data: Uint8Array, mode = 0o666, append = false): void {
		const rep = this.#call(new NodeEnc(24 + path.length + data.byteLength).str(path).u32(mode).u32(append ? 1 : 0).bytes(data).frame(R_WRITEFILE));
		this.#check(rep, "open", path);
	}

	/** Compound: probe candidate paths in 1 RTT, returning first regular file + realpath + optional bytes. */
	resolveBatch(candidates: string[], readContent = false): { index: number; realpath: string; data?: Uint8Array } | null {
		const enc = new NodeEnc(32 + candidates.length * 48).u32(readContent ? 1 : 0).u32(candidates.length);
		for (const c of candidates) enc.str(c);
		const rep = this.#call(enc.frame(R_RESOLVE_BATCH));
		const dv = this.#check(rep, "resolve");
		const idx = dv.getInt32(4, true);
		if (idx < 0) return null;
		let off = 8;
		const rlen = dv.getUint32(off, true);
		off += 4;
		const realpath = utf8d.decode(rep.subarray(off, off + rlen));
		off += rlen;
		if (!readContent) return { index: idx, realpath };
		const dlen = dv.getUint32(off, true);
		off += 4;
		return { index: idx, realpath, data: rep.subarray(off, off + dlen) };
	}

	spawnSync(cwd: string, argv: string[], env: string[] | undefined, stdinData: Uint8Array): GuestSpawnResult {
		const enc = new NodeEnc(64 + cwd.length + stdinData.byteLength);
		enc.str(cwd).u32(argv.length);
		for (const a of argv) enc.str(a);
		if (env) {
			enc.u32(env.length);
			for (const e of env) enc.str(e);
		} else {
			enc.u32(0);
		}
		enc.u32(stdinData.byteLength).bytes(stdinData);
		const rep = this.#call(enc.frame(R_SPAWN_SYNC));
		const dv = this.#check(rep, "spawnSync", argv[0]);
		const exitCode = dv.getInt32(4, true);
		const signal = dv.getInt32(8, true);
		let off = 12;
		const olen = dv.getUint32(off, true);
		off += 4;
		const stdout = rep.subarray(off, off + olen);
		off += olen;
		const elen = dv.getUint32(off, true);
		off += 4;
		const stderr = rep.subarray(off, off + elen);
		return { status: exitCode >= 0 ? exitCode : null, signal, stdout, stderr };
	}
}
