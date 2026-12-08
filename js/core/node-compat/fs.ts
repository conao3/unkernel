// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Zero-dependency Node.js fs and fs/promises backed by GuestRpc. Universal.

import { O_APPEND, O_CREAT, O_EXCL, O_RDONLY, O_RDWR, O_TRUNC, O_WRONLY } from "../node-protocol.ts";
import { KwBuffer } from "./buffer.ts";
import type { PathModule } from "./path.ts";
import { makeErrnoError, type GuestRpc, type GuestStat } from "./rpc.ts";
import { Readable, Writable } from "./stream.ts";

const S_IFMT = 0o170000;
const S_IFIFO = 0o010000;
const S_IFCHR = 0o020000;
const S_IFDIR = 0o040000;
const S_IFBLK = 0o060000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;
const S_IFSOCK = 0o140000;

const DT_FIFO = 1;
const DT_CHR = 2;
const DT_DIR = 4;
const DT_BLK = 6;
const DT_REG = 8;
const DT_LNK = 10;
const DT_SOCK = 12;

export class Stats {
	dev: number;
	ino: number;
	mode: number;
	nlink: number;
	uid: number;
	gid: number;
	rdev: number;
	size: number;
	blksize: number;
	blocks: number;
	atimeMs: number;
	mtimeMs: number;
	ctimeMs: number;
	birthtimeMs: number;
	atime: Date;
	mtime: Date;
	ctime: Date;
	birthtime: Date;

	constructor(s: GuestStat) {
		this.dev = s.dev;
		this.ino = s.ino;
		this.mode = s.mode;
		this.nlink = s.nlink;
		this.uid = s.uid;
		this.gid = s.gid;
		this.rdev = s.rdev;
		this.size = s.size;
		this.blksize = s.blksize;
		this.blocks = s.blocks;
		this.atimeMs = Number(s.atimeNs) / 1e6;
		this.mtimeMs = Number(s.mtimeNs) / 1e6;
		this.ctimeMs = Number(s.ctimeNs) / 1e6;
		this.birthtimeMs = this.ctimeMs;
		this.atime = new Date(this.atimeMs);
		this.mtime = new Date(this.mtimeMs);
		this.ctime = new Date(this.ctimeMs);
		this.birthtime = new Date(this.birthtimeMs);
	}

	isFile(): boolean { return (this.mode & S_IFMT) === S_IFREG; }
	isDirectory(): boolean { return (this.mode & S_IFMT) === S_IFDIR; }
	isSymbolicLink(): boolean { return (this.mode & S_IFMT) === S_IFLNK; }
	isBlockDevice(): boolean { return (this.mode & S_IFMT) === S_IFBLK; }
	isCharacterDevice(): boolean { return (this.mode & S_IFMT) === S_IFCHR; }
	isFIFO(): boolean { return (this.mode & S_IFMT) === S_IFIFO; }
	isSocket(): boolean { return (this.mode & S_IFMT) === S_IFSOCK; }
}

export class Dirent {
	name: string;
	parentPath: string;
	path: string;
	#dType: number;
	#rpc: GuestRpc;
	#pathMod: PathModule;
	#resolvedMode: number | undefined;

	constructor(name: string, dType: number, parentPath: string, rpc: GuestRpc, pathMod: PathModule) {
		this.name = name;
		this.parentPath = parentPath;
		this.path = parentPath;
		this.#dType = dType;
		this.#rpc = rpc;
		this.#pathMod = pathMod;
	}

