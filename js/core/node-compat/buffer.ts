// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Zero-dependency universal Node.js Buffer implementation (Uint8Array subclass).

const utf8e = new TextEncoder();
const utf8d = new TextDecoder();

function normEnc(enc?: string): string {
	if (!enc) return "utf8";
	const e = enc.toLowerCase();
	if (e === "utf-8" || e === "utf8") return "utf8";
	if (e === "latin1" || e === "binary") return "latin1";
	if (e === "ascii") return "ascii";
	if (e === "hex") return "hex";
	if (e === "base64") return "base64";
	if (e === "base64url") return "base64url";
	if (e === "utf16le" || e === "utf-16le" || e === "ucs2" || e === "ucs-2") return "utf16le";
	return e;
}

function encodeString(str: string, encoding?: string): Uint8Array {
	const enc = normEnc(encoding);
	if (enc === "utf8") return utf8e.encode(str);
	if (enc === "latin1" || enc === "ascii") {
		const out = new Uint8Array(str.length);
		for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
		return out;
	}
	if (enc === "hex") {
		const len = str.length >>> 1;
		const out = new Uint8Array(len);
		for (let i = 0; i < len; i++) {
			const hi = parseInt(str.slice(i * 2, i * 2 + 2), 16);
			if (Number.isNaN(hi)) return out.subarray(0, i);
			out[i] = hi;
		}
		return out;
	}
	if (enc === "base64" || enc === "base64url") {
		let s = str.replace(/\s+/g, "");
		if (enc === "base64url") s = s.replace(/-/g, "+").replace(/_/g, "/");
		while (s.length % 4) s += "=";
		const bin = atob(s);
		const out = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
		return out;
	}
	if (enc === "utf16le") {
		const out = new Uint8Array(str.length * 2);
		for (let i = 0; i < str.length; i++) {
			const c = str.charCodeAt(i);
			out[i * 2] = c & 0xff;
			out[i * 2 + 1] = c >>> 8;
		}
		return out;
	}
	throw new TypeError(`Unknown encoding: ${encoding}`);
}

function decodeBytes(bytes: Uint8Array, encoding?: string): string {
	const enc = normEnc(encoding);
	if (enc === "utf8") return utf8d.decode(bytes);
	if (enc === "latin1") {
		let out = "";
		for (let i = 0; i < bytes.length; i += 0x8000) {
			out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
		}
		return out;
	}
	if (enc === "ascii") {
		let out = "";
		for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]! & 0x7f);
		return out;
	}
	if (enc === "hex") {
		let out = "";
		for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, "0");
		return out;
	}
	if (enc === "base64" || enc === "base64url") {
		let bin = "";
		for (let i = 0; i < bytes.length; i += 0x8000) {
			bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
		}
		const b64 = btoa(bin);
		return enc === "base64url" ? b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") : b64;
	}
	if (enc === "utf16le") {
		let out = "";
		for (let i = 0; i + 1 < bytes.length; i += 2) {
			out += String.fromCharCode(bytes[i]! | (bytes[i + 1]! << 8));
		}
		return out;
	}
	throw new TypeError(`Unknown encoding: ${encoding}`);
}

export class KwBuffer extends Uint8Array {
	static isBuffer(b: unknown): b is KwBuffer {
		return b instanceof KwBuffer;
	}

	static isEncoding(encoding: string): boolean {
		const e = normEnc(encoding);
		return e === "utf8" || e === "latin1" || e === "ascii" || e === "hex" || e === "base64" || e === "base64url" || e === "utf16le";
	}

	static alloc(size: number, fill?: string | number | Uint8Array, encoding?: string): KwBuffer {
		const buf = new KwBuffer(size);
		if (fill !== undefined && size > 0) buf.fill(fill, 0, size, encoding);
		return buf;
	}

	static allocUnsafe(size: number): KwBuffer {
		return new KwBuffer(size);
	}

	static allocUnsafeSlow(size: number): KwBuffer {
		return new KwBuffer(size);
	}

	static override from(value: unknown, encodingOrOffset?: unknown, length?: number): KwBuffer {
		if (typeof value === "string") {
			const bytes = encodeString(value, typeof encodingOrOffset === "string" ? encodingOrOffset : undefined);
			return new KwBuffer(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength);
		}
		if (value instanceof ArrayBuffer || (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer)) {
			const off = typeof encodingOrOffset === "number" ? encodingOrOffset : 0;
			const len = length ?? (value.byteLength - off);
			return new KwBuffer(value as ArrayBuffer, off, len);
		}
		if (ArrayBuffer.isView(value)) {
			const out = new KwBuffer(value.byteLength);
			out.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
			return out;
		}
		const arr = Array.from(value as Iterable<number>);
		const out = new KwBuffer(arr.length);
		for (let i = 0; i < arr.length; i++) out[i] = arr[i]! & 0xff;
		return out;
	}

