// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Unit tests for the kwnode binary wire encoder and SharedArrayBuffer channel helpers.

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
	NCH_DATA, NCH_INITIAL, NCH_MAX, NODE_EXEC_PORT, NODE_PROTOCOL_VERSION,
	NodeEnc, nodeChannelRoom, OP_EXIT, OP_FALLBACK, OP_REPLY, OP_START, R_READFILE,
} from "../js/core/node-protocol.ts";

describe("node-protocol", () => {
	test("constants match guest/src/kwnode.c wire contract", () => {
		assert.equal(NODE_EXEC_PORT, 1022);
		assert.equal(NODE_PROTOCOL_VERSION, 1);
		assert.equal(OP_START, 1);
		assert.equal(OP_REPLY, 2);
		assert.equal(OP_EXIT, 3);
		assert.equal(OP_FALLBACK, 4);
	});

	test("NodeEnc encodes little-endian header and scalar/string fields", () => {
		const frame = new NodeEnc(16)
			.u32(0x12345678)
			.i32(-42)
			.u64(0x0102030405060708n)
			.str("hello/日本語")
			.bytes(new Uint8Array([0xaa, 0xbb]))
			.frame(R_READFILE);

		const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
		assert.equal(dv.getUint32(0, true), R_READFILE);
		assert.equal(dv.getUint32(4, true), frame.byteLength - 8);
		assert.equal(dv.getUint32(8, true), 0x12345678);
		assert.equal(dv.getInt32(12, true), -42);
		assert.equal(dv.getBigUint64(16, true), 0x0102030405060708n);
		const slen = dv.getUint32(24, true);
		const text = new TextDecoder().decode(frame.subarray(28, 28 + slen));
		assert.equal(text, "hello/日本語");
		assert.deepEqual(Array.from(frame.subarray(28 + slen)), [0xaa, 0xbb]);
	});

	test("NodeEnc grows dynamically for large payloads", () => {
		const big = new Uint8Array(4096);
		for (let i = 0; i < big.length; i++) big[i] = i & 0xff;
		const frame = new NodeEnc(16).bytes(big).frame(OP_EXIT);
		const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
		assert.equal(dv.getUint32(0, true), OP_EXIT);
		assert.equal(dv.getUint32(4, true), 4096);
		assert.deepEqual(frame.subarray(8), big);
	});

	test("nodeChannelRoom grows SharedArrayBuffer up to NCH_MAX and rejects overflow", () => {
		const sab = new SharedArrayBuffer(NCH_INITIAL, { maxByteLength: NCH_MAX });
		assert.equal(nodeChannelRoom(sab, 1024), true);
		assert.equal(sab.byteLength, NCH_INITIAL);

		const need = NCH_INITIAL + 4096;
		assert.equal(nodeChannelRoom(sab, need), true);
		assert.ok(sab.byteLength >= NCH_DATA + need);

		assert.equal(nodeChannelRoom(sab, NCH_MAX), false);
	});
});
