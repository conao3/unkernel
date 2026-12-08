// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Zero-dependency universal Node.js built-in modules (process, console, os,
// util, url, assert, crypto, timers, tty, vm, child_process, etc.). Universal.

import type { NodeStartInfo } from "../node-protocol.ts";
import { hostClockNs } from "../wasi-program.ts";
import { KwBuffer } from "./buffer.ts";
import { EventEmitter } from "./events.ts";
import type { PathModule } from "./path.ts";
import type { GuestRpc } from "./rpc.ts";
import { Readable, Writable } from "./stream.ts";

const utf8e = new TextEncoder();
const utf8d = new TextDecoder();

export class ProcessExit extends Error {
	readonly code: number;
	constructor(code: number) {
		super(`process.exit(${code})`);
		this.code = code;
	}
}

export class FallbackRequest extends Error {
	readonly reason: string;
	constructor(reason: string) {
		super(`fallback: ${reason}`);
		this.reason = reason;
	}
}

// Pure-JS SHA-256 for synchronous crypto.createHash("sha256") in browsers & workers.
const SHA256_K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256(data: Uint8Array): KwBuffer {
	const len = data.byteLength;
	const bitLen = BigInt(len) * 8n;
	const padLen = ((len + 9 + 63) & ~63);
	const buf = new Uint8Array(padLen);
	buf.set(data);
	buf[len] = 0x80;
	const dv = new DataView(buf.buffer);
	dv.setBigUint64(padLen - 8, bitLen, false);
	let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
	let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
	const w = new Uint32Array(64);
	for (let off = 0; off < padLen; off += 64) {
		for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
		for (let i = 16; i < 64; i++) {
			const s0 = ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^ ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^ (w[i - 15]! >>> 3);
			const s1 = ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^ ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^ (w[i - 2]! >>> 10);
			w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
		}
		let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
		for (let i = 0; i < 64; i++) {
			const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
			const ch = (e & f) ^ (~e & g);
			const t1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
			const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const t2 = (S0 + maj) >>> 0;
			h = g; g = f; f = e; e = (d + t1) >>> 0;
			d = c; c = b; b = a; a = (t1 + t2) >>> 0;
		}
		h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
		h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
	}
	const out = new KwBuffer(32);
	const odv = new DataView(out.buffer);
	odv.setUint32(0, h0, false); odv.setUint32(4, h1, false); odv.setUint32(8, h2, false); odv.setUint32(12, h3, false);
	odv.setUint32(16, h4, false); odv.setUint32(20, h5, false); odv.setUint32(24, h6, false); odv.setUint32(28, h7, false);
	return out;
}

// Pure-JS MD5 for synchronous crypto.createHash("md5") (used by ESLint cache/keys).
const MD5_S = [
	7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
	5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
	4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
	6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const MD5_K = Uint32Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0);

function md5(data: Uint8Array): KwBuffer {
	const len = data.byteLength;
	const padLen = ((len + 9 + 63) & ~63);
	const buf = new Uint8Array(padLen);
	buf.set(data);
	buf[len] = 0x80;
	const dv = new DataView(buf.buffer);
	dv.setBigUint64(padLen - 8, BigInt(len) * 8n, true);
	let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
	const m = new Uint32Array(16);
	for (let off = 0; off < padLen; off += 64) {
		for (let i = 0; i < 16; i++) m[i] = dv.getUint32(off + i * 4, true);
		let A = a0, B = b0, C = c0, D = d0;
		for (let i = 0; i < 64; i++) {
			let F: number, g: number;
			if (i < 16) { F = (B & C) | (~B & D); g = i; }
			else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) & 15; }
			else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) & 15; }
			else { F = C ^ (B | ~D); g = (7 * i) & 15; }
			F = (F + A + MD5_K[i]! + m[g]!) >>> 0;
			A = D; D = C; C = B;
			const s = MD5_S[i]!;
			B = (B + ((F << s) | (F >>> (32 - s)))) >>> 0;
		}
		a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
	}
	const out = new KwBuffer(16);
	const odv = new DataView(out.buffer);
	odv.setUint32(0, a0, true); odv.setUint32(4, b0, true); odv.setUint32(8, c0, true); odv.setUint32(12, d0, true);
	return out;
}

// Pure-JS SHA-1.
function sha1(data: Uint8Array): KwBuffer {
	const len = data.byteLength;
	const padLen = ((len + 9 + 63) & ~63);
	const buf = new Uint8Array(padLen);
	buf.set(data);
	buf[len] = 0x80;
	const dv = new DataView(buf.buffer);
	dv.setBigUint64(padLen - 8, BigInt(len) * 8n, false);
	let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
	const w = new Uint32Array(80);
	for (let off = 0; off < padLen; off += 64) {
		for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
		for (let i = 16; i < 80; i++) {
			const v = w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!;
			w[i] = ((v << 1) | (v >>> 31)) >>> 0;
		}
		let a = h0, b = h1, c = h2, d = h3, e = h4;
		for (let i = 0; i < 80; i++) {
			let f: number, k: number;
			if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
			else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
			else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
			else { f = b ^ c ^ d; k = 0xca62c1d6; }
			const t = ((((a << 5) | (a >>> 27)) >>> 0) + f + e + k + w[i]!) >>> 0;
			e = d; d = c; c = ((b << 30) | (b >>> 2)) >>> 0; b = a; a = t;
		}
		h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0;
	}
	const out = new KwBuffer(20);
	const odv = new DataView(out.buffer);
	odv.setUint32(0, h0, false); odv.setUint32(4, h1, false); odv.setUint32(8, h2, false); odv.setUint32(12, h3, false); odv.setUint32(16, h4, false);
	return out;
}