	static concat(list: readonly Uint8Array[], totalLength?: number): KwBuffer {
		let total = totalLength;
		if (total === undefined) {
			total = 0;
			for (const b of list) total += b.byteLength;
		}
		const out = new KwBuffer(total);
		let off = 0;
		for (const b of list) {
			if (off >= total) break;
			const n = Math.min(b.byteLength, total - off);
			out.set(b.subarray(0, n), off);
			off += n;
		}
		return out;
	}

	static byteLength(str: string | ArrayBufferView | ArrayBufferLike, encoding?: string): number {
		if (typeof str === "string") return encodeString(str, encoding).byteLength;
		return str.byteLength;
	}

	static compare(a: Uint8Array, b: Uint8Array): number {
		const n = Math.min(a.byteLength, b.byteLength);
		for (let i = 0; i < n; i++) {
			if (a[i]! !== b[i]!) return a[i]! < b[i]! ? -1 : 1;
		}
		return a.byteLength === b.byteLength ? 0 : a.byteLength < b.byteLength ? -1 : 1;
	}

	override toString(encoding?: string, start = 0, end = this.length): string {
		const s = Math.max(0, start);
		const e = Math.min(this.length, end);
		return decodeBytes(this.subarray(s, e), encoding);
	}

	toJSON(): { type: "Buffer"; data: number[] } {
		return { type: "Buffer", data: Array.from(this) };
	}

	equals(other: Uint8Array): boolean {
		return KwBuffer.compare(this, other) === 0;
	}

	compare(target: Uint8Array, tStart = 0, tEnd = target.length, sStart = 0, sEnd = this.length): number {
		return KwBuffer.compare(this.subarray(sStart, sEnd), target.subarray(tStart, tEnd));
	}

	copy(target: Uint8Array, targetStart = 0, sourceStart = 0, sourceEnd = this.length): number {
		const slice = this.subarray(sourceStart, sourceEnd);
		const n = Math.min(slice.length, Math.max(0, target.length - targetStart));
		target.set(slice.subarray(0, n), targetStart);
		return n;
	}

	write(str: string, offsetOrEnc?: number | string, lengthOrEnc?: number | string, encoding?: string): number {
		let offset = 0;
		let length = this.length;
		let enc = encoding;
		if (typeof offsetOrEnc === "string") {
			enc = offsetOrEnc;
		} else if (typeof offsetOrEnc === "number") {
			offset = offsetOrEnc;
			if (typeof lengthOrEnc === "string") enc = lengthOrEnc;
			else if (typeof lengthOrEnc === "number") length = lengthOrEnc;
		}
		const bytes = encodeString(str, enc);
		const n = Math.min(bytes.length, length, Math.max(0, this.length - offset));
		this.set(bytes.subarray(0, n), offset);
		return n;
	}

	override fill(val: number | string | Uint8Array, offset = 0, end = this.length, encoding?: string): this {
		if (typeof val === "number") {
			super.fill(val & 0xff, offset, end);
			return this;
		}
		const pat = typeof val === "string" ? encodeString(val, encoding) : val;
		if (!pat.length) {
			super.fill(0, offset, end);
			return this;
		}
		for (let i = offset; i < end; i++) this[i] = pat[(i - offset) % pat.length]!;
		return this;
	}

	override slice(start?: number, end?: number): KwBuffer {
		const sub = super.subarray(start, end);
		return new KwBuffer(sub.buffer as ArrayBuffer, sub.byteOffset, sub.byteLength);
	}

	override subarray(start?: number, end?: number): KwBuffer {
		const sub = super.subarray(start, end);
		return new KwBuffer(sub.buffer as ArrayBuffer, sub.byteOffset, sub.byteLength);
	}

	override indexOf(val: number | string | Uint8Array, byteOffset = 0, encoding?: string): number {
		const start = byteOffset < 0 ? Math.max(0, this.length + byteOffset) : byteOffset;
		if (typeof val === "number") return super.indexOf(val & 0xff, start);
		const needle = typeof val === "string" ? encodeString(val, encoding) : val;
		if (needle.length === 0) return start <= this.length ? start : this.length;
		outer: for (let i = start; i <= this.length - needle.length; i++) {
			for (let j = 0; j < needle.length; j++) {
				if (this[i + j] !== needle[j]) continue outer;
			}
			return i;
		}
		return -1;
	}

