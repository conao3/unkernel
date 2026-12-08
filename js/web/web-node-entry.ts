// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A guest Node.js program's worker in browsers (started by web/node-exec.ts).

import { serveNodeProgram } from "../core/node-program.ts";
import type { NodeFromProgram, NodeToProgram } from "../core/node-protocol.ts";

const scope = globalThis as unknown as {
	postMessage(msg: NodeFromProgram, transfer: Transferable[]): void;
	addEventListener(type: "message", fn: (e: MessageEvent<NodeToProgram>) => void): void;
};
serveNodeProgram({
	post: (msg, transfer) => scope.postMessage(msg, transfer ?? []),
	listen: (handler) => scope.addEventListener("message", (e) => handler(e.data)),
});