// Pure-JS SHA-512 / SHA-384 using 32-bit hi/lo pairs (fast in V8, zero BigInt allocations).
const SHA512_K_HI = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
	0xca273ece, 0xd186b8c7, 0xeada7dd6, 0xf57d4f7f, 0x06f067aa, 0x0a637dc5, 0x113f9804, 0x1b710b35,
	0x28db77f5, 0x32caab7b, 0x3c9ebe0a, 0x431d67c4, 0x4cc5d4be, 0x597f299c, 0x5fcb6fab, 0x6c44198c,
]);
const SHA512_K_LO = new Uint32Array([
	0xd728ae22, 0x23ef65cd, 0xec4d3b2f, 0x8189dbbc, 0xf348b538, 0xb605d019, 0xaf194f9b, 0xda6d8118,
	0xa3030242, 0x45706fbe, 0x4ee4b28c, 0xd5ffb4e2, 0xf27b896f, 0x3b1696b1, 0x25c71235, 0xcf692694,
	0x9ef14ad2, 0x384f25e3, 0x8b8cd5b5, 0x77ac9c65, 0x592b0275, 0x6ea6e483, 0xbd41fbd4, 0x831153b5,
	0xee66dfab, 0x2db43210, 0x98fb213f, 0xbeef0ee4, 0x3da88fc2, 0x930aa725, 0xe003826f, 0x0a0e6e70,
	0x46d22ffc, 0x5c26c926, 0x5ac42aed, 0x9d95b3df, 0x8baf63de, 0x3c77b2a8, 0x47edaee6, 0x1482353b,
	0x4cf10364, 0xbc423001, 0xd0f89791, 0x0654be30, 0xd6ef5218, 0x5565a910, 0x5771202a, 0x32bbd1b8,
	0xb8d2d0c8, 0x5141ab53, 0xdf8eeb99, 0xe19b48a8, 0xc5c95a63, 0xe3418acb, 0x7763e373, 0xd6b2b8a3,
	0x5defb2fc, 0x43172f60, 0xa1f0ab72, 0x1a6439ec, 0x23631e28, 0xde82bde9, 0xb2c67915, 0xe372532b,
	0xea26619c, 0x21c0c207, 0xcde0eb1e, 0xee6ed178, 0x72176fba, 0xa2c898a6, 0xbef90dae, 0x131c471b,
	0x23047d84, 0x40c72493, 0x15c9bebc, 0x9c100d4c, 0xcb3e42b6, 0xfc657e2a, 0x3ad6faec, 0x4a475817,
]);

function sha512Core(data: Uint8Array, is384: boolean): KwBuffer {
	const len = data.byteLength;
	const padLen = ((len + 17 + 127) & ~127);
	const buf = new Uint8Array(padLen);
	buf.set(data);
	buf[len] = 0x80;
	const dv = new DataView(buf.buffer);
	// 128-bit bit length in big-endian (JS arrays are < 2^53)
	dv.setUint32(padLen - 8, Math.floor((len * 8) / 0x100000000) >>> 0, false);
	dv.setUint32(padLen - 4, (len * 8) >>> 0, false);

	let h0h = is384 ? 0xcbbb9d5d : 0x6a09e667, h0l = is384 ? 0xc1059ed8 : 0xf3bcc908;
	let h1h = is384 ? 0x629a292a : 0xbb67ae85, h1l = is384 ? 0x367cd507 : 0x84caa73b;
	let h2h = is384 ? 0x9159015a : 0x3c6ef372, h2l = is384 ? 0x3070dd17 : 0xfe94f82b;
	let h3h = is384 ? 0x152fecd8 : 0xa54ff53a, h3l = is384 ? 0xf70e5939 : 0x5f1d36f1;
	let h4h = is384 ? 0x67332667 : 0x510e527f, h4l = is384 ? 0xffc00b31 : 0xade682d1;
	let h5h = is384 ? 0x8eb44a87 : 0x9b05688c, h5l = is384 ? 0x68581511 : 0x2b3e6c1f;
	let h6h = is384 ? 0xdb0c2e0d : 0x1f83d9ab, h6l = is384 ? 0x64f98fa7 : 0xfb41bd6b;
	let h7h = is384 ? 0x47b5481d : 0x5be0cd19, h7l = is384 ? 0xbefa4fa4 : 0x137e2179;

	const wh = new Uint32Array(80);
	const wl = new Uint32Array(80);
	for (let off = 0; off < padLen; off += 128) {
		for (let i = 0; i < 16; i++) {
			wh[i] = dv.getUint32(off + i * 8, false);
			wl[i] = dv.getUint32(off + i * 8 + 4, false);
		}
		for (let i = 16; i < 80; i++) {
			const xh = wh[i - 15]!, xl = wl[i - 15]!;
			const s0h = ((xh >>> 1) | (xl << 31)) ^ ((xh >>> 8) | (xl << 24)) ^ (xh >>> 7);
			const s0l = ((xl >>> 1) | (xh << 31)) ^ ((xl >>> 8) | (xh << 24)) ^ ((xl >>> 7) | (xh << 25));
			const yh = wh[i - 2]!, yl = wl[i - 2]!;
			const s1h = ((yh >>> 19) | (yl << 13)) ^ ((yl >>> 29) | (yh << 3)) ^ (yh >>> 6);
			const s1l = ((yl >>> 19) | (yh << 13)) ^ ((yh >>> 29) | (yl << 3)) ^ ((yl >>> 6) | (yh << 26));
			const l1 = (wl[i - 16]! >>> 0) + (s0l >>> 0);
			const l2 = (l1 >>> 0) + (wl[i - 7]! >>> 0);
			const l3 = (l2 >>> 0) + (s1l >>> 0);
			const carry = (l1 > 0xffffffff ? 1 : 0) + (l2 > 0xffffffff ? 1 : 0) + (l3 > 0xffffffff ? 1 : 0);
			wl[i] = l3 >>> 0;
			wh[i] = (wh[i - 16]! + s0h + wh[i - 7]! + s1h + carry) >>> 0;
		}
		let ah = h0h, al = h0l, bh = h1h, bl = h1l, ch = h2h, cl = h2l, dh = h3h, dl = h3l;
		let eh = h4h, el = h4l, fh = h5h, fl = h5l, gh = h6h, gl = h6l, hh = h7h, hl = h7l;
		for (let i = 0; i < 80; i++) {
			const S1h = ((eh >>> 14) | (el << 18)) ^ ((eh >>> 18) | (el << 14)) ^ ((el >>> 9) | (eh << 23));
			const S1l = ((el >>> 14) | (eh << 18)) ^ ((el >>> 18) | (eh << 14)) ^ ((eh >>> 9) | (el << 23));
			const chh = (eh & fh) ^ (~eh & gh);
			const chl = (el & fl) ^ (~el & gl);
			const t1l_a = (hl >>> 0) + (S1l >>> 0);
			const t1l_b = (t1l_a >>> 0) + (chl >>> 0);
			const t1l_c = (t1l_b >>> 0) + (SHA512_K_LO[i]! >>> 0);
			const t1l_d = (t1l_c >>> 0) + (wl[i]! >>> 0);
			const c1 = (t1l_a > 0xffffffff ? 1 : 0) + (t1l_b > 0xffffffff ? 1 : 0) + (t1l_c > 0xffffffff ? 1 : 0) + (t1l_d > 0xffffffff ? 1 : 0);
			const t1l = t1l_d >>> 0;
			const t1h = (hh + S1h + chh + SHA512_K_HI[i]! + wh[i]! + c1) >>> 0;

			const S0h = ((ah >>> 28) | (al << 4)) ^ ((al >>> 2) | (ah << 30)) ^ ((al >>> 7) | (ah << 25));
			const S0l = ((al >>> 28) | (ah << 4)) ^ ((ah >>> 2) | (al << 30)) ^ ((ah >>> 7) | (al << 25));
			const majh = (ah & bh) ^ (ah & ch) ^ (bh & ch);
			const majl = (al & bl) ^ (al & cl) ^ (bl & cl);
			const t2l_a = (S0l >>> 0) + (majl >>> 0);
			const t2l = t2l_a >>> 0;
			const t2h = (S0h + majh + (t2l_a > 0xffffffff ? 1 : 0)) >>> 0;

			hh = gh; hl = gl; gh = fh; gl = fl; fh = eh; fl = el;
			const el_a = (dl >>> 0) + t1l;
			el = el_a >>> 0;
			eh = (dh + t1h + (el_a > 0xffffffff ? 1 : 0)) >>> 0;
			dh = ch; dl = cl; ch = bh; cl = bl; bh = ah; bl = al;
			const al_a = t1l + t2l;
			al = al_a >>> 0;
			ah = (t1h + t2h + (al_a > 0xffffffff ? 1 : 0)) >>> 0;
		}
		const add64 = (xh: number, xl: number, yh: number, yl: number): [number, number] => {
			const lo = (xl >>> 0) + (yl >>> 0);
			return [(xh + yh + (lo > 0xffffffff ? 1 : 0)) >>> 0, lo >>> 0];
		};
		[h0h, h0l] = add64(h0h, h0l, ah, al); [h1h, h1l] = add64(h1h, h1l, bh, bl);
		[h2h, h2l] = add64(h2h, h2l, ch, cl); [h3h, h3l] = add64(h3h, h3l, dh, dl);
		[h4h, h4l] = add64(h4h, h4l, eh, el); [h5h, h5l] = add64(h5h, h5l, fh, fl);
		[h6h, h6l] = add64(h6h, h6l, gh, gl); [h7h, h7l] = add64(h7h, h7l, hh, hl);
	}
	const outLen = is384 ? 48 : 64;
	const out = new KwBuffer(outLen);
	const odv = new DataView(out.buffer);
	odv.setUint32(0, h0h, false); odv.setUint32(4, h0l, false);
	odv.setUint32(8, h1h, false); odv.setUint32(12, h1l, false);
	odv.setUint32(16, h2h, false); odv.setUint32(20, h2l, false);
	odv.setUint32(24, h3h, false); odv.setUint32(28, h3l, false);
	odv.setUint32(32, h4h, false); odv.setUint32(36, h4l, false);
	odv.setUint32(40, h5h, false); odv.setUint32(44, h5l, false);
	if (!is384) {
		odv.setUint32(48, h6h, false); odv.setUint32(52, h6l, false);
		odv.setUint32(56, h7h, false); odv.setUint32(60, h7l, false);
	}
	return out;
}

