// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Zero-dependency universal Node.js `zlib` compatibility module.
// Implements RFC 1951 (DEFLATE/INFLATE), RFC 1950 (zlib), and RFC 1952 (gzip)
// plus Node's Transform / _processChunk interface used by minizlib / tar / npm.

import { KwBuffer } from "./buffer.ts";
import { Transform } from "./stream.ts";

const Z_NO_FLUSH = 0;
const Z_PARTIAL_FLUSH = 1;
const Z_SYNC_FLUSH = 2;
const Z_FULL_FLUSH = 3;
const Z_FINISH = 4;
const Z_BLOCK = 5;

const Z_OK = 0;
const Z_STREAM_END = 1;
const Z_NEED_DICT = 2;
const Z_ERRNO = -1;
const Z_STREAM_ERROR = -2;
const Z_DATA_ERROR = -3;
const Z_MEM_ERROR = -4;
const Z_BUF_ERROR = -5;
const Z_VERSION_ERROR = -6;

const Z_NO_COMPRESSION = 0;
const Z_BEST_SPEED = 1;
const Z_BEST_COMPRESSION = 9;
const Z_DEFAULT_COMPRESSION = -1;

const Z_FILTERED = 1;
const Z_HUFFMAN_ONLY = 2;
const Z_RLE = 3;
const Z_FIXED = 4;
const Z_DEFAULT_STRATEGY = 0;

export const zlibConstants: Record<string, number> = {
	Z_NO_FLUSH, Z_PARTIAL_FLUSH, Z_SYNC_FLUSH, Z_FULL_FLUSH, Z_FINISH, Z_BLOCK,
	Z_OK, Z_STREAM_END, Z_NEED_DICT, Z_ERRNO, Z_STREAM_ERROR, Z_DATA_ERROR, Z_MEM_ERROR, Z_BUF_ERROR, Z_VERSION_ERROR,
	Z_NO_COMPRESSION, Z_BEST_SPEED, Z_BEST_COMPRESSION, Z_DEFAULT_COMPRESSION,
	Z_FILTERED, Z_HUFFMAN_ONLY, Z_RLE, Z_FIXED, Z_DEFAULT_STRATEGY,
	Z_MIN_WINDOWBITS: 8, Z_MAX_WINDOWBITS: 15, Z_DEFAULT_WINDOWBITS: 15,
	Z_MIN_CHUNK: 64, Z_MAX_CHUNK: Infinity, Z_DEFAULT_CHUNK: 16384,
	Z_MIN_MEMLEVEL: 1, Z_MAX_MEMLEVEL: 9, Z_DEFAULT_MEMLEVEL: 8,
	Z_MIN_LEVEL: -1, Z_MAX_LEVEL: 9, Z_DEFAULT_LEVEL: -1,
};

// CRC-32 table (IEEE 802.3)
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
	let c = i;
	for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
	CRC32_TABLE[i] = c >>> 0;
}

