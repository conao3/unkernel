// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// End-to-end verification and benchmark of host-accelerated Node.js execution
// (guest/src/kwnode.c, js/core/node-exec.ts, js/core/node-program.ts) on Alpine.
//
//   node test/node-host.ts [--worker] [--cpus N] [--app DIR]
//   KWNODE_BIN=/path/to/kwnode   use a prebuilt static aarch64 kwnode binary

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createKernel, nodeFs, serveNodePrograms } from "../js/node.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const worker = process.argv.includes("--worker");
const cpusIdx = process.argv.indexOf("--cpus");
const cpus = cpusIdx >= 0 ? Number(process.argv[cpusIdx + 1]) || undefined : (Number(process.env.UNKERNEL_TEST_CPUS) || undefined);
const appIdx = process.argv.indexOf("--app");
const appDir = appIdx >= 0 ? path.resolve(process.argv[appIdx + 1]!) : undefined;
const npmIdx = process.argv.indexOf("--npm");
const npmDir = npmIdx >= 0 ? path.resolve(process.argv[npmIdx + 1]!) : undefined;
const distro = path.join(path.resolve(process.env.UNKERNEL_TEST_DISTRO_DIR ?? path.join(root, "vendor/build/distro")), "alpine.erofs");
if (!existsSync(distro)) {
	console.error(`FAIL: missing ${distro}`);
	process.exit(1);
}

const dir = mkdtempSync(path.join(tmpdir(), "kwnode-"));
if (process.env.KWNODE_BIN && existsSync(process.env.KWNODE_BIN)) {
	copyFileSync(process.env.KWNODE_BIN, path.join(dir, "kwnode"));
} else {
	const zig = process.env.ZIG ?? "zig";
	execFileSync(zig, [
		"cc", "-target", "aarch64-linux-musl", "-mcpu=generic", "-static", "-O2", "-s",
		"-o", path.join(dir, "kwnode"), path.join(root, "guest/src/kwnode.c"),
	]);
}

const mounts: Record<string, { fs: ReturnType<typeof nodeFs>; readOnly?: boolean }> = {
	"/mnt/kw": { fs: nodeFs(dir), readOnly: true },
};
if (appDir && existsSync(appDir)) {
	mounts["/mnt/app"] = { fs: nodeFs(appDir), readOnly: true };
}
if (npmDir && existsSync(npmDir)) {
	mounts["/mnt/npm"] = { fs: nodeFs(npmDir), readOnly: true };
}

const vm = await createKernel({ distro, worker: worker || !!cpus, cpus, log: () => {}, mounts });
const srv = serveNodePrograms(vm.vsock!, { log: (m) => process.stderr.write(`${m}\n`) });
const sh = (cmd: string, input?: string) => vm.exec("sh", ["-c", cmd], { input, user: "root" });

let failed = 0;
async function check(name: string, cmd: string, want: { stdout?: string | RegExp; stderr?: RegExp; code: number }, input?: string) {
	const r = await sh(cmd, input);
	try {
		if (typeof want.stdout === "string") assert.equal(r.stdout, want.stdout);
		else if (want.stdout) assert.match(r.stdout, want.stdout);
		if (want.stderr) assert.match(r.stderr, want.stderr);
		assert.equal(r.exitCode, want.code);
		console.log(`ok   ${name}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${name}: ${(e as Error).message}\n  stdout: ${JSON.stringify(r.stdout)}\n  stderr: ${JSON.stringify(r.stderr)}\n  exit: ${r.exitCode}`);
	}
}