export function formatArgs(...args: unknown[]): string {
	if (!args.length) return "";
	let i = 0;
	let out = "";
	if (typeof args[0] === "string") {
		const fmt = args[0];
		i = 1;
		out = fmt.replace(/%[sdifjoO%]/g, (m) => {
			if (m === "%%") return "%";
			if (i >= args.length) return m;
			const v = args[i++];
			if (m === "%s") return String(v);
			if (m === "%d" || m === "%i") return String(Number(v));
			if (m === "%f") return String(Number(v));
			if (m === "%j") { try { return JSON.stringify(v); } catch { return "[Circular]"; } }
			return inspectValue(v);
		});
	} else {
		out = inspectValue(args[i++]);
	}
	while (i < args.length) out += " " + inspectValue(args[i++]);
	return out;
}

export function inspectValue(v: unknown, depth = 2): string {
	if (v === null) return "null";
	if (v === undefined) return "undefined";
	if (typeof v === "string") return depth < 2 ? JSON.stringify(v) : v;
	if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
	if (typeof v === "symbol") return v.toString();
	if (typeof v === "function") return `[Function: ${v.name || "(anonymous)"}]`;
	if (v instanceof Error) return v.stack || `${v.name}: ${v.message}`;
	if (v instanceof RegExp || v instanceof Date) return v.toString();
	if (v instanceof Uint8Array) return `<Buffer ${Array.from(v.subarray(0, 20), (b) => b.toString(16).padStart(2, "0")).join(" ")}>`;
	if (depth <= 0) return Array.isArray(v) ? "[Array]" : "[Object]";
	if (Array.isArray(v)) return `[ ${v.map((x) => inspectValue(x, depth - 1)).join(", ")} ]`;
	const keys = Object.keys(v as Record<string, unknown>);
	if (!keys.length) return "{}";
	return `{ ${keys.slice(0, 30).map((k) => `${k}: ${inspectValue((v as Record<string, unknown>)[k], depth - 1)}`).join(", ")} }`;
}

export interface ProcessHandle extends EventEmitter {
	argv: string[];
	argv0: string;
	execArgv: string[];
	execPath: string;
	env: Record<string, string>;
	pid: number;
	ppid: number;
	platform: string;
	arch: string;
	version: string;
	versions: Record<string, string>;
	release: Record<string, string>;
	exitCode: number | undefined;
	stdin: Readable & { isTTY: boolean; fd: number; setRawMode?: (m: boolean) => unknown };
	stdout: Writable & { isTTY: boolean; fd: number; columns: number; rows: number; hasColors: () => boolean; getColorDepth: () => number };
	stderr: Writable & { isTTY: boolean; fd: number; columns: number; rows: number; hasColors: () => boolean; getColorDepth: () => number };
	cwd(): string;
	chdir(dir: string): void;
	exit(code?: number): never;
	nextTick(fn: (...a: unknown[]) => void, ...args: unknown[]): void;
	hrtime: ((prev?: [number, number]) => [number, number]) & { bigint: () => bigint };
	uptime(): number;
	umask(mask?: number): number;
	getuid(): number;
	getgid(): number;
	geteuid(): number;
	getegid(): number;
	memoryUsage(): Record<string, number>;
	cpuUsage(): { user: number; system: number };
	emitWarning(w: string | Error): void;
	setUncaughtExceptionCaptureCallback(fn: ((e: Error) => void) | null): void;
	getBuiltinModule?(id: string): unknown;
}