function crc32(buf: Uint8Array, start = 0, end = buf.byteLength): number {
	let c = 0xffffffff;
	for (let i = start; i < end; i++) c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function adler32(buf: Uint8Array, start = 0, end = buf.byteLength): number {
	let s1 = 1;
	let s2 = 0;
	let i = start;
	while (i < end) {
		const chunkEnd = Math.min(end, i + 5552);
		for (; i < chunkEnd; i++) {
			s1 += buf[i]!;
			s2 += s1;
		}
		s1 %= 65521;
		s2 %= 65521;
	}
	return ((s2 << 16) | s1) >>> 0;
}

// RFC 1951 Huffman tables
const LEN_BASE = new Uint16Array([
	3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
	35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
]);
const LEN_EXTRA = new Uint8Array([
	0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
	3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);
const DIST_BASE = new Uint16Array([
	1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
	257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);
const DIST_EXTRA = new Uint8Array([
	0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
	7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);
const CL_ORDER = new Uint8Array([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]);

interface HuffTable {
	/** Flat lookup table indexed by reversed bit prefix of width `bits`. Entry = (len << 16) | sym. */
	fast: Int32Array;
	bits: number;
	/** Fallback for codes longer than `bits`: counts, symbols, firstCode, maxLen. */
	counts: Int32Array;
	syms: Int32Array;
	maxLen: number;
}

const BIT_REV_16 = new Uint16Array(65536);
for (let i = 0; i < 65536; i++) {
	let x = i;
	x = ((x & 0xaaaa) >>> 1) | ((x & 0x5555) << 1);
	x = ((x & 0xcccc) >>> 2) | ((x & 0x3333) << 2);
	x = ((x & 0xf0f0) >>> 4) | ((x & 0x0f0f) << 4);
	BIT_REV_16[i] = ((x >>> 8) | ((x & 0xff) << 8)) & 0xffff;
}

function buildHuffman(lengths: Uint8Array, count: number): HuffTable {
	const counts = new Int32Array(16);
	let maxLen = 0;
	for (let i = 0; i < count; i++) {
		const l = lengths[i]!;
		if (l > 0) {
			counts[l] = counts[l]! + 1;
			if (l > maxLen) maxLen = l;
		}
	}
	const offs = new Int32Array(16);
	let sum = 0;
	for (let l = 1; l <= 15; l++) {
		offs[l] = sum;
		sum += counts[l]!;
	}
	const syms = new Int32Array(sum);
	for (let i = 0; i < count; i++) {
		const l = lengths[i]!;
		if (l > 0) {
			syms[offs[l]!] = i;
			offs[l] = offs[l]! + 1;
		}
	}

	const bits = Math.min(maxLen || 1, 10);
	const fastSize = 1 << bits;
	const fast = new Int32Array(fastSize);
	let code = 0;
	let symIdx = 0;
	for (let len = 1; len <= maxLen; len++) {
		const n = counts[len]!;
		if (len <= bits) {
			const step = 1 << len;
			for (let i = 0; i < n; i++) {
				const sym = syms[symIdx++]!;
				const rev = BIT_REV_16[code << (16 - len)]!;
				const entry = (len << 16) | sym;
				for (let f = rev; f < fastSize; f += step) fast[f] = entry;
				code++;
			}
		} else {
			symIdx += n;
			code += n;
		}
		code <<= 1;
	}
	return { fast, bits, counts, syms, maxLen };
}

// Fixed Huffman tables (RFC 1951 section 3.2.6)
const FIXED_LIT_LENS = new Uint8Array(288);
FIXED_LIT_LENS.fill(8, 0, 144);
FIXED_LIT_LENS.fill(9, 144, 256);
FIXED_LIT_LENS.fill(7, 256, 280);
FIXED_LIT_LENS.fill(8, 280, 288);
const FIXED_LIT = buildHuffman(FIXED_LIT_LENS, 288);

const FIXED_DIST_LENS = new Uint8Array(32);
FIXED_DIST_LENS.fill(5);
const FIXED_DIST = buildHuffman(FIXED_DIST_LENS, 32);

function inflateRawBytes(src: Uint8Array, startOff = 0, endOff = src.byteLength): { data: Uint8Array; endPos: number } {
	let pos = startOff;
	let bitBuf = 0;
	let bitLen = 0;

	const fillBits = (need: number) => {
		while (bitLen < need && pos < endOff) {
			bitBuf |= src[pos++]! << bitLen;
			bitLen += 8;
		}
	};
	const readBits = (n: number): number => {
		if (bitLen < n) fillBits(n);
		const v = bitBuf & ((1 << n) - 1);
		bitBuf >>>= n;
		bitLen -= n;
		return v;
	};
	const decodeSlow = (tbl: HuffTable): number => {
		let code = 0;
		let first = 0;
		let idx = 0;
		for (let len = 1; len <= tbl.maxLen; len++) {
			if (bitLen < 1) fillBits(1);
			code = (code << 1) | (bitBuf & 1);
			bitBuf >>>= 1;
			bitLen -= 1;
			const count = tbl.counts[len]!;
			if (code - count < first) return tbl.syms[idx + (code - first)]!;
			idx += count;
			first = (first + count) << 1;
		}
		throw Object.assign(new Error("invalid Huffman code"), { code: "Z_DATA_ERROR", errno: Z_DATA_ERROR });
	};
	const decode = (tbl: HuffTable): number => {
		if (bitLen < tbl.bits) fillBits(16);
		const entry = tbl.fast[bitBuf & ((1 << tbl.bits) - 1)]!;
		if (entry !== 0) {
			const len = entry >>> 16;
			bitBuf >>>= len;
			bitLen -= len;
			return entry & 0xffff;
		}
		return decodeSlow(tbl);
	};

	let cap = Math.max(256, (endOff - startOff) * 4);
	let out = new Uint8Array(cap);
	let outPos = 0;
	const ensure = (extra: number) => {
		if (outPos + extra <= cap) return;
		while (outPos + extra > cap) cap *= 2;
		const next = new Uint8Array(cap);
		next.set(out.subarray(0, outPos));
		out = next;
	};

	let bfinal = 0;
	while (!bfinal) {
		bfinal = readBits(1);
		const btype = readBits(2);
		if (btype === 0) {
			// Align to byte boundary
			const discard = bitLen & 7;
			bitBuf >>>= discard;
			bitLen -= discard;
			// Rewind buffered whole bytes
			pos -= bitLen >>> 3;
			bitBuf = 0;
			bitLen = 0;
			if (pos + 4 > endOff) throw Object.assign(new Error("unexpected end of stored block"), { code: "Z_BUF_ERROR", errno: Z_BUF_ERROR });
			const len = src[pos]! | (src[pos + 1]! << 8);
			const nlen = src[pos + 2]! | (src[pos + 3]! << 8);
			pos += 4;
			if ((len ^ 0xffff) !== nlen) throw Object.assign(new Error("invalid stored block lengths"), { code: "Z_DATA_ERROR", errno: Z_DATA_ERROR });
			if (pos + len > endOff) throw Object.assign(new Error("unexpected end of stored block data"), { code: "Z_BUF_ERROR", errno: Z_BUF_ERROR });
			ensure(len);
			out.set(src.subarray(pos, pos + len), outPos);
			outPos += len;
			pos += len;
		} else if (btype === 1 || btype === 2) {
			let litTbl = FIXED_LIT;
			let distTbl = FIXED_DIST;
			if (btype === 2) {
				const hlit = readBits(5) + 257;
				const hdist = readBits(5) + 1;
				const hclen = readBits(4) + 4;
				const clLens = new Uint8Array(19);
				for (let i = 0; i < hclen; i++) clLens[CL_ORDER[i]!] = readBits(3);
				const clTbl = buildHuffman(clLens, 19);
				const total = hlit + hdist;
				const lens = new Uint8Array(total);
				let idx = 0;
				while (idx < total) {
					const sym = decode(clTbl);
					if (sym < 16) {
						lens[idx++] = sym;
					} else if (sym === 16) {
						const rep = readBits(2) + 3;
						const prev = idx > 0 ? lens[idx - 1]! : 0;
						for (let r = 0; r < rep && idx < total; r++) lens[idx++] = prev;
					} else if (sym === 17) {
						const rep = readBits(3) + 3;
						idx += rep;
					} else if (sym === 18) {
						const rep = readBits(7) + 11;
						idx += rep;
					}
				}
				litTbl = buildHuffman(lens.subarray(0, hlit), hlit);
				distTbl = buildHuffman(lens.subarray(hlit, total), hdist);
			}

			for (;;) {
				const sym = decode(litTbl);
				if (sym < 256) {
					if (outPos >= cap) ensure(256);
					out[outPos++] = sym;
				} else if (sym === 256) {
					break;
				} else {
					const li = sym - 257;
					if (li >= 29) throw Object.assign(new Error("invalid length symbol"), { code: "Z_DATA_ERROR", errno: Z_DATA_ERROR });
					const len = LEN_BASE[li]! + (LEN_EXTRA[li]! ? readBits(LEN_EXTRA[li]!) : 0);
					const di = decode(distTbl);
					if (di >= 30) throw Object.assign(new Error("invalid distance symbol"), { code: "Z_DATA_ERROR", errno: Z_DATA_ERROR });
					const dist = DIST_BASE[di]! + (DIST_EXTRA[di]! ? readBits(DIST_EXTRA[di]!) : 0);
					if (dist > outPos) throw Object.assign(new Error("invalid distance too far back"), { code: "Z_DATA_ERROR", errno: Z_DATA_ERROR });
					ensure(len);
					let from = outPos - dist;
					if (dist >= len) {
						out.copyWithin(outPos, from, from + len);
						outPos += len;
					} else {
						for (let k = 0; k < len; k++) out[outPos++] = out[from++]!;
					}
				}
			}
		} else {
			throw Object.assign(new Error("invalid block type"), { code: "Z_DATA_ERROR", errno: Z_DATA_ERROR });
		}
	}
	// Rewind any unread whole bytes from bit buffer
	const endPos = pos - (bitLen >>> 3);
	return { data: out.subarray(0, outPos), endPos };
}

function gunzipBytes(src: Uint8Array): Uint8Array {
	const parts: Uint8Array[] = [];
	let off = 0;
	while (off < src.byteLength) {
		if (parts.length > 0 && src[off] === 0) break;
		if (off + 10 > src.byteLength || src[off] !== 0x1f || src[off + 1] !== 0x8b || src[off + 2] !== 0x08) {
			throw Object.assign(new Error("incorrect header check"), { code: "Z_DATA_ERROR", errno: Z_DATA_ERROR });
		}
		const flg = src[off + 3]!;
		off += 10;
		if (flg & 0x04) { // FEXTRA
			if (off + 2 > src.byteLength) throw Object.assign(new Error("unexpected end of gzip header"), { code: "Z_BUF_ERROR", errno: Z_BUF_ERROR });
			const xlen = src[off]! | (src[off + 1]! << 8);
			off += 2 + xlen;
		}
		if (flg & 0x08) { // FNAME
			while (off < src.byteLength && src[off] !== 0) off++;
			off++;
		}
		if (flg & 0x10) { // FCOMMENT
			while (off < src.byteLength && src[off] !== 0) off++;
			off++;
		}
		if (flg & 0x02) off += 2; // FHCRC
		const { data, endPos } = inflateRawBytes(src, off, src.byteLength);
		if (endPos + 8 > src.byteLength) throw Object.assign(new Error("unexpected end of gzip trailer"), { code: "Z_BUF_ERROR", errno: Z_BUF_ERROR });
		const expectCrc = (src[endPos]! | (src[endPos + 1]! << 8) | (src[endPos + 2]! << 16) | (src[endPos + 3]! << 24)) >>> 0;
		const actualCrc = crc32(data);
		if (expectCrc !== actualCrc) throw Object.assign(new Error("incorrect data check"), { code: "Z_DATA_ERROR", errno: Z_DATA_ERROR });
		parts.push(data);
		off = endPos + 8;
	}
	if (parts.length === 1) return parts[0]!;
	return concatBytes(parts);
}

function inflateZlibBytes(src: Uint8Array): Uint8Array {
	if (src.byteLength < 6) throw Object.assign(new Error("unexpected end of zlib stream"), { code: "Z_BUF_ERROR", errno: Z_BUF_ERROR });
	const cmf = src[0]!;
	const flg = src[1]!;
	if ((cmf & 0x0f) !== 8 || ((cmf * 256 + flg) % 31) !== 0) {
		throw Object.assign(new Error("incorrect header check"), { code: "Z_DATA_ERROR", errno: Z_DATA_ERROR });
	}
	let off = 2;
	if (flg & 0x20) off += 4; // FDICT
	const { data } = inflateRawBytes(src, off, src.byteLength - 4);
	return data;
}

function unzipBytes(src: Uint8Array): Uint8Array {
	if (src.byteLength >= 2 && src[0] === 0x1f && src[1] === 0x8b) return gunzipBytes(src);
	return inflateZlibBytes(src);
}

// Stored-block DEFLATE (fast, exact RFC 1951 compliant, zero dependencies)
function deflateRawBytes(src: Uint8Array): Uint8Array {
	const maxBlock = 65535;
	const numBlocks = Math.max(1, Math.ceil(src.byteLength / maxBlock));
	const out = new Uint8Array(src.byteLength + numBlocks * 5);
	let srcPos = 0;
	let outPos = 0;
	for (let b = 0; b < numBlocks; b++) {
		const isLast = b === numBlocks - 1;
		const len = Math.min(maxBlock, src.byteLength - srcPos);
		const nlen = len ^ 0xffff;
		out[outPos++] = isLast ? 1 : 0;
		out[outPos++] = len & 0xff;
		out[outPos++] = (len >>> 8) & 0xff;
		out[outPos++] = nlen & 0xff;
		out[outPos++] = (nlen >>> 8) & 0xff;
		if (len > 0) {
			out.set(src.subarray(srcPos, srcPos + len), outPos);
			srcPos += len;
			outPos += len;
		}
	}
	return out.subarray(0, outPos);
}

function gzipBytes(src: Uint8Array): Uint8Array {
	const body = deflateRawBytes(src);
	const out = new Uint8Array(10 + body.byteLength + 8);
	out[0] = 0x1f; out[1] = 0x8b; out[2] = 0x08; out[3] = 0x00;
	out[8] = 0x00; out[9] = 0xff;
	out.set(body, 10);
	const c = crc32(src);
	const t = 10 + body.byteLength;
	out[t] = c & 0xff; out[t + 1] = (c >>> 8) & 0xff; out[t + 2] = (c >>> 16) & 0xff; out[t + 3] = (c >>> 24) & 0xff;
	const sz = src.byteLength >>> 0;
	out[t + 4] = sz & 0xff; out[t + 5] = (sz >>> 8) & 0xff; out[t + 6] = (sz >>> 16) & 0xff; out[t + 7] = (sz >>> 24) & 0xff;
	return out;
}

function deflateZlibBytes(src: Uint8Array): Uint8Array {
	const body = deflateRawBytes(src);
	const out = new Uint8Array(2 + body.byteLength + 4);
	out[0] = 0x78; out[1] = 0x01;
	out.set(body, 2);
	const a = adler32(src);
	const t = 2 + body.byteLength;
	out[t] = (a >>> 24) & 0xff; out[t + 1] = (a >>> 16) & 0xff; out[t + 2] = (a >>> 8) & 0xff; out[t + 3] = a & 0xff;
	return out;
}

type ZlibMode = "gunzip" | "gzip" | "inflate" | "deflate" | "inflateRaw" | "deflateRaw" | "unzip";

function runZlibMode(mode: ZlibMode, input: Uint8Array): KwBuffer {
	switch (mode) {
		case "gunzip": return KwBuffer.from(gunzipBytes(input));
		case "gzip": return KwBuffer.from(gzipBytes(input));
		case "inflate": return KwBuffer.from(inflateZlibBytes(input));
		case "deflate": return KwBuffer.from(deflateZlibBytes(input));
		case "inflateRaw": return KwBuffer.from(inflateRawBytes(input).data);
		case "deflateRaw": return KwBuffer.from(deflateRawBytes(input));
		case "unzip": return KwBuffer.from(unzipBytes(input));
	}
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
	if (chunks.length === 0) return new Uint8Array(0);
	if (chunks.length === 1) return chunks[0]!;
	let total = 0;
	for (const c of chunks) total += c.byteLength;
	const out = new Uint8Array(total);
	let off = 0;
	for (const c of chunks) {
		out.set(c, off);
		off += c.byteLength;
	}
	return out;
}

class ZlibTransform extends Transform {
	#mode: ZlibMode;
	#chunks: Uint8Array[] = [];
	#flushed = false;
	_handle: { close(): void } | null;
	bytesWritten = 0;

	constructor(mode: ZlibMode, _opts?: Record<string, unknown>) {
		super({
			transform: (chunk, _enc, cb) => {
				const b = typeof chunk === "string" ? KwBuffer.from(chunk) : chunk;
				if (b.byteLength > 0) {
					this.#chunks.push(new Uint8Array(b.buffer, b.byteOffset, b.byteLength).slice());
					this.bytesWritten += b.byteLength;
				}
				cb();
			},
			flush: (cb) => {
				try {
					if (this.#chunks.length > 0 || !this.#flushed) {
						const all = concatBytes(this.#chunks);
						this.#chunks = [];
						this.#flushed = true;
						if (all.byteLength > 0 || this.#mode === "gzip" || this.#mode === "deflate" || this.#mode === "deflateRaw") {
							this.push(runZlibMode(this.#mode, all));
						}
					}
					cb();
				} catch (e) {
					cb(e as Error);
				}
			},
		});
		this.#mode = mode;
		this._handle = { close: () => { this._handle = null; } };
	}

	_processChunk(chunk: Uint8Array | string, flushFlag: number): KwBuffer {
		const b = typeof chunk === "string" ? KwBuffer.from(chunk) : chunk;
		if (b && b.byteLength > 0) {
			this.#chunks.push(new Uint8Array(b.buffer, b.byteOffset, b.byteLength).slice());
			this.bytesWritten += b.byteLength;
		}
		if (flushFlag === Z_FINISH) {
			if (this.#flushed && this.#chunks.length === 0) return KwBuffer.alloc(0);
			const all = concatBytes(this.#chunks);
			this.#chunks = [];
			this.#flushed = true;
			if (all.byteLength === 0 && (this.#mode === "gunzip" || this.#mode === "inflate" || this.#mode === "inflateRaw" || this.#mode === "unzip")) {
				return KwBuffer.alloc(0);
			}
			const res = runZlibMode(this.#mode, all);
			// Node's _processChunk calls Buffer.concat([res]) so minizlib can intercept Buffer.concat
			return KwBuffer.concat([res]);
		}
		return KwBuffer.alloc(0);
	}

	flush(_kind?: number | (() => void), cb?: () => void): void {
		const fn = typeof _kind === "function" ? _kind : cb;
		if (fn) queueMicrotask(fn);
	}

	reset(): void {
		this.#chunks = [];
		this.#flushed = false;
	}

	close(cb?: () => void): void {
		this._handle = null;
		this.emit("close");
		if (cb) queueMicrotask(cb);
	}

	params(_level: number, _strategy: number, cb?: () => void): void {
		if (cb) queueMicrotask(cb);
	}
}

export function createZlibModule(): Record<string, unknown> {
	const makeClass = (mode: ZlibMode) => class extends ZlibTransform {
		constructor(opts?: Record<string, unknown>) { super(mode, opts); }
	};
	const Gunzip = makeClass("gunzip");
	const Gzip = makeClass("gzip");
	const Inflate = makeClass("inflate");
	const Deflate = makeClass("deflate");
	const InflateRaw = makeClass("inflateRaw");
	const DeflateRaw = makeClass("deflateRaw");
	const Unzip = makeClass("unzip");

	const toBytes = (buf: string | Uint8Array): Uint8Array => (typeof buf === "string" ? KwBuffer.from(buf) : buf);
	const makeSync = (mode: ZlibMode) => (buf: string | Uint8Array) => runZlibMode(mode, toBytes(buf));
	const makeAsync = (mode: ZlibMode) => (buf: string | Uint8Array, optsOrCb: unknown, maybeCb?: (e: Error | null, res?: KwBuffer) => void) => {
		const cb = (typeof optsOrCb === "function" ? optsOrCb : maybeCb) as (e: Error | null, res?: KwBuffer) => void;
		queueMicrotask(() => {
			try { cb(null, runZlibMode(mode, toBytes(buf))); }
			catch (e) { cb(e as Error); }
		});
	};

	return {
		constants: zlibConstants,
		...zlibConstants,
		Gunzip, Gzip, Inflate, Deflate, InflateRaw, DeflateRaw, Unzip,
		createGunzip: (opts?: Record<string, unknown>) => new Gunzip(opts),
		createGzip: (opts?: Record<string, unknown>) => new Gzip(opts),
		createInflate: (opts?: Record<string, unknown>) => new Inflate(opts),
		createDeflate: (opts?: Record<string, unknown>) => new Deflate(opts),
		createInflateRaw: (opts?: Record<string, unknown>) => new InflateRaw(opts),
		createDeflateRaw: (opts?: Record<string, unknown>) => new DeflateRaw(opts),
		createUnzip: (opts?: Record<string, unknown>) => new Unzip(opts),
		gunzipSync: makeSync("gunzip"),
		gzipSync: makeSync("gzip"),
		inflateSync: makeSync("inflate"),
		deflateSync: makeSync("deflate"),
		inflateRawSync: makeSync("inflateRaw"),
		deflateRawSync: makeSync("deflateRaw"),
		unzipSync: makeSync("unzip"),
		gunzip: makeAsync("gunzip"),
		gzip: makeAsync("gzip"),
		inflate: makeAsync("inflate"),
		deflate: makeAsync("deflate"),
		inflateRaw: makeAsync("inflateRaw"),
		deflateRaw: makeAsync("deflateRaw"),
		unzip: makeAsync("unzip"),
		crc32: (data: string | Uint8Array, value?: number) => {
			const b = toBytes(data);
			if (value === undefined) return crc32(b);
			let c = (value ^ 0xffffffff) >>> 0;
			for (let i = 0; i < b.byteLength; i++) c = CRC32_TABLE[(c ^ b[i]!) & 0xff]! ^ (c >>> 8);
			return (c ^ 0xffffffff) >>> 0;
		},
	};
}
