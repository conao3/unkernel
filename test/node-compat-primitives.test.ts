// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Unit tests for zero-dependency universal Node.js primitives (Buffer, path, events, stream).

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { createBufferModule, KwBuffer } from "../js/core/node-compat/buffer.ts";
import { EventEmitter } from "../js/core/node-compat/events.ts";
import { createPathModule } from "../js/core/node-compat/path.ts";
import { PassThrough, Readable, Transform, Writable, createStreamModule } from "../js/core/node-compat/stream.ts";

describe("node-compat buffer", () => {
	test("encodes and decodes utf8, hex, base64, base64url, latin1", () => {
		const b = KwBuffer.from("unkernel/日本語", "utf8");
		assert.equal(b.toString("utf8"), "unkernel/日本語");
		const hex = b.toString("hex");
		assert.deepEqual(KwBuffer.from(hex, "hex"), b);
		const b64 = b.toString("base64");
		assert.deepEqual(KwBuffer.from(b64, "base64"), b);
		const raw = KwBuffer.from([0x00, 0x7f, 0x80, 0xff]);
		assert.equal(raw.toString("latin1").length, 4);
		assert.deepEqual(KwBuffer.from(raw.toString("latin1"), "latin1"), raw);
		assert.equal(createBufferModule().Buffer, KwBuffer);
	});

	test("concat, alloc, equals, compare, indexOf", () => {
		const a = KwBuffer.from("foo");
		const b = KwBuffer.from("bar");
		const c = KwBuffer.concat([a, b]);
		assert.equal(c.toString("utf8"), "foobar");
		assert.equal(c.equals(KwBuffer.from("foobar")), true);
		assert.equal(KwBuffer.compare(a, b) > 0, true);
		assert.equal(c.indexOf("bar"), 3);
		assert.equal(KwBuffer.alloc(4, 0x41).toString("utf8"), "AAAA");
	});
});

describe("node-compat path", () => {
	const p = createPathModule(() => "/work/app");

	test("resolve, join, normalize, relative", () => {
		assert.equal(p.resolve("src", "../lib/index.js"), "/work/app/lib/index.js");
		assert.equal(p.join("/a/b/", "..", "c//d"), "/a/c/d");
		assert.equal(p.normalize("/a/./b/../c"), "/a/c");
		assert.equal(p.relative("/work/app/a/b", "/work/app/c/d"), "../../c/d");
		assert.equal(p.isAbsolute("/tmp"), true);
		assert.equal(p.isAbsolute("tmp"), false);
	});

	test("dirname, basename, extname, parse, format", () => {
		assert.equal(p.dirname("/a/b/c.js"), "/a/b");
		assert.equal(p.basename("/a/b/c.js", ".js"), "c");
		assert.equal(p.extname("/a/b/c.tar.gz"), ".gz");
		const parsed = p.parse("/a/b/c.js");
		assert.deepEqual(parsed, { root: "/", dir: "/a/b", base: "c.js", ext: ".js", name: "c" });
		assert.equal(p.format(parsed), "/a/b/c.js");
	});
});

describe("node-compat events", () => {
	test("on, once, off, prependListener, EventEmitter.once", async () => {
		const ee = new EventEmitter();
		const seen: string[] = [];
		const f1 = (v: unknown) => seen.push(`1:${v}`);
		const f2 = (v: unknown) => seen.push(`2:${v}`);
		ee.on("x", f1);
		ee.prependListener("x", f2);
		ee.once("x", (v) => seen.push(`once:${v}`));
		ee.emit("x", "a");
		ee.off("x", f1);
		ee.emit("x", "b");
		assert.deepEqual(seen, ["2:a", "1:a", "once:a", "2:b"]);

		const p = EventEmitter.once(ee, "done");
		queueMicrotask(() => ee.emit("done", 42));
		assert.deepEqual(await p, [42]);
	});

	test("subclass overriding addListener->on and on->super.on does not recurse (minipass pattern)", () => {
		class MinipassLike extends EventEmitter {
			override addListener(ev: string | symbol, fn: (...a: unknown[]) => void): this {
				return this.on(ev, fn);
			}
			override on(ev: string | symbol, fn: (...a: unknown[]) => void): this {
				return super.on(ev, fn);
			}
		}
		const m = new MinipassLike();
		let got = 0;
		m.addListener("data", (n) => { got = n as number; });
		m.emit("data", 99);
		assert.equal(got, 99);
	});
});

describe("node-compat stream", () => {
	test("Readable -> Transform -> Writable pipe and PassThrough", async () => {
		const out: string[] = [];
		const r = new Readable();
		const up = new Transform({
			transform(chunk, _enc, cb) {
				cb(null, KwBuffer.from(chunk).toString("utf8").toUpperCase());
			},
		});
		const pt = new PassThrough();
		const w = new Writable({
			write(chunk, _enc, cb) {
				out.push(typeof chunk === "string" ? chunk : KwBuffer.from(chunk).toString("utf8"));
				cb();
			},
		});
		const done = new Promise<void>((resolve) => { w.once("finish", () => resolve()); });
		r.pipe(up).pipe(pt).pipe(w);
		r.push("hello ");
		r.push("world");
		r.push(null);
		await done;
		assert.equal(out.join(""), "HELLO WORLD");
		assert.equal(typeof createStreamModule().pipeline, "function");
	});
});
