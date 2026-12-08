// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Reproducible TabBench Node.js benchmark comparing all 4 Node.js workloads:
//   1. Native host Node.js (baseline 1.0x)
//   2. unkernel + emulated aarch64 Node.js (before Issue #233)
//   3. unkernel + kwnode host-accelerated Node.js (inline, worker 1-CPU, worker 4-CPU)
//
// Workloads match leaningtech/tabbench config.json verbatim:
//   - node-cpu: node cpu.js 200
//   - acorn:    30x parse of react-dom-client.production.js
//   - eslint:   ESLint 9.39.1 linting lodash.js with eslint.config.mjs
//   - npm-ci:   npm@10.9.2 ci --offline --cache ../npm-cache --ignore-scripts ...

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { cpus as hostCpus, totalmem, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createKernel, nodeFs, serveNodePrograms } from "../js/node.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const npmDir = path.resolve(process.env.TABBENCH_NPM ?? "/tmp/tabbench-npm");
const appDir = path.resolve(process.env.TABBENCH_APP ?? path.join(npmDir, "app"));
const kwnodeBin = path.resolve(process.env.KWNODE_BIN ?? "/tmp/kwnode");
const nodeArm64Tar = process.env.NODE_ARM64_TAR ? path.resolve(process.env.NODE_ARM64_TAR) : undefined;
const distro = path.join(path.resolve(process.env.UNKERNEL_TEST_DISTRO_DIR ?? path.join(root, "vendor/build/distro")), "alpine.erofs");
const runs = Number(process.env.BENCH_RUNS ?? 5);
const hasNpm = existsSync(path.join(npmDir, "npm/bin/npm-cli.js")) && existsSync(path.join(npmDir, "npm-cache"));

if (!existsSync(appDir)) throw new Error(`Missing TABBENCH_APP=${appDir}`);
if (!existsSync(kwnodeBin)) throw new Error(`Missing KWNODE_BIN=${kwnodeBin}`);
if (!existsSync(distro)) throw new Error(`Missing distro=${distro}`);

interface Workload {
	name: string;
	nativeArgs: string[];
	guestCmd: string;
	useNpmWork?: boolean;
	check: (out: string) => void;
}

let nativeEslintNorm = "";
const WORKLOADS: Workload[] = [
	{
		name: "node-cpu",
		nativeArgs: ["cpu.js", "200"],
		guestCmd: "cd /tmp/work/app && node cpu.js 200",
		check: (out) => assert.equal(out.trim(), "3841817951"),
	},
	{
		name: "acorn",
		nativeArgs: ["-e", "const { parse } = require('acorn'); const src = require('fs').readFileSync('node_modules/react-dom/cjs/react-dom-client.production.js', 'utf8'); let n = 0; for (let i = 0; i < 30; i++) n += parse(src, { ecmaVersion: 'latest' }).body.length; console.log(n)"],
		guestCmd: `cd /tmp/work/app && node -e "const { parse } = require('acorn'); const src = require('fs').readFileSync('node_modules/react-dom/cjs/react-dom-client.production.js', 'utf8'); let n = 0; for (let i = 0; i < 30; i++) n += parse(src, { ecmaVersion: 'latest' }).body.length; console.log(n)"`,
		check: (out) => assert.equal(out.trim(), "18720"),
	},
	{
		name: "eslint",
		nativeArgs: ["node_modules/eslint/bin/eslint.js", "node_modules/lodash/lodash.js"],
		guestCmd: "cd /tmp/work/app && node node_modules/eslint/bin/eslint.js node_modules/lodash/lodash.js",
		check: (out) => assert.equal(out.replaceAll("/tmp/work/app", "/APP"), nativeEslintNorm),
	},
	...(hasNpm ? [{
		name: "npm-ci",
		nativeArgs: ["../npm/bin/npm-cli.js", "ci", "--offline", "--cache", "../npm-cache", "--ignore-scripts", "--no-audit", "--no-fund", "--no-update-notifier", "--progress=false"],
		guestCmd: "cd /tmp/work/app && node ../npm/bin/npm-cli.js ci --offline --cache ../npm-cache --ignore-scripts --no-audit --no-fund --no-update-notifier --progress=false",
		useNpmWork: true,
		check: (out: string) => assert.match(out, /added \d+ packages/),
	}] : []),
];