export function createProcess(
	info: NodeStartInfo,
	rpc: GuestRpc,
	argv: string[],
	execArgv: string[],
	onExitCode: (code: number) => boolean,
): ProcessHandle {
	let cwd = info.cwd;
	let curUmask = info.umask;
	const startTimeMs = performance.now();
	const env: Record<string, string> = {};
	for (const kv of info.env) {
		const eq = kv.indexOf("=");
		if (eq > 0) env[kv.slice(0, eq)] = kv.slice(eq + 1);
	}

	const makeOut = (fd: number, ttyBit: number) => {
		const isTTY = !!(info.ttys & ttyBit);
		const w = new Writable({
			write(chunk, enc, cb) {
				try {
					const bytes = typeof chunk === "string" ? KwBuffer.from(chunk, enc) : chunk;
					if (bytes.byteLength) rpc.write(fd, bytes);
					cb();
				} catch (e) {
					cb(e as Error);
				}
			},
		}) as Writable & { isTTY: boolean; fd: number; columns: number; rows: number; hasColors: () => boolean; getColorDepth: () => number };
		w.isTTY = isTTY;
		w.fd = fd;
		w.columns = info.cols || 80;
		w.rows = info.rows || 24;
		w.hasColors = () => isTTY;
		w.getColorDepth = () => (isTTY ? 8 : 1);
		return w;
	};

	const stdin = new Readable({
		read(size) {
			try {
				const chunk = rpc.read(0, size || 16384);
				if (!chunk.byteLength) stdin.push(null);
				else stdin.push(KwBuffer.from(chunk));
			} catch {
				stdin.push(null);
			}
		},
	}) as Readable & { isTTY: boolean; fd: number; setRawMode?: (m: boolean) => unknown };
	stdin.isTTY = !!(info.ttys & 1);
	stdin.fd = 0;
	stdin.setRawMode = () => stdin;

	const stdout = makeOut(1, 2);
	const stderr = makeOut(2, 4);

	const hrtime = Object.assign(
		(prev?: [number, number]): [number, number] => {
			const ns = hostClockNs() + info.monoOffsetNs;
			let sec = Number(ns / 1000000000n);
			let rem = Number(ns % 1000000000n);
			if (prev) {
				sec -= prev[0];
				rem -= prev[1];
				if (rem < 0) { sec -= 1; rem += 1e9; }
			}
			return [sec, rem];
		},
		{ bigint: () => hostClockNs() + info.monoOffsetNs },
	);

	const proc = new EventEmitter() as ProcessHandle;
	proc.argv = argv;
	proc.argv0 = info.argv[0] ?? "node";
	proc.execArgv = execArgv;
	proc.execPath = info.execPath;
	proc.env = env;
	proc.pid = info.pid;
	proc.ppid = info.ppid;
	proc.platform = "linux";
	proc.arch = "arm64";
	proc.version = "v22.21.1";
	proc.versions = { node: "22.21.1", v8: "12.4.254.21", modules: "127", uv: "1.49.2", zlib: "1.3.0.1", openssl: "3.0.15" };
	proc.release = { name: "node", lts: "Jod" };
	proc.exitCode = undefined;
	proc.stdin = stdin;
	proc.stdout = stdout;
	proc.stderr = stderr;
	proc.cwd = () => cwd;
	proc.chdir = (dir: string) => { cwd = rpc.chdir(dir); };
	proc.exit = (code?: number): never => {
		const c = code !== undefined ? code : (proc.exitCode ?? 0);
		if (onExitCode(c)) throw new ProcessExit(c);
		return undefined as never;
	};
	proc.nextTick = (fn: (...a: unknown[]) => void, ...args: unknown[]) => {
		queueMicrotask(() => fn(...args));
	};
	proc.hrtime = hrtime;
	proc.uptime = () => (performance.now() - startTimeMs) / 1000;
	proc.umask = (mask?: number) => {
		const prev = curUmask;
		if (mask !== undefined) curUmask = mask;
		return prev;
	};
	proc.getuid = () => info.uid;
	proc.getgid = () => info.gid;
	proc.geteuid = () => info.uid;
	proc.getegid = () => info.gid;
	proc.memoryUsage = () => ({ rss: 32 << 20, heapTotal: 16 << 20, heapUsed: 8 << 20, external: 0, arrayBuffers: 0 });
	proc.cpuUsage = () => ({ user: 0, system: 0 });
	proc.emitWarning = (w: string | Error) => {
		if (env.NODE_NO_WARNINGS === "1") return;
		const msg = typeof w === "string" ? w : w.message;
		stderr.write(`(node:${info.pid}) Warning: ${msg}\n`);
	};
	proc.setUncaughtExceptionCaptureCallback = () => {};
	return proc;
}