try {
	const setup = await sh(`set -e
		install -m 755 /mnt/kw/kwnode /usr/local/bin/node
		mkdir -p /tmp/nwork/sub
		cat > /tmp/nwork/hello.js <<'EOF'
const path = require("node:path");
const fs = require("node:fs");
fs.writeFileSync("/tmp/nwork/out.txt", "from-host:" + path.basename(__filename) + ":" + process.argv[2]);
console.log(fs.readFileSync("/tmp/nwork/out.txt", "utf8"));
EOF
		cat > /tmp/nwork/mod.mjs <<'EOF'
export const answer = 42;
export default { greeting: "hello-esm" };
EOF
		cat > /tmp/nwork/use-esm.js <<'EOF'
(async () => {
	const m = await import("./mod.mjs");
	console.log(m.default.greeting + ":" + m.answer);
})();
EOF
		cat > /tmp/nwork/fake-real-node.sh <<'EOF'
#!/bin/sh
echo "FALLBACK_OK:$*"
EOF
		chmod 755 /tmp/nwork/fake-real-node.sh
	`);
	assert.equal(setup.exitCode, 0, setup.stderr);

	await check("version", "node -v", { stdout: /^v22\./, code: 0 });
	await check("eval", `node -e 'console.log(21 * 2)'`, { stdout: "42\n", code: 0 });
	await check("print", `node -p 'Buffer.from("unkernel").toString("hex")'`, { stdout: "756e6b65726e656c\n", code: 0 });
	await check("fs+path+argv", `node /tmp/nwork/hello.js arg1 && cat /tmp/nwork/out.txt`, { stdout: "from-host:hello.js:arg1\nfrom-host:hello.js:arg1", code: 0 });
	await check("stdin eval", `node`, { stdout: "stdin-ok\n", code: 0 }, `console.log("stdin-ok");`);
	await check("crypto sha256+md5+sha512", `node -e 'const c=require("crypto"); console.log(c.createHash("sha256").update("abc").digest("hex"), c.createHash("md5").update("abc").digest("hex"), c.createHash("sha512").update("abc").digest("hex").slice(0, 16))'`, {
		stdout: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad 900150983cd24fb0d6963f7d28e17f72 ddaf35a193617aba\n",
		code: 0,
	});
	await check("zlib gzip+gunzip", `node -e 'const z=require("zlib"); const s="hello unkernel ".repeat(200); console.log(z.gunzipSync(z.gzipSync(s)).toString("utf8") === s)'`, { stdout: "true\n", code: 0 });
	await check("fs rmRf+link+fchmod", `node -e 'const fs=require("fs"); fs.mkdirSync("/tmp/nwork/rmtest/a/b",{recursive:true}); fs.writeFileSync("/tmp/nwork/rmtest/a/b/f","ok"); fs.linkSync("/tmp/nwork/rmtest/a/b/f","/tmp/nwork/rmtest/a/b/f2"); const fd=fs.openSync("/tmp/nwork/rmtest/a/b/f2","r"); fs.fchmodSync(fd,0o755); const m=fs.fstatSync(fd).mode&0o777; fs.closeSync(fd); fs.rmSync("/tmp/nwork/rmtest",{recursive:true,force:true}); console.log(m.toString(8), fs.existsSync("/tmp/nwork/rmtest"))'`, { stdout: "755 false\n", code: 0 });
	await check("dynamic import ESM", `cd /tmp/nwork && node use-esm.js`, { stdout: "hello-esm:42\n", code: 0 });
	await check("child_process.spawnSync", `node -e 'const cp=require("child_process"); console.log(cp.spawnSync("uname",["-s"],{encoding:"utf8"}).stdout.trim())'`, { stdout: "Linux\n", code: 0 });
	await check("exit code propagation", `node -e 'process.exit(7)'`, { code: 7 });
	await check("transparent fallback on --inspect", `KWNODE_REAL_NODE=/tmp/nwork/fake-real-node.sh node --inspect -e '1'`, { stdout: "FALLBACK_OK:--inspect -e 1\n", code: 0 });
	await check("transparent fallback on KWNODE_DISABLE=1", `KWNODE_DISABLE=1 KWNODE_REAL_NODE=/tmp/nwork/fake-real-node.sh node -v`, { stdout: "FALLBACK_OK:-v\n", code: 0 });

	if (appDir && existsSync(appDir)) {
		console.log("\n--- Testing TabBench workloads ---");
		const copyApp = await sh(`cp -a /mnt/app /tmp/app`);
		assert.equal(copyApp.exitCode, 0, copyApp.stderr);

		const tCpu0 = performance.now();
		const rCpu = await sh(`node /tmp/app/cpu.js 200`);
		const tCpu = performance.now() - tCpu0;
		console.log(`node-cpu (200): exit=${rCpu.exitCode} time=${tCpu.toFixed(1)}ms stdout=${rCpu.stdout.trim()} stderr=${rCpu.stderr.trim()}`);
		assert.equal(rCpu.exitCode, 0, rCpu.stderr);

		const tAcorn0 = performance.now();
		const rAcorn = await sh(`cd /tmp/app && node -e "const { parse } = require('acorn'); const src = require('fs').readFileSync('node_modules/react-dom/cjs/react-dom-client.production.js', 'utf8'); let n = 0; for (let i = 0; i < 30; i++) n += parse(src, { ecmaVersion: 'latest' }).body.length; console.log(n)"`);
		const tAcorn = performance.now() - tAcorn0;
		console.log(`acorn (30x): exit=${rAcorn.exitCode} time=${tAcorn.toFixed(1)}ms stdout=${rAcorn.stdout.trim()} stderr=${rAcorn.stderr.trim()}`);
		assert.equal(rAcorn.exitCode, 0, rAcorn.stderr);

		const tEslint0 = performance.now();
		const rEslint = await sh(`cd /tmp/app && node node_modules/eslint/bin/eslint.js node_modules/lodash/lodash.js >/dev/null`);
		const tEslint = performance.now() - tEslint0;
		console.log(`eslint (lodash): exit=${rEslint.exitCode} time=${tEslint.toFixed(1)}ms stderr=${rEslint.stderr.trim()}`);
		assert.equal(rEslint.exitCode, 0, rEslint.stderr);
	}

	if (npmDir && existsSync(npmDir)) {
		console.log("\n--- Testing TabBench npm-ci workload ---");
		const copyNpm = await sh(`cp -a /mnt/npm /tmp/npmwork`);
		assert.equal(copyNpm.exitCode, 0, copyNpm.stderr);

		const tCi0 = performance.now();
		const rCi = await sh(`cd /tmp/npmwork/app && node ../npm/bin/npm-cli.js ci --offline --cache ../npm-cache --ignore-scripts --no-audit --no-fund --no-update-notifier --progress=false`);
		const tCi = performance.now() - tCi0;
		console.log(`npm-ci (170 pkgs): exit=${rCi.exitCode} time=${tCi.toFixed(1)}ms stdout=${rCi.stdout.trim()} stderr=${rCi.stderr.trim()}`);
		assert.equal(rCi.exitCode, 0, rCi.stderr);
		assert.match(rCi.stdout, /added \d+ packages/);

		const rPostEslint = await sh(`cd /tmp/npmwork/app && node node_modules/eslint/bin/eslint.js node_modules/lodash/lodash.js`);
		assert.equal(rPostEslint.exitCode, 0, rPostEslint.stderr);
		assert.ok(rPostEslint.stdout.includes("lodash.js"), "post-npm-ci eslint should run on freshly installed node_modules");
		console.log(`ok   post-npm-ci eslint verification (${rPostEslint.stdout.length} bytes)`);
	}

	console.log("stats:", JSON.stringify(srv.stats));
} finally {
	srv.close();
	await vm.stop();
	rmSync(dir, { recursive: true, force: true });
}
if (failed) process.exit(1);