const median = (xs: number[]) => {
	const s = xs.slice().sort((a, b) => a - b);
	return s[s.length >> 1]!;
};

console.log("=== Environment ===");
console.log(`node: ${process.version}`);
console.log(`cpus: ${hostCpus().length} x ${hostCpus()[0]?.model ?? "unknown"}`);
console.log(`ram:  ${(totalmem() / (1024 ** 3)).toFixed(1)} GiB`);
try { console.log(`uptime: ${execFileSync("uptime", { encoding: "utf8" }).trim()}`); } catch {}
try { console.log(`uname:  ${execFileSync("uname", ["-a"], { encoding: "utf8" }).trim()}`); } catch {}
console.log(`runs per workload: ${runs} (npm-ci included: ${hasNpm})\n`);

// 1. Native baseline (isolated copy so npm-ci never mutates source fixtures)
const nativeWork = mkdtempSync(path.join(tmpdir(), "kwnode-native-"));
if (hasNpm) cpSync(npmDir, nativeWork, { recursive: true });
else cpSync(appDir, path.join(nativeWork, "app"), { recursive: true });
const nativeApp = path.join(nativeWork, "app");
const nativeTimes: Record<string, number[]> = {};
try {
	for (const w of WORKLOADS) {
		const times: number[] = [];
		const nRuns = w.name === "npm-ci" ? Math.min(runs, 3) : runs;
		for (let i = 0; i < nRuns; i++) {
			const t0 = performance.now();
			const out = execFileSync(process.execPath, w.nativeArgs, { cwd: nativeApp, encoding: "utf8" });
			const dt = performance.now() - t0;
			if (w.name === "eslint" && i === 0) nativeEslintNorm = out.replaceAll(nativeApp, "/APP");
			w.check(out.replaceAll(nativeApp, "/tmp/work/app"));
			times.push(dt);
		}
		nativeTimes[w.name] = times;
		console.log(`native          ${w.name.padEnd(10)} median=${median(times).toFixed(1)}ms  trials=[${times.map((x) => x.toFixed(1)).join(", ")}]`);
	}
} finally {
	rmSync(nativeWork, { recursive: true, force: true });
}

