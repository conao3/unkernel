// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Guest Node.js programs in browsers (core/node-exec.ts): each in a module
// Web Worker running web-node-entry.ts.

import type { Vsock } from "../core/vsock.ts";
import { serveNodeProgramsWith, type NodeExecOptions, type NodeExecServer } from "../core/node-exec.ts";
import type { NodeFromProgram, NodeProgramEndpoint } from "../core/node-protocol.ts";

let blobUrl: string | undefined;

/** @internal The dist's Node program worker: its code (inlined by the build) as a Blob URL. */
export function inlineNodeUrl(code: string): URL {
	blobUrl = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
	return new URL(blobUrl);
}

export function spawnWebNodeWorker(): NodeProgramEndpoint {
	blobUrl = undefined;
	const w = new Worker(new URL("./web-node-entry.ts", import.meta.url), { type: "module", name: "unkernel-node" });
	const url = blobUrl as string | undefined;
	const revoke = () => {
		if (url) URL.revokeObjectURL(url);
	};
	w.addEventListener("message", revoke, { once: true });
	w.addEventListener("error", revoke, { once: true });
	let onExit: (() => void) | undefined;
	return {
		post: (msg, transfer) => w.postMessage(msg, transfer ?? []),
		listen(h) {
			onExit = h.exit;
			w.addEventListener("message", (e: MessageEvent<NodeFromProgram>) => h.message(e.data));
			w.addEventListener("messageerror", () => h.error(new Error("a message from a Node worker could not be read")));
			w.addEventListener("error", (e) => {
				e.preventDefault();
				h.error(new Error(e.message || "a Node worker failed to start"));
			});
		},
		terminate: () => {
			w.terminate();
			const exit = onExit;
			onExit = undefined;
			exit?.();
		},
	};
}

/** Run guest Node.js programs (kwnode, vsock port 1022) in Web Workers. */
export function serveNodePrograms(vsock: Vsock, opts: NodeExecOptions = {}): NodeExecServer {
	return serveNodeProgramsWith(vsock, { ...opts, spawn: spawnWebNodeWorker });
}