	override includes(val: number | string | Uint8Array, byteOffset = 0, encoding?: string): boolean {
		return this.indexOf(val, byteOffset, encoding) !== -1;
	}

	#dv(): DataView {
		return new DataView(this.buffer, this.byteOffset, this.byteLength);
	}

	readUInt8(off = 0): number { return this[off]!; }
	readInt8(off = 0): number { return this.#dv().getInt8(off); }
	readUInt16LE(off = 0): number { return this.#dv().getUint16(off, true); }
	readUInt16BE(off = 0): number { return this.#dv().getUint16(off, false); }
	readInt16LE(off = 0): number { return this.#dv().getInt16(off, true); }
	readInt16BE(off = 0): number { return this.#dv().getInt16(off, false); }
	readUInt32LE(off = 0): number { return this.#dv().getUint32(off, true); }
	readUInt32BE(off = 0): number { return this.#dv().getUint32(off, false); }
	readInt32LE(off = 0): number { return this.#dv().getInt32(off, true); }
	readInt32BE(off = 0): number { return this.#dv().getInt32(off, false); }
	readFloatLE(off = 0): number { return this.#dv().getFloat32(off, true); }
	readFloatBE(off = 0): number { return this.#dv().getFloat32(off, false); }
	readDoubleLE(off = 0): number { return this.#dv().getFloat64(off, true); }
	readDoubleBE(off = 0): number { return this.#dv().getFloat64(off, false); }
	readBigUInt64LE(off = 0): bigint { return this.#dv().getBigUint64(off, true); }
	readBigUInt64BE(off = 0): bigint { return this.#dv().getBigUint64(off, false); }
	readBigInt64LE(off = 0): bigint { return this.#dv().getBigInt64(off, true); }
	readBigInt64BE(off = 0): bigint { return this.#dv().getBigInt64(off, false); }

	writeUInt8(v: number, off = 0): number { this[off] = v & 0xff; return off + 1; }
	writeInt8(v: number, off = 0): number { this.#dv().setInt8(off, v); return off + 1; }
	writeUInt16LE(v: number, off = 0): number { this.#dv().setUint16(off, v, true); return off + 2; }
	writeUInt16BE(v: number, off = 0): number { this.#dv().setUint16(off, v, false); return off + 2; }
	writeInt16LE(v: number, off = 0): number { this.#dv().setInt16(off, v, true); return off + 2; }
	writeInt16BE(v: number, off = 0): number { this.#dv().setInt16(off, v, false); return off + 2; }
	writeUInt32LE(v: number, off = 0): number { this.#dv().setUint32(off, v, true); return off + 4; }
	writeUInt32BE(v: number, off = 0): number { this.#dv().setUint32(off, v, false); return off + 4; }
	writeInt32LE(v: number, off = 0): number { this.#dv().setInt32(off, v, true); return off + 4; }
	writeInt32BE(v: number, off = 0): number { this.#dv().setInt32(off, v, false); return off + 4; }
	writeFloatLE(v: number, off = 0): number { this.#dv().setFloat32(off, v, true); return off + 4; }
	writeFloatBE(v: number, off = 0): number { this.#dv().setFloat32(off, v, false); return off + 4; }
	writeDoubleLE(v: number, off = 0): number { this.#dv().setFloat64(off, v, true); return off + 8; }
	writeDoubleBE(v: number, off = 0): number { this.#dv().setFloat64(off, v, false); return off + 8; }
	writeBigUInt64LE(v: bigint, off = 0): number { this.#dv().setBigUint64(off, v, true); return off + 8; }
	writeBigUInt64BE(v: bigint, off = 0): number { this.#dv().setBigUint64(off, v, false); return off + 8; }
	writeBigInt64LE(v: bigint, off = 0): number { this.#dv().setBigInt64(off, v, true); return off + 8; }
	writeBigInt64BE(v: bigint, off = 0): number { this.#dv().setBigInt64(off, v, false); return off + 8; }
}

export function createBufferModule(): Record<string, unknown> {
	return {
		Buffer: KwBuffer,
		SlowBuffer: KwBuffer,
		INSPECT_MAX_BYTES: 50,
		kMaxLength: 0x7fffffff,
		kStringMaxLength: 0x1fffffe8,
		constants: { MAX_LENGTH: 0x7fffffff, MAX_STRING_LENGTH: 0x1fffffe8 },
		isUtf8(input: Uint8Array): boolean {
			try {
				new TextDecoder("utf-8", { fatal: true }).decode(input);
				return true;
			} catch {
				return false;
			}
		},
		isAscii(input: Uint8Array): boolean {
			for (let i = 0; i < input.length; i++) if (input[i]! > 0x7f) return false;
			return true;
		},
	};
}