	#mode(): number {
		if (this.#dType === DT_REG) return S_IFREG;
		if (this.#dType === DT_DIR) return S_IFDIR;
		if (this.#dType === DT_LNK) return S_IFLNK;
		if (this.#dType === DT_FIFO) return S_IFIFO;
		if (this.#dType === DT_CHR) return S_IFCHR;
		if (this.#dType === DT_BLK) return S_IFBLK;
		if (this.#dType === DT_SOCK) return S_IFSOCK;
		if (this.#resolvedMode === undefined) {
			try {
				this.#resolvedMode = this.#rpc.stat(this.#pathMod.join(this.parentPath, this.name), false).mode & S_IFMT;
			} catch {
				this.#resolvedMode = 0;
			}
		}
		return this.#resolvedMode;
	}

	isFile(): boolean { return this.#mode() === S_IFREG; }
	isDirectory(): boolean { return this.#mode() === S_IFDIR; }
	isSymbolicLink(): boolean { return this.#mode() === S_IFLNK; }
	isBlockDevice(): boolean { return this.#mode() === S_IFBLK; }
	isCharacterDevice(): boolean { return this.#mode() === S_IFCHR; }
	isFIFO(): boolean { return this.#mode() === S_IFIFO; }
	isSocket(): boolean { return this.#mode() === S_IFSOCK; }
}

type PathLike = string | URL | Uint8Array;

function toPath(p: PathLike, pathMod: PathModule): string {
	let s: string;
	if (typeof p === "string") {
		s = p;
	} else if (p instanceof URL) {
		if (p.protocol !== "file:") throw new TypeError("The URL must be of scheme file");
		s = decodeURIComponent(p.pathname);
	} else if (p instanceof Uint8Array) {
		s = KwBuffer.from(p).toString("utf8");
	} else {
		throw new TypeError("path must be a string, Buffer, or URL");
	}
	return pathMod.isAbsolute(s) ? s : pathMod.resolve(s);
}

function parseFlags(flags: string | number | undefined): number {
	if (typeof flags === "number") return flags;
	switch (flags ?? "r") {
		case "r": case "rs": case "sr": return O_RDONLY;
		case "r+": case "rs+": case "sr+": return O_RDWR;
		case "w": return O_WRONLY | O_CREAT | O_TRUNC;
		case "wx": case "xw": return O_WRONLY | O_CREAT | O_EXCL | O_TRUNC;
		case "w+": return O_RDWR | O_CREAT | O_TRUNC;
		case "wx+": case "xw+": return O_RDWR | O_CREAT | O_EXCL | O_TRUNC;
		case "a": return O_WRONLY | O_CREAT | O_APPEND;
		case "ax": case "xa": return O_WRONLY | O_CREAT | O_EXCL | O_APPEND;
		case "a+": return O_RDWR | O_CREAT | O_APPEND;
		case "ax+": case "xa+": return O_RDWR | O_CREAT | O_EXCL | O_APPEND;
		default: return O_RDONLY;
	}
}

function toBytes(data: string | ArrayBufferView, encoding?: string): Uint8Array {
	if (typeof data === "string") return KwBuffer.from(data, encoding ?? "utf8");
	if (data instanceof Uint8Array) return data;
	return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function getEncoding(opts?: string | { encoding?: string | null } | null): string | undefined {
	if (typeof opts === "string") return opts;
	if (opts && typeof opts === "object" && opts.encoding) return opts.encoding;
	return undefined;
}

function asyncWrap<T>(fn: () => T, cb?: (err: Error | null, res?: T) => void): void {
	if (typeof cb !== "function") return;
	queueMicrotask(() => {
		try {
			cb(null, fn());
		} catch (e) {
			cb(e as Error);
		}
	});
}

export function createFsModule(rpc: GuestRpc, pathMod: PathModule): Record<string, unknown> {
	const constants = {
		F_OK: 0,
		R_OK: 4,
		W_OK: 2,
		X_OK: 1,
		O_RDONLY,
		O_WRONLY,
		O_RDWR,
		O_CREAT,
		O_EXCL,
		O_TRUNC,
		O_APPEND,
		S_IFMT,
		S_IFREG,
		S_IFDIR,
		S_IFCHR,
		S_IFBLK,
		S_IFIFO,
		S_IFLNK,
		S_IFSOCK,
		COPYFILE_EXCL: 1,
		COPYFILE_FICLONE: 2,
		COPYFILE_FICLONE_FORCE: 4,
	};

	const readFileSync = (p: PathLike | number, opts?: string | { encoding?: string | null }): string | KwBuffer => {
		let raw: Uint8Array;
		if (typeof p === "number") {
			const chunks: Uint8Array[] = [];
			for (;;) {
				const c = rpc.read(p, 65536);
				if (!c.byteLength) break;
				chunks.push(c);
			}
			raw = KwBuffer.concat(chunks);
		} else {
			raw = rpc.readFile(toPath(p, pathMod));
		}
		const buf = KwBuffer.from(raw);
		const enc = getEncoding(opts);
		return enc ? buf.toString(enc) : buf;
	};

	const writeFileSync = (p: PathLike | number, data: string | ArrayBufferView, opts?: string | { encoding?: string; mode?: number; flag?: string }): void => {
		const enc = getEncoding(opts);
		const bytes = toBytes(data, enc);
		if (typeof p === "number") {
			rpc.write(p, bytes);
			return;
		}
		const mode = typeof opts === "object" && opts?.mode !== undefined ? opts.mode : 0o666;
		const flag = typeof opts === "object" ? opts?.flag : undefined;
		const append = flag === "a" || flag === "a+";
		rpc.writeFile(toPath(p, pathMod), bytes, mode, append);
	};

	const appendFileSync = (p: PathLike | number, data: string | ArrayBufferView, opts?: string | { encoding?: string; mode?: number }): void => {
		const enc = getEncoding(opts);
		const bytes = toBytes(data, enc);
		if (typeof p === "number") {
			rpc.write(p, bytes);
			return;
		}
		const mode = typeof opts === "object" && opts?.mode !== undefined ? opts.mode : 0o666;
		rpc.writeFile(toPath(p, pathMod), bytes, mode, true);
	};

	const statSync = (p: PathLike, opts?: { throwIfNoEntry?: boolean }): Stats | undefined => {
		try {
			return new Stats(rpc.stat(toPath(p, pathMod), true));
		} catch (e) {
			if (opts?.throwIfNoEntry === false && (e as { code?: string }).code === "ENOENT") return undefined;
			throw e;
		}
	};

	const lstatSync = (p: PathLike, opts?: { throwIfNoEntry?: boolean }): Stats | undefined => {
		try {
			return new Stats(rpc.stat(toPath(p, pathMod), false));
		} catch (e) {
			if (opts?.throwIfNoEntry === false && (e as { code?: string }).code === "ENOENT") return undefined;
			throw e;
		}
	};

	const fstatSync = (fd: number): Stats => new Stats(rpc.fstat(fd));

	const existsSync = (p: PathLike): boolean => {
		try {
			rpc.access(toPath(p, pathMod), 0);
			return true;
		} catch {
			return false;
		}
	};

	const realpathSync = Object.assign(
		(p: PathLike, opts?: string | { encoding?: string }): string | KwBuffer => {
			const res = rpc.realpath(toPath(p, pathMod));
			return getEncoding(opts) === "buffer" ? KwBuffer.from(res) : res;
		},
		{
			native: (p: PathLike, opts?: string | { encoding?: string }): string | KwBuffer => {
				const res = rpc.realpath(toPath(p, pathMod));
				return getEncoding(opts) === "buffer" ? KwBuffer.from(res) : res;
			},
		},
	);

	const readlinkSync = (p: PathLike, opts?: string | { encoding?: string }): string | KwBuffer => {
		const res = rpc.readlink(toPath(p, pathMod));
		return getEncoding(opts) === "buffer" ? KwBuffer.from(res) : res;
	};

	const readdirSync = (p: PathLike, opts?: string | { withFileTypes?: boolean; recursive?: boolean; encoding?: string }): Array<string | Dirent> => {
		const dir = toPath(p, pathMod);
		const withTypes = typeof opts === "object" && !!opts?.withFileTypes;
		const recursive = typeof opts === "object" && !!opts?.recursive;
		if (!recursive) {
			const entries = rpc.readdir(dir);
			if (withTypes) return entries.map((e) => new Dirent(e.name, e.dType, dir, rpc, pathMod));
			return entries.map((e) => e.name);
		}
		const out: Array<string | Dirent> = [];
		const walk = (cur: string, prefix: string) => {
			for (const e of rpc.readdir(cur)) {
				const rel = prefix ? `${prefix}/${e.name}` : e.name;
				const d = new Dirent(e.name, e.dType, cur, rpc, pathMod);
				out.push(withTypes ? d : rel);
				if (d.isDirectory()) walk(pathMod.join(cur, e.name), rel);
			}
		};
		walk(dir, "");
		return out;
	};

	const mkdirSync = (p: PathLike, opts?: number | { mode?: number; recursive?: boolean }): string | undefined => {
		const dir = toPath(p, pathMod);
		const mode = typeof opts === "number" ? opts : (opts?.mode ?? 0o777);
		const recursive = typeof opts === "object" && !!opts?.recursive;
		rpc.mkdir(dir, mode, recursive);
		return recursive ? dir : undefined;
	};

	const unlinkSync = (p: PathLike): void => rpc.unlink(toPath(p, pathMod));
	const rmdirSync = (p: PathLike, opts?: { recursive?: boolean }): void => {
		if (opts?.recursive) rmSync(p, { recursive: true, force: false });
		else rpc.rmdir(toPath(p, pathMod));
	};

	const rmSync = (p: PathLike, opts?: { recursive?: boolean; force?: boolean }): void => {
		const target = toPath(p, pathMod);
		if (opts?.recursive) {
			rpc.rmRf(target, !!opts.force);
			return;
		}
		try {
			const st = rpc.stat(target, false);
			if ((st.mode & S_IFMT) === S_IFDIR) throw makeErrnoError(21, "rm", target);
			rpc.unlink(target);
		} catch (e) {
			if (opts?.force && (e as { code?: string }).code === "ENOENT") return;
			throw e;
		}
	};

	const renameSync = (o: PathLike, n: PathLike): void => rpc.rename(toPath(o, pathMod), toPath(n, pathMod));
	const symlinkSync = (target: PathLike, linkPath: PathLike): void => {
		const t = typeof target === "string" ? target : toPath(target, pathMod);
		rpc.symlink(t, toPath(linkPath, pathMod));
	};
	const chmodSync = (p: PathLike, mode: number | string): void => {
		rpc.chmod(toPath(p, pathMod), typeof mode === "string" ? parseInt(mode, 8) : mode);
	};
	const accessSync = (p: PathLike, mode = 0): void => rpc.access(toPath(p, pathMod), mode);
	const copyFileSync = (src: PathLike, dest: PathLike, mode = 0): void => {
		const s = toPath(src, pathMod);
		const d = toPath(dest, pathMod);
		if ((mode & constants.COPYFILE_EXCL) && existsSync(d)) throw makeErrnoError(17, "copyfile", d);
		const data = rpc.readFile(s);
		rpc.writeFile(d, data, 0o666, false);
	};
	const openSync = (p: PathLike, flags?: string | number, mode = 0o666): number => {
		return rpc.open(toPath(p, pathMod), parseFlags(flags), mode);
	};
	const closeSync = (fd: number): void => rpc.close(fd);
	const readSync = (fd: number, buffer: Uint8Array, offset = 0, length = buffer.byteLength - offset, position: number | null = null): number => {
		const chunk = position !== null && position >= 0 ? rpc.pread(fd, position, length) : rpc.read(fd, length);
		buffer.set(chunk, offset);
		return chunk.byteLength;
	};
	const writeSync = (fd: number, data: Uint8Array | string, offsetOrPos?: number | null, lengthOrEnc?: number | string, position?: number | null): number => {
		let bytes: Uint8Array;
		let pos: number | null = null;
		if (typeof data === "string") {
			bytes = KwBuffer.from(data, typeof lengthOrEnc === "string" ? lengthOrEnc : "utf8");
			if (typeof offsetOrPos === "number") pos = offsetOrPos;
		} else {
			const off = typeof offsetOrPos === "number" ? offsetOrPos : 0;
			const len = typeof lengthOrEnc === "number" ? lengthOrEnc : data.byteLength - off;
			bytes = data.subarray(off, off + len);
			if (typeof position === "number") pos = position;
		}
		return pos !== null && pos >= 0 ? rpc.pwrite(fd, pos, bytes) : rpc.write(fd, bytes);
	};
	const writevSync = (fd: number, buffers: ArrayBufferView[], position?: number | null): number => {
		if (buffers.length === 0) return 0;
		const pos = typeof position === "number" && position >= 0 ? position : null;
		let bytes: Uint8Array;
		if (buffers.length === 1) {
			const v = buffers[0]!;
			bytes = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
		} else {
			let total = 0;
			for (const v of buffers) total += v.byteLength;
			bytes = new Uint8Array(total);
			let off = 0;
			for (const v of buffers) {
				bytes.set(new Uint8Array(v.buffer, v.byteOffset, v.byteLength), off);
				off += v.byteLength;
			}
		}
		return pos !== null ? rpc.pwrite(fd, pos, bytes) : rpc.write(fd, bytes);
	};
	const readvSync = (fd: number, buffers: ArrayBufferView[], position?: number | null): number => {
		let total = 0;
		let pos = typeof position === "number" && position >= 0 ? position : null;
		for (const view of buffers) {
			const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
			const chunk = pos !== null ? rpc.pread(fd, pos, bytes.byteLength) : rpc.read(fd, bytes.byteLength);
			bytes.set(chunk, 0);
			total += chunk.byteLength;
			if (pos !== null) pos += chunk.byteLength;
			if (chunk.byteLength < bytes.byteLength) break;
		}
		return total;
	};
	const fchmodSync = (fd: number, mode: number | string): void => {
		rpc.fchmod(fd, typeof mode === "string" ? parseInt(mode, 8) : mode);
	};
	const chownSync = (_p: PathLike, _uid: number, _gid: number): void => {};
	const fchownSync = (_fd: number, _uid: number, _gid: number): void => {};
	const lchownSync = (_p: PathLike, _uid: number, _gid: number): void => {};
	const futimesSync = (_fd: number, _atime: Date | number, _mtime: Date | number): void => {};
	const fsyncSync = (_fd: number): void => {};
	const fdatasyncSync = (_fd: number): void => {};
	const linkSync = (existingPath: PathLike, newPath: PathLike): void => {
		rpc.link(toPath(existingPath, pathMod), toPath(newPath, pathMod));
	};
	const ftruncateSync = (fd: number, len = 0): void => rpc.ftruncate(fd, len);
	const truncateSync = (p: PathLike, len = 0): void => {
		const fd = openSync(p, "r+");
		try { ftruncateSync(fd, len); } finally { closeSync(fd); }
	};
	const utimesSync = (p: PathLike, atime: Date | number, mtime: Date | number): void => {
		const toNs = (t: Date | number) => BigInt(Math.round((t instanceof Date ? t.getTime() : t * 1000) * 1e6));
		rpc.utimes(toPath(p, pathMod), toNs(atime), toNs(mtime));
	};
	const mkdtempSync = (prefix: string): string => {
		const rand = Math.random().toString(36).slice(2, 8);
		const dir = toPath(`${prefix}${rand}`, pathMod);
		rpc.mkdir(dir, 0o700, false);
		return dir;
	};

	const createReadStream = (p: PathLike, opts?: string | { encoding?: string; highWaterMark?: number }): Readable => {
		const enc = getEncoding(opts);
		const r = new Readable({ encoding: enc });
		queueMicrotask(() => {
			try {
				const data = readFileSync(p, enc);
				r.push(data);
				r.push(null);
			} catch (e) {
				r.emit("error", e);
			}
		});
		return r;
	};

	const createWriteStream = (p: PathLike, opts?: string | { flags?: string; mode?: number }): Writable => {
		const target = toPath(p, pathMod);
		const flag = typeof opts === "object" ? opts?.flags : undefined;
		const mode = typeof opts === "object" && opts?.mode !== undefined ? opts.mode : 0o666;
		const fd = rpc.open(target, parseFlags(flag ?? "w"), mode);
		const w = new Writable({
			write(chunk, enc, cb) {
				try {
					rpc.write(fd, toBytes(chunk, enc));
					cb();
				} catch (e) {
					cb(e as Error);
				}
			},
		});
		w.once("finish", () => { try { rpc.close(fd); } catch {} });
		return w;
	};

	const promises = {
		constants,
		readFile: async (p: PathLike, opts?: string | { encoding?: string | null }) => readFileSync(p, opts),
		writeFile: async (p: PathLike, data: string | ArrayBufferView, opts?: string | { encoding?: string; mode?: number; flag?: string }) => writeFileSync(p, data, opts),
		appendFile: async (p: PathLike, data: string | ArrayBufferView, opts?: string | { encoding?: string; mode?: number }) => appendFileSync(p, data, opts),
		stat: async (p: PathLike) => statSync(p)!,
		lstat: async (p: PathLike) => lstatSync(p)!,
		realpath: async (p: PathLike, opts?: string | { encoding?: string }) => realpathSync(p, opts),
		readlink: async (p: PathLike, opts?: string | { encoding?: string }) => readlinkSync(p, opts),
		readdir: async (p: PathLike, opts?: string | { withFileTypes?: boolean; recursive?: boolean }) => readdirSync(p, opts),
		mkdir: async (p: PathLike, opts?: number | { mode?: number; recursive?: boolean }) => mkdirSync(p, opts),
		unlink: async (p: PathLike) => unlinkSync(p),
		rmdir: async (p: PathLike, opts?: { recursive?: boolean }) => rmdirSync(p, opts),
		rm: async (p: PathLike, opts?: { recursive?: boolean; force?: boolean }) => rmSync(p, opts),
		rename: async (o: PathLike, n: PathLike) => renameSync(o, n),
		symlink: async (t: PathLike, l: PathLike) => symlinkSync(t, l),
		chmod: async (p: PathLike, m: number | string) => chmodSync(p, m),
		access: async (p: PathLike, m?: number) => accessSync(p, m),
		copyFile: async (s: PathLike, d: PathLike, m?: number) => copyFileSync(s, d, m),
		link: async (s: PathLike, d: PathLike) => linkSync(s, d),
		chown: async (p: PathLike, u: number, g: number) => chownSync(p, u, g),
		lchown: async (p: PathLike, u: number, g: number) => lchownSync(p, u, g),
		utimes: async (p: PathLike, a: Date | number, m: Date | number) => utimesSync(p, a, m),
		mkdtemp: async (prefix: string) => mkdtempSync(prefix),
		open: async (p: PathLike, flags?: string | number, mode?: number) => {
			const fd = openSync(p, flags, mode);
			return {
				fd,
				read: async (buf: Uint8Array, off?: number, len?: number, pos?: number | null) => ({ bytesRead: readSync(fd, buf, off, len, pos), buffer: buf }),
				write: async (data: Uint8Array | string, off?: number, len?: number, pos?: number | null) => ({ bytesWritten: writeSync(fd, data, off, len, pos), buffer: data }),
				readFile: async (opts?: string | { encoding?: string | null }) => readFileSync(fd, opts),
				writeFile: async (data: string | ArrayBufferView, opts?: string | { encoding?: string }) => {
					const bytes = toBytes(data, getEncoding(opts));
					rpc.write(fd, bytes);
				},
				stat: async () => fstatSync(fd),
				chmod: async (m: number | string) => fchmodSync(fd, m),
				chown: async (u: number, g: number) => fchownSync(fd, u, g),
				utimes: async (a: Date | number, m: Date | number) => futimesSync(fd, a, m),
				sync: async () => fsyncSync(fd),
				datasync: async () => fdatasyncSync(fd),
				truncate: async (len?: number) => ftruncateSync(fd, len),
				close: async () => closeSync(fd),
			};
		},
	};

	const fsMod: Record<string, unknown> = {
		constants,
		Stats,
		Dirent,
		promises,
		readFileSync,
		writeFileSync,
		appendFileSync,
		statSync,
		lstatSync,
		fstatSync,
		existsSync,
		realpathSync,
		readlinkSync,
		readdirSync,
		mkdirSync,
		unlinkSync,
		rmdirSync,
		rmSync,
		renameSync,
		symlinkSync,
		chmodSync,
		fchmodSync,
		chownSync,
		fchownSync,
		lchownSync,
		accessSync,
		copyFileSync,
		linkSync,
		openSync,
		closeSync,
		readSync,
		readvSync,
		writeSync,
		writevSync,
		ftruncateSync,
		truncateSync,
		utimesSync,
		futimesSync,
		fsyncSync,
		fdatasyncSync,
		mkdtempSync,
		createReadStream,
		createWriteStream,
		readFile: (p: PathLike, optsOrCb: unknown, cb?: unknown) => {
			const fn = typeof optsOrCb === "function" ? optsOrCb : cb;
			const opts = typeof optsOrCb === "function" ? undefined : optsOrCb;
			asyncWrap(() => readFileSync(p, opts as string), fn as (e: Error | null, r?: unknown) => void);
		},
		writeFile: (p: PathLike, d: string | ArrayBufferView, optsOrCb: unknown, cb?: unknown) => {
			const fn = typeof optsOrCb === "function" ? optsOrCb : cb;
			const opts = typeof optsOrCb === "function" ? undefined : optsOrCb;
			asyncWrap(() => writeFileSync(p, d, opts as string), fn as (e: Error | null, r?: unknown) => void);
		},
		appendFile: (p: PathLike, d: string | ArrayBufferView, optsOrCb: unknown, cb?: unknown) => {
			const fn = typeof optsOrCb === "function" ? optsOrCb : cb;
			const opts = typeof optsOrCb === "function" ? undefined : optsOrCb;
			asyncWrap(() => appendFileSync(p, d, opts as string), fn as (e: Error | null, r?: unknown) => void);
		},
		stat: (p: PathLike, optsOrCb: unknown, cb?: unknown) => {
			const fn = typeof optsOrCb === "function" ? optsOrCb : cb;
			asyncWrap(() => statSync(p), fn as (e: Error | null, r?: unknown) => void);
		},
		lstat: (p: PathLike, optsOrCb: unknown, cb?: unknown) => {
			const fn = typeof optsOrCb === "function" ? optsOrCb : cb;
			asyncWrap(() => lstatSync(p), fn as (e: Error | null, r?: unknown) => void);
		},
		fstat: (fd: number, optsOrCb: unknown, cb?: unknown) => {
			const fn = typeof optsOrCb === "function" ? optsOrCb : cb;
			asyncWrap(() => fstatSync(fd), fn as (e: Error | null, r?: unknown) => void);
		},
		realpath: Object.assign(
			(p: PathLike, optsOrCb: unknown, cb?: unknown) => {
				const fn = typeof optsOrCb === "function" ? optsOrCb : cb;
				const opts = typeof optsOrCb === "function" ? undefined : optsOrCb;
				asyncWrap(() => realpathSync(p, opts as string), fn as (e: Error | null, r?: unknown) => void);
			},
			{
				native: (p: PathLike, optsOrCb: unknown, cb?: unknown) => {
					const fn = typeof optsOrCb === "function" ? optsOrCb : cb;
					const opts = typeof optsOrCb === "function" ? undefined : optsOrCb;
					asyncWrap(() => realpathSync(p, opts as string), fn as (e: Error | null, r?: unknown) => void);
				},
			},
		),
		readlink: (p: PathLike, optsOrCb: unknown, cb?: unknown) => {
			const fn = typeof optsOrCb === "function" ? optsOrCb : cb;
			const opts = typeof optsOrCb === "function" ? undefined : optsOrCb;
			asyncWrap(() => readlinkSync(p, opts as string), fn as (e: Error | null, r?: unknown) => void);
		},
		readdir: (p: PathLike, optsOrCb: unknown, cb?: unknown) => {
			const fn = typeof optsOrCb === "function" ? optsOrCb : cb;
			const opts = typeof optsOrCb === "function" ? undefined : optsOrCb;
			asyncWrap(() => readdirSync(p, opts as string), fn as (e: Error | null, r?: unknown) => void);
		},
		mkdir: (p: PathLike, optsOrCb: unknown, cb?: unknown) => {
			const fn = typeof optsOrCb === "function" ? optsOrCb : cb;
			const opts = typeof optsOrCb === "function" ? undefined : optsOrCb;
			asyncWrap(() => mkdirSync(p, opts as number), fn as (e: Error | null, r?: unknown) => void);
		},
		unlink: (p: PathLike, cb: (e: Error | null) => void) => asyncWrap(() => unlinkSync(p), cb),
		rmdir: (p: PathLike, optsOrCb: unknown, cb?: unknown) => {
			const fn = typeof optsOrCb === "function" ? optsOrCb : cb;
			const opts = typeof optsOrCb === "function" ? undefined : optsOrCb;
			asyncWrap(() => rmdirSync(p, opts as { recursive?: boolean }), fn as (e: Error | null) => void);
		},
		rm: (p: PathLike, optsOrCb: unknown, cb?: unknown) => {
			const fn = typeof optsOrCb === "function" ? optsOrCb : cb;
			const opts = typeof optsOrCb === "function" ? undefined : optsOrCb;
			asyncWrap(() => rmSync(p, opts as { recursive?: boolean; force?: boolean }), fn as (e: Error | null) => void);
		},
		rename: (o: PathLike, n: PathLike, cb: (e: Error | null) => void) => asyncWrap(() => renameSync(o, n), cb),
		symlink: (t: PathLike, l: PathLike, typeOrCb: unknown, cb?: unknown) => {
			const fn = typeof typeOrCb === "function" ? typeOrCb : cb;
			asyncWrap(() => symlinkSync(t, l), fn as (e: Error | null) => void);
		},
		link: (s: PathLike, d: PathLike, cb: (e: Error | null) => void) => asyncWrap(() => linkSync(s, d), cb),
		copyFile: (s: PathLike, d: PathLike, modeOrCb: unknown, cb?: unknown) => {
			const fn = typeof modeOrCb === "function" ? modeOrCb : cb;
			const m = typeof modeOrCb === "number" ? modeOrCb : 0;
			asyncWrap(() => copyFileSync(s, d, m), fn as (e: Error | null) => void);
		},
		chmod: (p: PathLike, m: number | string, cb: (e: Error | null) => void) => asyncWrap(() => chmodSync(p, m), cb),
		fchmod: (fd: number, m: number | string, cb: (e: Error | null) => void) => asyncWrap(() => fchmodSync(fd, m), cb),
		chown: (p: PathLike, u: number, g: number, cb: (e: Error | null) => void) => asyncWrap(() => chownSync(p, u, g), cb),
		fchown: (fd: number, u: number, g: number, cb: (e: Error | null) => void) => asyncWrap(() => fchownSync(fd, u, g), cb),
		lchown: (p: PathLike, u: number, g: number, cb: (e: Error | null) => void) => asyncWrap(() => lchownSync(p, u, g), cb),
		utimes: (p: PathLike, a: Date | number, m: Date | number, cb: (e: Error | null) => void) => asyncWrap(() => utimesSync(p, a, m), cb),
		futimes: (fd: number, a: Date | number, m: Date | number, cb: (e: Error | null) => void) => asyncWrap(() => futimesSync(fd, a, m), cb),
		ftruncate: (fd: number, lenOrCb: unknown, cb?: unknown) => {
			const fn = typeof lenOrCb === "function" ? lenOrCb : cb;
			const len = typeof lenOrCb === "number" ? lenOrCb : 0;
			asyncWrap(() => ftruncateSync(fd, len), fn as (e: Error | null) => void);
		},
		truncate: (p: PathLike, lenOrCb: unknown, cb?: unknown) => {
			const fn = typeof lenOrCb === "function" ? lenOrCb : cb;
			const len = typeof lenOrCb === "number" ? lenOrCb : 0;
			asyncWrap(() => truncateSync(p, len), fn as (e: Error | null) => void);
		},
		fsync: (fd: number, cb: (e: Error | null) => void) => asyncWrap(() => fsyncSync(fd), cb),
		fdatasync: (fd: number, cb: (e: Error | null) => void) => asyncWrap(() => fdatasyncSync(fd), cb),
		mkdtemp: (prefix: string, optsOrCb: unknown, cb?: unknown) => {
			const fn = typeof optsOrCb === "function" ? optsOrCb : cb;
			asyncWrap(() => mkdtempSync(prefix), fn as (e: Error | null, r?: unknown) => void);
		},
		access: (p: PathLike, modeOrCb: unknown, cb?: unknown) => {
			const fn = typeof modeOrCb === "function" ? modeOrCb : cb;
			const m = typeof modeOrCb === "number" ? modeOrCb : 0;
			asyncWrap(() => accessSync(p, m), fn as (e: Error | null) => void);
		},
		exists: (p: PathLike, cb: (ok: boolean) => void) => queueMicrotask(() => cb(existsSync(p))),
		open: (p: PathLike, flagsOrCb: unknown, modeOrCb?: unknown, cb?: unknown) => {
			const fn = typeof flagsOrCb === "function" ? flagsOrCb : typeof modeOrCb === "function" ? modeOrCb : cb;
			const flags = typeof flagsOrCb === "function" ? "r" : (flagsOrCb as string | number);
			const mode = typeof modeOrCb === "number" ? modeOrCb : 0o666;
			asyncWrap(() => openSync(p, flags, mode), fn as (e: Error | null, fd?: number) => void);
		},
		close: (fd: number, cb?: (e: Error | null) => void) => asyncWrap(() => closeSync(fd), cb),
		read: (fd: number, buf: Uint8Array, off: number, len: number, pos: number | null, cb: (e: Error | null, n?: number, b?: Uint8Array) => void) => {
			queueMicrotask(() => {
				try { cb(null, readSync(fd, buf, off, len, pos), buf); }
				catch (e) { cb(e as Error); }
			});
		},
		readv: (fd: number, bufs: ArrayBufferView[], posOrCb: unknown, cb?: unknown) => {
			const fn = (typeof posOrCb === "function" ? posOrCb : cb) as (e: Error | null, n?: number, b?: ArrayBufferView[]) => void;
			const pos = typeof posOrCb === "number" ? posOrCb : null;
			queueMicrotask(() => {
				try { fn(null, readvSync(fd, bufs, pos), bufs); }
				catch (e) { fn(e as Error); }
			});
		},
		write: (fd: number, data: Uint8Array | string, a?: unknown, b?: unknown, c?: unknown, d?: unknown) => {
			let off: number | null | undefined;
			let len: number | string | undefined;
			let pos: number | null | undefined;
			let fn: ((e: Error | null, n?: number, buf?: Uint8Array | string) => void) | undefined;
			if (typeof a === "function") fn = a as typeof fn;
			else if (typeof b === "function") { off = a as number; fn = b as typeof fn; }
			else if (typeof c === "function") { off = a as number; len = b as number | string; fn = c as typeof fn; }
			else { off = a as number; len = b as number | string; pos = c as number | null; fn = d as typeof fn; }
			queueMicrotask(() => {
				try {
					const n = writeSync(fd, data, off, len, pos);
					fn?.(null, n, data);
				} catch (e) {
					fn?.(e as Error);
				}
			});
		},
		writev: (fd: number, bufs: ArrayBufferView[], posOrCb: unknown, cb?: unknown) => {
			const fn = (typeof posOrCb === "function" ? posOrCb : cb) as (e: Error | null, n?: number, b?: ArrayBufferView[]) => void;
			const pos = typeof posOrCb === "number" ? posOrCb : null;
			queueMicrotask(() => {
				try { fn(null, writevSync(fd, bufs, pos), bufs); }
				catch (e) { fn(e as Error); }
			});
		},
	};
	return fsMod;
}