async function benchGuest(label: string, opts: { worker: boolean; cpus?: number; kwnode: boolean }) {
	const tmp = mkdtempSync(path.join(tmpdir(), "kwnode-bench-"));
	copyFileSync(kwnodeBin, path.join(tmp, "kwnode"));
	if (!opts.kwnode && nodeArm64Tar && existsSync(nodeArm64Tar)) {
		copyFileSync(nodeArm64Tar, path.join(tmp, "node-aarch64.tar.gz"));
	}
	const mounts: Record<string, { fs: ReturnType<typeof nodeFs>; readOnly?: boolean }> = {
		"/mnt/kw": { fs: nodeFs(tmp), readOnly: true },
		"/mnt/work": { fs: nodeFs(hasNpm ? npmDir : appDir), readOnly: true },
	};
	const vm = await createKernel({
		distro,
		worker: opts.worker,
		cpus: opts.cpus,
		log: () => {},
		mounts,
	});
	const srv = opts.kwnode ? serveNodePrograms(vm.vsock!) : undefined;
	const sh = (cmd: string) => vm.exec("sh", ["-c", cmd], { user: "root" });
	const results: Record<string, number[]> = {};
	try {
		const copyCmd = hasNpm ? "cp -a /mnt/work /tmp/work" : "mkdir -p /tmp/work && cp -a /mnt/work /tmp/work/app";
		if (opts.kwnode) {
			const r = await sh(`install -m 755 /mnt/kw/kwnode /usr/local/bin/node && ${copyCmd}`);
			assert.equal(r.exitCode, 0, r.stderr);
		} else {
			const r = await sh(`mkdir -p /opt/node && tar xzf /mnt/kw/node-aarch64.tar.gz -C /opt && ${copyCmd}`);
			assert.equal(r.exitCode, 0, r.stderr);
		}
		const envPrefix = opts.kwnode ? "" : "export PATH=/opt/node/bin:$PATH LD_LIBRARY_PATH=/opt/node/lib; ";
		for (const w of WORKLOADS) {
			const nRuns = !opts.kwnode ? (w.name === "npm-ci" ? 1 : Math.min(runs, 3)) : (w.name === "npm-ci" ? Math.min(runs, 3) : runs);
			const times: number[] = [];
			for (let i = 0; i < nRuns; i++) {
				const t0 = performance.now();
				const r = await sh(envPrefix + w.guestCmd);
				const dt = performance.now() - t0;
				assert.equal(r.exitCode, 0, `${label} ${w.name}: ${r.stderr}`);
				w.check(r.stdout);
				times.push(dt);
			}
			results[w.name] = times;
			const ratio = median(times) / median(nativeTimes[w.name]!);
			console.log(`${label.padEnd(15)} ${w.name.padEnd(10)} median=${median(times).toFixed(1)}ms (${ratio.toFixed(2)}x)  trials=[${times.map((x) => x.toFixed(1)).join(", ")}]`);
			// After npm-ci, verify eslint produces byte-identical output on the freshly installed node_modules.
			if (w.name === "npm-ci") {
				const checkR = await sh(envPrefix + "cd /tmp/work/app && node node_modules/eslint/bin/eslint.js node_modules/lodash/lodash.js");
				assert.equal(checkR.exitCode, 0, `${label} post-npm-ci eslint: ${checkR.stderr}`);
				assert.equal(checkR.stdout.replaceAll("/tmp/work/app", "/APP"), nativeEslintNorm);
			}
		}
		if (srv) console.log(`${label} stats: ${JSON.stringify(srv.stats)}`);
	} finally {
		srv?.close();
		await vm.stop();
		rmSync(tmp, { recursive: true, force: true });
	}
	return results;
}

console.log("\n=== unkernel + kwnode (host-accelerated) ===");
const rInline = await benchGuest("kwnode-inline", { worker: false, kwnode: true });
const rWorker1 = await benchGuest("kwnode-worker1", { worker: true, cpus: 1, kwnode: true });
const rWorker4 = await benchGuest("kwnode-worker4", { worker: true, cpus: 4, kwnode: true });

let rEmu4: Record<string, number[]> | undefined;
if (nodeArm64Tar && existsSync(nodeArm64Tar)) {
	console.log("\n=== unkernel + emulated aarch64 node (baseline) ===");
	rEmu4 = await benchGuest("emu-worker4", { worker: true, cpus: 4, kwnode: false });
}

console.log("\n=== Summary (Ratio to Native, lower is faster) ===");
const bp: Record<string, string> = { "node-cpu": "5.10x", acorn: "1.40x", eslint: "2.30x", "npm-ci": "9.60x" };
console.log("| Workload | Native | kwnode (inline) | kwnode (worker 1) | kwnode (worker 4) | Emulated (4 CPU) | BrowserPod (TabBench ref) |");
console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
for (const w of WORKLOADS) {
	const nat = median(nativeTimes[w.name]!);
	const fmt = (m?: Record<string, number[]>) => {
		if (!m || !m[w.name]) return "n/a";
		const v = median(m[w.name]!);
		return `${(v / nat).toFixed(2)}x (${v.toFixed(0)}ms)`;
	};
	console.log(`| ${w.name} | 1.00x (${nat.toFixed(0)}ms) | ${fmt(rInline)} | ${fmt(rWorker1)} | ${fmt(rWorker4)} | ${fmt(rEmu4)} | ${bp[w.name]} |`);
}
