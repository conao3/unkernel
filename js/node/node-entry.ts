// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A guest Node.js program's worker thread on Node (started by node-exec.ts).

import { parentPort } from "node:worker_threads";
import { serveNodeProgram } from "../core/node-program.ts";

const port = parentPort;
if (!port) throw new Error("unkernel: a host Node worker runs only in a worker thread");
serveNodeProgram({
	post: (msg, transfer) => port.postMessage(msg, transfer),
	listen: (handler) => port.on("message", handler),
});
