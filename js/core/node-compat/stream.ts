// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Minimal zero-dependency Node.js stream module for universal host workers.

import { EventEmitter } from "./events.ts";
import { KwBuffer } from "./buffer.ts";

export class Stream extends EventEmitter {
	pipe<T extends Writable>(dest: T, opts?: { end?: boolean }): T {
		const end = opts?.end !== false;
		this.on("data", (chunk: unknown) => {
			dest.write(chunk as string | Uint8Array);
		});
		if (end) {
			this.on("end", () => dest.end());
		}
		dest.emit("pipe", this);
		return dest;
	}
}

export class Readable extends Stream {
	readable = true;
	readableEnded = false;
	#encoding: string | undefined;
	#buf: Array<Uint8Array | string> = [];
	#flowing = false;
	_read?: (size: number) => void;

	constructor(opts?: { read?: (size: number) => void; encoding?: string }) {
		super();
		if (opts?.read) this._read = opts.read;
		if (opts?.encoding) this.#encoding = opts.encoding;
	}

	setEncoding(enc: string): this {
		this.#encoding = enc;
		return this;
	}

	push(chunk: Uint8Array | string | null, encoding?: string): boolean {
		if (chunk === null) {
			this.readableEnded = true;
			this.emit("end");
			return false;
		}
		const val = typeof chunk === "string"
			? (this.#encoding ? chunk : KwBuffer.from(chunk, encoding))
			: (this.#encoding ? KwBuffer.from(chunk).toString(this.#encoding) : chunk);
		if (this.#flowing || this.listenerCount("data") > 0) {
			this.emit("data", val);
		} else {
			this.#buf.push(val);
			this.emit("readable");
		}
		return true;
	}

	read(): Uint8Array | string | null {
		if (!this.#buf.length && !this.readableEnded) this._read?.(16384);
		return this.#buf.shift() ?? null;
	}

	resume(): this {
		this.#flowing = true;
		while (this.#buf.length) this.emit("data", this.#buf.shift()!);
		if (!this.readableEnded) this._read?.(16384);
		return this;
	}

	pause(): this {
		this.#flowing = false;
		return this;
	}

	override on(event: string | symbol, fn: (...args: unknown[]) => void): this {
		super.on(event, fn);
		if (event === "data") this.resume();
		return this;
	}

	destroy(err?: Error): this {
		if (err) this.emit("error", err);
		this.emit("close");
		return this;
	}

	async *[Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array | string> {
		const queue: Array<Uint8Array | string> = [];
		let done = this.readableEnded;
		let error: unknown;
		let wake: (() => void) | undefined;
		this.on("data", (c: unknown) => {
			queue.push(c as Uint8Array | string);
			wake?.();
			wake = undefined;
		});
		this.on("end", () => {
			done = true;
			wake?.();
			wake = undefined;
		});
		this.on("error", (e: unknown) => {
			error = e;
			done = true;
			wake?.();
			wake = undefined;
		});
		while (!done || queue.length) {
			if (queue.length) yield queue.shift()!;
			else if (!done) await new Promise<void>((r) => { wake = r; });
		}
		if (error) throw error;
	}

	static from(iterable: Iterable<unknown> | AsyncIterable<unknown>): Readable {
		const r = new Readable();
		queueMicrotask(async () => {
			try {
				for await (const item of iterable as AsyncIterable<Uint8Array | string>) {
					r.push(item);
				}
				r.push(null);
			} catch (e) {
				r.emit("error", e);
			}
		});
		return r;
	}
}

export class Writable extends Stream {
	writable = true;
	writableEnded = false;
	writableFinished = false;
	_write?: (chunk: Uint8Array | string, encoding: string, cb: (err?: Error | null) => void) => void;

	constructor(opts?: { write?: (chunk: Uint8Array | string, encoding: string, cb: (err?: Error | null) => void) => void }) {
		super();
		if (opts?.write) this._write = opts.write;
	}

	write(chunk: Uint8Array | string, encodingOrCb?: string | ((err?: Error | null) => void), cb?: (err?: Error | null) => void): boolean {
		const enc = typeof encodingOrCb === "string" ? encodingOrCb : "utf8";
		const done = typeof encodingOrCb === "function" ? encodingOrCb : cb;
		if (this._write) {
			this._write(chunk, enc, (err) => {
				if (err) this.emit("error", err);
				done?.(err);
			});
		} else {
			done?.();
		}
		return true;
	}

	end(chunkOrCb?: Uint8Array | string | (() => void), encodingOrCb?: string | (() => void), cb?: () => void): this {
		let done: (() => void) | undefined = cb;
		if (typeof chunkOrCb === "function") {
			done = chunkOrCb;
		} else if (chunkOrCb !== undefined) {
			if (typeof encodingOrCb === "function") done = encodingOrCb;
			this.write(chunkOrCb, typeof encodingOrCb === "string" ? encodingOrCb : "utf8");
		}
		this.writableEnded = true;
		this.writableFinished = true;
		this.emit("finish");
		this.emit("close");
		done?.();
		return this;
	}

	destroy(err?: Error): this {
		if (err) this.emit("error", err);
		this.emit("close");
		return this;
	}
}

export class Duplex extends Readable {
	writable = true;
	writableEnded = false;
	writableFinished = false;
	write(_chunk: Uint8Array | string, encodingOrCb?: string | ((err?: Error | null) => void), cb?: (err?: Error | null) => void): boolean {
		const done = typeof encodingOrCb === "function" ? encodingOrCb : cb;
		done?.();
		return true;
	}
	end(chunkOrCb?: Uint8Array | string | (() => void), _encodingOrCb?: string | (() => void), cb?: () => void): this {
		const done = typeof chunkOrCb === "function" ? chunkOrCb : cb;
		this.writableEnded = true;
		this.emit("finish");
		done?.();
		return this;
	}
}

export class Transform extends Duplex {
	_transform?: (chunk: Uint8Array | string, enc: string, cb: (err?: Error | null, data?: Uint8Array | string) => void) => void;
	_flush?: (cb: (err?: Error | null, data?: Uint8Array | string) => void) => void;

	constructor(opts?: {
		transform?: (chunk: Uint8Array | string, enc: string, cb: (err?: Error | null, data?: Uint8Array | string) => void) => void;
		flush?: (cb: (err?: Error | null, data?: Uint8Array | string) => void) => void;
	}) {
		super();
		if (opts?.transform) this._transform = opts.transform;
		if (opts?.flush) this._flush = opts.flush;
	}

	override write(chunk: Uint8Array | string, encodingOrCb?: string | ((err?: Error | null) => void), cb?: (err?: Error | null) => void): boolean {
		const enc = typeof encodingOrCb === "string" ? encodingOrCb : "utf8";
		const done = typeof encodingOrCb === "function" ? encodingOrCb : cb;
		if (this._transform) {
			this._transform(chunk, enc, (err, out) => {
				if (out !== undefined) this.push(out);
				if (err) this.emit("error", err);
				done?.(err);
			});
		} else {
			this.push(chunk, enc);
			done?.();
		}
		return true;
	}

	override end(chunkOrCb?: Uint8Array | string | (() => void), encodingOrCb?: string | (() => void), cb?: () => void): this {
		let done = cb;
		if (typeof chunkOrCb === "function") done = chunkOrCb;
		else if (chunkOrCb !== undefined) {
			if (typeof encodingOrCb === "function") done = encodingOrCb;
			this.write(chunkOrCb, typeof encodingOrCb === "string" ? encodingOrCb : "utf8");
		}
		if (this._flush) {
			this._flush((err, out) => {
				if (out !== undefined) this.push(out);
				this.push(null);
				if (err) this.emit("error", err);
				done?.();
			});
		} else {
			this.push(null);
			done?.();
		}
		this.writableEnded = true;
		this.emit("finish");
		return this;
	}
}

export class PassThrough extends Transform {}

export function finished(stream: Stream, cb?: (err?: Error) => void): () => void {
	let called = false;
	const done = (err?: Error) => {
		if (called) return;
		called = true;
		cb?.(err);
	};
	stream.once("end", () => done());
	stream.once("finish", () => done());
	stream.once("close", () => done());
	stream.once("error", (e) => done(e as Error));
	return () => { called = true; };
}

export function pipeline(...args: unknown[]): Stream {
	const cb = typeof args[args.length - 1] === "function" ? (args.pop() as (err?: Error) => void) : undefined;
	const streams = args as Stream[];
	for (let i = 0; i < streams.length - 1; i++) {
		streams[i]!.pipe(streams[i + 1] as Writable);
	}
	const last = streams[streams.length - 1]!;
	if (cb) finished(last, cb);
	return last;
}

export function createStreamModule(): Record<string, unknown> {
	const s = Stream as unknown as Record<string, unknown>;
	s.Stream = Stream;
	s.Readable = Readable;
	s.Writable = Writable;
	s.Duplex = Duplex;
	s.Transform = Transform;
	s.PassThrough = PassThrough;
	s.pipeline = pipeline;
	s.finished = finished;
	s.promises = {
		pipeline: (...streams: Stream[]) => new Promise<void>((res, rej) => {
			pipeline(...streams, (err?: Error) => (err ? rej(err) : res()));
		}),
		finished: (stream: Stream) => new Promise<void>((res, rej) => {
			finished(stream, (err?: Error) => (err ? rej(err) : res()));
		}),
	};
	return s;
}
