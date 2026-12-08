// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Guest Node.js programs on Node host (core/node-exec.ts): each in a
// worker_threads Worker running node-entry.ts.

import { Worker } from "node:worker_threads";
import type { Vsock } from "../core/vsock.ts";
import { serveNodeProgramsWith, type NodeExecOptions, type NodeExecServer } from "../core/node-exec.ts";
import type { NodeFromProgram, NodeProgramEndpoint } from "../core/node-protocol.ts";

export function spawnNodeJsWorker(): NodeProgramEndpoint {
	const w = new Worker(new URL("./node-entry.ts", import.meta.url), { name: "unkernel-node", execArgv: [] });
	return {
		post: (msg, transfer) => w.postMessage(msg, transfer),
		listen(h) {
			w.on("message", (m: NodeFromProgram) => h.message(m));
			w.on("error", h.error);
			w.on("exit", () => h.exit());
			w.unref();
		},
		terminate: () => void w.terminate(),
	};
}

/** Run guest Node.js programs (kwnode, vsock port 1022) on this host's JS engine. */
export function serveNodePrograms(vsock: Vsock, opts: NodeExecOptions = {}): NodeExecServer {
	return serveNodeProgramsWith(vsock, { ...opts, spawn: spawnNodeJsWorker });
}