export function createConsole(proc: ProcessHandle): Record<string, unknown> {
	const writeOut = (...args: unknown[]) => proc.stdout.write(formatArgs(...args) + "\n");
	const writeErr = (...args: unknown[]) => proc.stderr.write(formatArgs(...args) + "\n");
	const timers = new Map<string, number>();
	return {
		log: writeOut,
		info: writeOut,
		debug: writeOut,
		warn: writeErr,
		error: writeErr,
		dir: (obj: unknown) => proc.stdout.write(inspectValue(obj, 4) + "\n"),
		trace: (...args: unknown[]) => writeErr("Trace:", formatArgs(...args), new Error().stack ?? ""),
		assert: (cond: unknown, ...args: unknown[]) => { if (!cond) writeErr("Assertion failed:", ...args); },
		time: (label = "default") => timers.set(label, performance.now()),
		timeEnd: (label = "default") => {
			const t = timers.get(label);
			timers.delete(label);
			if (t !== undefined) writeOut(`${label}: ${(performance.now() - t).toFixed(3)}ms`);
		},
		clear: () => {},
		Console: class Console {
			#out: Writable;
			#err: Writable;
			constructor(out: Writable, err?: Writable) { this.#out = out; this.#err = err ?? out; }
			log(...a: unknown[]) { this.#out.write(formatArgs(...a) + "\n"); }
			info(...a: unknown[]) { this.#out.write(formatArgs(...a) + "\n"); }
			warn(...a: unknown[]) { this.#err.write(formatArgs(...a) + "\n"); }
			error(...a: unknown[]) { this.#err.write(formatArgs(...a) + "\n"); }
		},
	};
}

export function createExtraBuiltins(
	proc: ProcessHandle,
	rpc: GuestRpc,
	pathMod: PathModule,
): Record<string, Record<string, unknown>> {
	const osMod: Record<string, unknown> = {
		EOL: "\n",
		arch: () => "arm64",
		platform: () => "linux",
		type: () => "Linux",
		release: () => "7.3.8",
		hostname: () => "unkernel",
		homedir: () => proc.env.HOME || "/root",
		tmpdir: () => proc.env.TMPDIR || "/tmp",
		endianness: () => "LE",
		cpus: () => [{ model: "unkernel-host", speed: 2400, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }],
		availableParallelism: () => 1,
		totalmem: () => 2 * 1024 * 1024 * 1024,
		freemem: () => 1 * 1024 * 1024 * 1024,
		loadavg: () => [0, 0, 0],
		uptime: () => 60,
		networkInterfaces: () => ({ lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }] }),
		userInfo: () => ({ uid: proc.getuid(), gid: proc.getgid(), username: proc.env.USER || "user", homedir: proc.env.HOME || "/root", shell: "/bin/sh" }),
		constants: { errno: {}, signals: { SIGINT: 2, SIGTERM: 15, SIGKILL: 9 } },
	};

	const utilTypes = {
		isDate: (v: unknown) => v instanceof Date,
		isRegExp: (v: unknown) => v instanceof RegExp,
		isMap: (v: unknown) => v instanceof Map,
		isSet: (v: unknown) => v instanceof Set,
		isPromise: (v: unknown) => v instanceof Promise,
		isTypedArray: (v: unknown) => ArrayBuffer.isView(v) && !(v instanceof DataView),
		isUint8Array: (v: unknown) => v instanceof Uint8Array,
		isArrayBuffer: (v: unknown) => v instanceof ArrayBuffer,
		isArrayBufferView: (v: unknown) => ArrayBuffer.isView(v),
		isNativeError: (v: unknown) => v instanceof Error,
		isBoxedPrimitive: (v: unknown) => v instanceof Number || v instanceof String || v instanceof Boolean,
		isAsyncFunction: (v: unknown) => typeof v === "function" && v.constructor?.name === "AsyncFunction",
		isGeneratorFunction: (v: unknown) => typeof v === "function" && v.constructor?.name === "GeneratorFunction",
	};

	const promisifyCustom = Symbol.for("nodejs.util.promisify.custom");
	const promisify = Object.assign(
		(fn: (...a: unknown[]) => unknown) => {
			const custom = (fn as unknown as Record<symbol, unknown>)[promisifyCustom];
			if (typeof custom === "function") return custom;
			return (...args: unknown[]) => new Promise((resolve, reject) => {
				fn(...args, (err: unknown, res: unknown) => (err ? reject(err) : resolve(res)));
			});
		},
		{ custom: promisifyCustom },
	);

	const utilMod: Record<string, unknown> = {
		format: formatArgs,
		formatWithOptions: (_opts: unknown, ...args: unknown[]) => formatArgs(...args),
		inspect: Object.assign(inspectValue, {
			custom: Symbol.for("nodejs.util.inspect.custom"),
			defaultOptions: {},
		}),
		promisify,
		callbackify: (fn: (...a: unknown[]) => Promise<unknown>) => (...args: unknown[]) => {
			const cb = args.pop() as (e: unknown, r?: unknown) => void;
			fn(...args).then((r) => cb(null, r), (e) => cb(e));
		},
		inherits: (ctor: { prototype: object; super_?: unknown }, superCtor: { prototype: object }) => {
			ctor.super_ = superCtor;
			Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
		},
		deprecate: <T extends (...a: unknown[]) => unknown>(fn: T) => fn,
		debuglog: () => Object.assign(() => {}, { enabled: false }),
		types: utilTypes,
		TextEncoder,
		TextDecoder,
		isDeepStrictEqual: deepStrictEqual,
		stripVTControlCharacters: (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, ""),
		styleText: (_fmt: unknown, text: string) => text,
		parseArgs: (cfg: { args?: string[]; options?: Record<string, { type: string; short?: string; multiple?: boolean; default?: unknown }>; allowPositionals?: boolean; strict?: boolean } = {}) => {
			const input = cfg.args ?? proc.argv.slice(2);
			const values: Record<string, unknown> = {};
			const positionals: string[] = [];
			const opts = cfg.options ?? {};
			const byShort = new Map<string, string>();
			for (const [k, def] of Object.entries(opts)) {
				if (def.short) byShort.set(def.short, k);
				if (def.default !== undefined) values[k] = def.default;
			}
			for (let i = 0; i < input.length; i++) {
				const a = input[i]!;
				if (a === "--") { positionals.push(...input.slice(i + 1)); break; }
				if (a.startsWith("--")) {
					const eq = a.indexOf("=");
					const k = eq > 0 ? a.slice(2, eq) : a.slice(2);
					const def = opts[k];
					if (def?.type === "string") {
						const v = eq > 0 ? a.slice(eq + 1) : input[++i];
						values[k] = def.multiple ? [...((values[k] as unknown[]) ?? []), v] : v;
					} else {
						values[k] = true;
					}
				} else if (a.startsWith("-") && a.length === 2 && byShort.has(a[1]!)) {
					const k = byShort.get(a[1]!)!;
					const def = opts[k]!;
					if (def.type === "string") {
						const v = input[++i];
						values[k] = def.multiple ? [...((values[k] as unknown[]) ?? []), v] : v;
					} else {
						values[k] = true;
					}
				} else {
					positionals.push(a);
				}
			}
			return { values, positionals };
		},
	};

	const fileURLToPath = (u: string | URL): string => {
		const url = typeof u === "string" ? new URL(u) : u;
		if (url.protocol !== "file:") throw new TypeError("The URL must be of scheme file");
		return decodeURIComponent(url.pathname);
	};

	const pathToFileURL = (p: string): URL => {
		const abs = pathMod.resolve(p);
		const encoded = abs.split("/").map((s) => encodeURIComponent(s)).join("/");
		return new URL(`file://${encoded}`);
	};

	const urlMod: Record<string, unknown> = {
		URL,
		URLSearchParams,
		fileURLToPath,
		pathToFileURL,
		format: (u: string | URL | { href?: string }) => (typeof u === "string" ? u : u instanceof URL ? u.href : u.href ?? ""),
		parse: (s: string) => {
			try {
				const u = new URL(s);
				return { protocol: u.protocol, host: u.host, hostname: u.hostname, port: u.port, pathname: u.pathname, search: u.search, hash: u.hash, href: u.href, path: u.pathname + u.search };
			} catch {
				return { pathname: s, path: s, href: s };
			}
		},
		resolve: (from: string, to: string) => new URL(to, from).href,
	};

	function deepStrictEqual(a: unknown, b: unknown): boolean {
		if (Object.is(a, b)) return true;
		if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
		if (Array.isArray(a) !== Array.isArray(b)) return false;
		if (Array.isArray(a) && Array.isArray(b)) {
			if (a.length !== b.length) return false;
			for (let i = 0; i < a.length; i++) if (!deepStrictEqual(a[i], b[i])) return false;
			return true;
		}
		const ka = Object.keys(a as Record<string, unknown>);
		const kb = Object.keys(b as Record<string, unknown>);
		if (ka.length !== kb.length) return false;
		for (const k of ka) {
			if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
			if (!deepStrictEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
		}
		return true;
	}

	class AssertionError extends Error {
		actual: unknown;
		expected: unknown;
		operator: string;
		constructor(opts: { message?: string; actual?: unknown; expected?: unknown; operator?: string }) {
			super(opts.message ?? `Assertion failed (${opts.operator ?? "ok"}): ${inspectValue(opts.actual)} vs ${inspectValue(opts.expected)}`);
			this.name = "AssertionError";
			this.actual = opts.actual;
			this.expected = opts.expected;
			this.operator = opts.operator ?? "ok";
		}
	}

	const assertFn = (val: unknown, msg?: string | Error) => {
		if (!val) throw msg instanceof Error ? msg : new AssertionError({ message: msg, actual: val, expected: true, operator: "==" });
	};
	const assertMod = Object.assign(assertFn, {
		AssertionError,
		ok: assertFn,
		equal: (a: unknown, b: unknown, msg?: string) => { if (a != b) throw new AssertionError({ message: msg, actual: a, expected: b, operator: "==" }); },
		notEqual: (a: unknown, b: unknown, msg?: string) => { if (a == b) throw new AssertionError({ message: msg, actual: a, expected: b, operator: "!=" }); },
		strictEqual: (a: unknown, b: unknown, msg?: string) => { if (!Object.is(a, b)) throw new AssertionError({ message: msg, actual: a, expected: b, operator: "===" }); },
		notStrictEqual: (a: unknown, b: unknown, msg?: string) => { if (Object.is(a, b)) throw new AssertionError({ message: msg, actual: a, expected: b, operator: "!==" }); },
		deepEqual: (a: unknown, b: unknown, msg?: string) => { if (!deepStrictEqual(a, b)) throw new AssertionError({ message: msg, actual: a, expected: b, operator: "deepEqual" }); },
		deepStrictEqual: (a: unknown, b: unknown, msg?: string) => { if (!deepStrictEqual(a, b)) throw new AssertionError({ message: msg, actual: a, expected: b, operator: "deepStrictEqual" }); },
		notDeepStrictEqual: (a: unknown, b: unknown, msg?: string) => { if (deepStrictEqual(a, b)) throw new AssertionError({ message: msg, actual: a, expected: b, operator: "notDeepStrictEqual" }); },
		throws: (fn: () => void, expected?: RegExp | ((e: unknown) => boolean), msg?: string) => {
			let threw = false;
			let err: unknown;
			try { fn(); } catch (e) { threw = true; err = e; }
			if (!threw) throw new AssertionError({ message: msg ?? "Missing expected exception" });
			if (expected instanceof RegExp && !expected.test(String((err as Error)?.message ?? err))) throw new AssertionError({ message: msg, actual: err, expected });
		},
		doesNotThrow: (fn: () => void) => { fn(); },
		fail: (msg?: string) => { throw new AssertionError({ message: msg ?? "Failed" }); },
		match: (s: string, re: RegExp, msg?: string) => { if (!re.test(s)) throw new AssertionError({ message: msg, actual: s, expected: re, operator: "match" }); },
	}) as unknown as Record<string, unknown>;
	assertMod.strict = assertMod;

	const runHash = (alg: string, data: Uint8Array): KwBuffer => {
		const a = alg.toLowerCase().replace(/-/g, "");
		if (a === "sha256") return sha256(data);
		if (a === "sha512") return sha512Core(data, false);
		if (a === "sha384") return sha512Core(data, true);
		if (a === "md5") return md5(data);
		if (a === "sha1") return sha1(data);
		throw new Error(`Unsupported hash algorithm: ${alg}`);
	};

	const createHash = (alg: string) => {
		const chunks: Uint8Array[] = [];
		const h = Object.assign(new EventEmitter(), {
			update(data: string | Uint8Array, enc?: string) {
				chunks.push(typeof data === "string" ? KwBuffer.from(data, enc) : data);
				return h;
			},
			digest(enc?: string) {
				const raw = runHash(alg, KwBuffer.concat(chunks));
				return enc ? raw.toString(enc) : raw;
			},
			copy() {
				const c = createHash(alg);
				for (const ch of chunks) c.update(ch);
				return c;
			},
			write(data: string | Uint8Array, enc?: string, cb?: () => void) {
				h.update(data, typeof enc === "string" ? enc : undefined);
				if (typeof enc === "function") (enc as () => void)();
				else if (cb) cb();
				return true;
			},
			end(data?: string | Uint8Array, enc?: string, cb?: () => void) {
				if (data) h.update(data, typeof enc === "string" ? enc : undefined);
				const out = h.digest();
				h.emit("data", out);
				h.emit("end");
				h.emit("finish");
				if (typeof data === "function") (data as () => void)();
				else if (typeof enc === "function") (enc as () => void)();
				else if (cb) cb();
				return h;
			},
		});
		return h;
	};

	const createHmac = (alg: string, key: string | Uint8Array) => {
		const blockSize = alg.toLowerCase().includes("512") || alg.toLowerCase().includes("384") ? 128 : 64;
		let k = typeof key === "string" ? KwBuffer.from(key) : KwBuffer.from(key);
		if (k.byteLength > blockSize) k = runHash(alg, k);
		const padded = new Uint8Array(blockSize);
		padded.set(k);
		const ipad = new Uint8Array(blockSize);
		const opad = new Uint8Array(blockSize);
		for (let i = 0; i < blockSize; i++) {
			ipad[i] = padded[i]! ^ 0x36;
			opad[i] = padded[i]! ^ 0x5c;
		}
		const innerChunks: Uint8Array[] = [ipad];
		const hm = {
			update(data: string | Uint8Array, enc?: string) {
				innerChunks.push(typeof data === "string" ? KwBuffer.from(data, enc) : data);
				return hm;
			},
			digest(enc?: string) {
				const inner = runHash(alg, KwBuffer.concat(innerChunks));
				const raw = runHash(alg, KwBuffer.concat([opad, inner]));
				return enc ? raw.toString(enc) : raw;
			},
		};
		return hm;
	};

	const cryptoMod: Record<string, unknown> = {
		createHash,
		createHmac,
		getHashes: () => ["md5", "sha1", "sha256", "sha384", "sha512"],
		randomBytes: (size: number, cb?: (err: Error | null, buf: KwBuffer) => void) => {
			const b = new KwBuffer(size);
			crypto.getRandomValues(b);
			if (cb) { queueMicrotask(() => cb(null, b)); return; }
			return b;
		},
		randomFillSync: <T extends ArrayBufferView>(buf: T) => {
			const tmp = new Uint8Array(buf.byteLength);
			crypto.getRandomValues(tmp);
			new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).set(tmp);
			return buf;
		},
		randomUUID: () => crypto.randomUUID(),
		timingSafeEqual: (a: Uint8Array, b: Uint8Array) => {
			if (a.byteLength !== b.byteLength) throw new RangeError("Input buffers must have the same byte length");
			let diff = 0;
			for (let i = 0; i < a.byteLength; i++) diff |= a[i]! ^ b[i]!;
			return diff === 0;
		},
		webcrypto: crypto,
	};

	const timersMod: Record<string, unknown> = {
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
		setImmediate: (fn: (...a: unknown[]) => void, ...args: unknown[]) => setTimeout(() => fn(...args), 0),
		clearImmediate: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
		promises: {
			setTimeout: (ms = 0, val?: unknown) => new Promise((r) => setTimeout(() => r(val), ms)),
			setImmediate: (val?: unknown) => new Promise((r) => setTimeout(() => r(val), 0)),
		},
	};

	const ttyMod: Record<string, unknown> = {
		isatty: (fd: number) => (fd === 0 ? proc.stdin.isTTY : fd === 1 ? proc.stdout.isTTY : fd === 2 ? proc.stderr.isTTY : false),
		ReadStream: Readable,
		WriteStream: Writable,
	};

	const vmMod: Record<string, unknown> = {
		createContext: (ctx: Record<string, unknown> = {}) => ctx,
		isContext: () => true,
		runInThisContext: (code: string) => (0, eval)(code),
		runInNewContext: (code: string, ctx: Record<string, unknown> = {}) => {
			const keys = Object.keys(ctx);
			const vals = keys.map((k) => ctx[k]);
			return new Function(...keys, `return (${code})`)(...vals);
		},
		Script: class Script {
			#code: string;
			constructor(code: string) { this.#code = code; }
			runInThisContext() { return (0, eval)(this.#code); }
			runInContext(ctx: Record<string, unknown>) { return (vmMod.runInNewContext as (c: string, x: Record<string, unknown>) => unknown)(this.#code, ctx); }
			runInNewContext(ctx: Record<string, unknown> = {}) { return this.runInContext(ctx); }
		},
	};

	const stringDecoderMod: Record<string, unknown> = {
		StringDecoder: class StringDecoder {
			#enc: string;
			constructor(enc = "utf8") { this.#enc = enc; }
			write(b: Uint8Array) { return KwBuffer.from(b).toString(this.#enc); }
			end(b?: Uint8Array) { return b ? KwBuffer.from(b).toString(this.#enc) : ""; }
		},
	};

	const querystringMod: Record<string, unknown> = {
		parse: (s: string) => {
			const p = new URLSearchParams(s);
			const out: Record<string, string | string[]> = {};
			for (const [k, v] of p.entries()) {
				const cur = out[k];
				if (cur === undefined) out[k] = v;
				else if (Array.isArray(cur)) cur.push(v);
				else out[k] = [cur, v];
			}
			return out;
		},
		stringify: (obj: Record<string, unknown>) => {
			const p = new URLSearchParams();
			for (const [k, v] of Object.entries(obj)) {
				if (Array.isArray(v)) for (const x of v) p.append(k, String(x));
				else if (v !== undefined) p.append(k, String(v));
			}
			return p.toString();
		},
		escape: encodeURIComponent,
		unescape: decodeURIComponent,
	};

	const perfHooksMod: Record<string, unknown> = {
		performance,
		PerformanceObserver: class PerformanceObserver {
			observe() {}
			disconnect() {}
		},
	};

	const diagnosticsChannelMod: Record<string, unknown> = {
		channel: (name: string) => ({ name, hasSubscribers: false, publish() {}, subscribe() {}, unsubscribe() {} }),
		hasSubscribers: () => false,
		subscribe: () => {},
		unsubscribe: () => false,
		tracingChannel: () => ({ hasSubscribers: false, traceSync: <T>(fn: (...a: unknown[]) => T, _c?: unknown, self?: unknown, ...a: unknown[]) => fn.apply(self, a) }),
	};

	const v8Mod: Record<string, unknown> = {
		getHeapStatistics: () => ({ total_heap_size: 16 << 20, used_heap_size: 8 << 20, heap_size_limit: 512 << 20 }),
		serialize: (v: unknown) => KwBuffer.from(JSON.stringify(v)),
		deserialize: (b: Uint8Array) => JSON.parse(utf8d.decode(b)),
	};

	const childProcessMod: Record<string, unknown> = {
		spawnSync: (cmd: string, argsOrOpts?: string[] | Record<string, unknown>, maybeOpts?: Record<string, unknown>) => {
			const args = Array.isArray(argsOrOpts) ? argsOrOpts : [];
			const opts = (Array.isArray(argsOrOpts) ? maybeOpts : argsOrOpts) as { cwd?: string; env?: Record<string, string>; input?: string | Uint8Array; encoding?: string; shell?: boolean } | undefined;
			const cwd = opts?.cwd ? pathMod.resolve(opts.cwd) : proc.cwd();
			const argv = opts?.shell ? ["/bin/sh", "-c", [cmd, ...args].join(" ")] : [cmd, ...args];
			const envArr = opts?.env ? Object.entries(opts.env).map(([k, v]) => `${k}=${v}`) : undefined;
			const input = opts?.input === undefined ? new Uint8Array(0) : typeof opts.input === "string" ? utf8e.encode(opts.input) : opts.input;
			const res = rpc.spawnSync(cwd, argv, envArr, input);
			const enc = opts?.encoding;
			const out = enc && enc !== "buffer" ? KwBuffer.from(res.stdout).toString(enc) : KwBuffer.from(res.stdout);
			const err = enc && enc !== "buffer" ? KwBuffer.from(res.stderr).toString(enc) : KwBuffer.from(res.stderr);
			return { pid: 0, output: [null, out, err], stdout: out, stderr: err, status: res.status, signal: res.signal ? `SIG${res.signal}` : null, error: undefined };
		},
		execFileSync: (cmd: string, argsOrOpts?: string[] | Record<string, unknown>, maybeOpts?: Record<string, unknown>) => {
			const r = (childProcessMod.spawnSync as (c: string, a?: unknown, o?: unknown) => { status: number | null; stdout: unknown; stderr: unknown })(cmd, argsOrOpts, maybeOpts);
			if (r.status !== 0) throw new Error(`Command failed: ${cmd} (exit ${r.status}): ${String(r.stderr)}`);
			return r.stdout;
		},
		execSync: (cmd: string, opts?: Record<string, unknown>) => {
			return (childProcessMod.execFileSync as (c: string, a: string[], o?: Record<string, unknown>) => unknown)("/bin/sh", ["-c", cmd], opts);
		},
	};

	const workerThreadsMod: Record<string, unknown> = {
		isMainThread: true,
		threadId: 0,
		parentPort: null,
		workerData: null,
		Worker: class Worker {
			constructor() { throw new FallbackRequest("worker_threads.Worker"); }
		},
	};

	const constantsMod: Record<string, unknown> = {
		F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1,
		O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, O_CREAT: 64, O_EXCL: 128, O_TRUNC: 512, O_APPEND: 1024,
	};

	const isIPv4 = (s: string) => /^(\d{1,3}\.){3}\d{1,3}$/.test(s) && s.split(".").every((p) => Number(p) <= 255);
	const isIPv6 = (s: string) => s.includes(":") && /^[0-9a-fA-F:]+$/.test(s);
	const netMod: Record<string, unknown> = {
		isIP: (s: string) => (isIPv4(s) ? 4 : isIPv6(s) ? 6 : 0),
		isIPv4,
		isIPv6,
		Socket: class Socket extends EventEmitter {
			connect() { throw new FallbackRequest("net.Socket.connect"); }
			destroy() { return this; }
		},
		Server: class Server extends EventEmitter {
			listen() { throw new FallbackRequest("net.Server.listen"); }
			close() { return this; }
		},
		connect: () => { throw new FallbackRequest("net.connect"); },
		createConnection: () => { throw new FallbackRequest("net.createConnection"); },
		createServer: () => { throw new FallbackRequest("net.createServer"); },
	};

	class HttpAgent extends EventEmitter {
		options: Record<string, unknown>;
		sockets: Record<string, unknown[]> = {};
		freeSockets: Record<string, unknown[]> = {};
		requests: Record<string, unknown[]> = {};
		maxSockets = Infinity;
		maxFreeSockets = 256;
		keepAlive = false;
		constructor(opts: Record<string, unknown> = {}) {
			super();
			this.options = opts;
			if (typeof opts.keepAlive === "boolean") this.keepAlive = opts.keepAlive;
			if (typeof opts.maxSockets === "number") this.maxSockets = opts.maxSockets;
		}
		destroy() {}
		getName(opts: { host?: string; port?: number } = {}) { return `${opts.host ?? "localhost"}:${opts.port ?? ""}:`; }
	}
	class IncomingMessage extends Readable {
		headers: Record<string, string | string[]> = {};
		rawHeaders: string[] = [];
		statusCode = 200;
		statusMessage = "OK";
		httpVersion = "1.1";
	}
	class ClientRequest extends Writable {
		abort() {}
		setTimeout() { return this; }
	}
	const STATUS_CODES: Record<number, string> = {
		200: "OK", 201: "Created", 204: "No Content", 301: "Moved Permanently", 302: "Found", 304: "Not Modified",
		400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 429: "Too Many Requests",
		500: "Internal Server Error", 502: "Bad Gateway", 503: "Service Unavailable",
	};
	const httpMod: Record<string, unknown> = {
		Agent: HttpAgent,
		globalAgent: new HttpAgent(),
		IncomingMessage,
		ClientRequest,
		ServerResponse: Writable,
		STATUS_CODES,
		METHODS: ["GET", "HEAD", "POST", "PUT", "DELETE", "CONNECT", "OPTIONS", "TRACE", "PATCH"],
		request: () => { throw new FallbackRequest("http.request"); },
		get: () => { throw new FallbackRequest("http.get"); },
		createServer: () => { throw new FallbackRequest("http.createServer"); },
	};
	const httpsMod: Record<string, unknown> = {
		Agent: HttpAgent,
		globalAgent: new HttpAgent(),
		request: () => { throw new FallbackRequest("https.request"); },
		get: () => { throw new FallbackRequest("https.get"); },
		createServer: () => { throw new FallbackRequest("https.createServer"); },
	};
	const tlsMod: Record<string, unknown> = {
		TLSSocket: netMod.Socket,
		connect: () => { throw new FallbackRequest("tls.connect"); },
		createServer: () => { throw new FallbackRequest("tls.createServer"); },
		rootCertificates: [],
	};
	const dnsMod: Record<string, unknown> = {
		lookup: (host: string, optsOrCb: unknown, maybeCb?: (e: Error | null, addr?: string, family?: number) => void) => {
			const cb = (typeof optsOrCb === "function" ? optsOrCb : maybeCb) as (e: Error | null, addr?: string, family?: number) => void;
			if (host === "localhost" || host === "127.0.0.1") { queueMicrotask(() => cb(null, "127.0.0.1", 4)); return; }
			queueMicrotask(() => cb(Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" })));
		},
		promises: {
			lookup: async (host: string) => {
				if (host === "localhost" || host === "127.0.0.1") return { address: "127.0.0.1", family: 4 };
				throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
			},
		},
	};
	const readlineMod: Record<string, unknown> = {
		createInterface: () => {
			const rl = new EventEmitter();
			return Object.assign(rl, {
				close() { rl.emit("close"); },
				question(_q: string, cb: (a: string) => void) { cb(""); },
				prompt() {},
				pause() { return rl; },
				resume() { return rl; },
			});
		},
		clearLine: () => true,
		cursorTo: () => true,
		moveCursor: () => true,
	};

	const http2Mod: Record<string, unknown> = {
		constants: { HTTP2_HEADER_STATUS: ":status", HTTP2_HEADER_METHOD: ":method", HTTP2_HEADER_PATH: ":path", HTTP2_HEADER_AUTHORITY: ":authority", HTTP2_HEADER_SCHEME: ":scheme" },
		connect: () => { throw new FallbackRequest("http2.connect"); },
		createServer: () => { throw new FallbackRequest("http2.createServer"); },
		createSecureServer: () => { throw new FallbackRequest("http2.createSecureServer"); },
	};
	const asyncHooksMod: Record<string, unknown> = {
		AsyncLocalStorage: class AsyncLocalStorage<T> {
			#store: T | undefined;
			getStore() { return this.#store; }
			run<R>(store: T, fn: (...a: unknown[]) => R, ...args: unknown[]): R {
				const prev = this.#store;
				this.#store = store;
				try { return fn(...args); }
				finally { this.#store = prev; }
			}
			enterWith(store: T) { this.#store = store; }
			disable() { this.#store = undefined; }
		},
		AsyncResource: class AsyncResource {
			runInAsyncScope<R>(fn: (...a: unknown[]) => R, thisArg?: unknown, ...args: unknown[]): R { return fn.apply(thisArg, args); }
			bind<T extends (...a: unknown[]) => unknown>(fn: T): T { return fn; }
			emitDestroy() { return this; }
			static bind<T extends (...a: unknown[]) => unknown>(fn: T): T { return fn; }
		},
		executionAsyncId: () => 1,
		triggerAsyncId: () => 0,
		createHook: () => ({ enable() {}, disable() {} }),
	};
	const streamWebMod: Record<string, unknown> = {
		ReadableStream: globalThis.ReadableStream,
		WritableStream: globalThis.WritableStream,
		TransformStream: globalThis.TransformStream,
	};
	const punycodeMod: Record<string, unknown> = {
		toASCII: (s: string) => s,
		toUnicode: (s: string) => s,
		encode: (s: string) => s,
		decode: (s: string) => s,
	};

	return {
		os: osMod,
		util: utilMod,
		"util/types": utilTypes,
		url: urlMod,
		assert: assertMod,
		"assert/strict": assertMod,
		crypto: cryptoMod,
		timers: timersMod,
		"timers/promises": timersMod.promises as Record<string, unknown>,
		tty: ttyMod,
		vm: vmMod,
		string_decoder: stringDecoderMod,
		querystring: querystringMod,
		perf_hooks: perfHooksMod,
		diagnostics_channel: diagnosticsChannelMod,
		v8: v8Mod,
		child_process: childProcessMod,
		worker_threads: workerThreadsMod,
		constants: constantsMod,
		net: netMod,
		http: httpMod,
		https: httpsMod,
		http2: http2Mod,
		tls: tlsMod,
		dns: dnsMod,
		"dns/promises": dnsMod.promises as Record<string, unknown>,
		readline: readlineMod,
		"readline/promises": readlineMod,
		async_hooks: asyncHooksMod,
		"stream/web": streamWebMod,
		punycode: punycodeMod,
		process: proc as unknown as Record<string, unknown>,
	};
}
