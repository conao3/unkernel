// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Zero-dependency CommonJS + ESM module loader backed by GuestRpc with
// compound R_RESOLVE_BATCH fast-path resolution. Universal.

import { KwBuffer } from "./buffer.ts";
import { FallbackRequest, type ProcessHandle } from "./builtins.ts";
import type { PathModule } from "./path.ts";
import type { GuestRpc } from "./rpc.ts";

const utf8d = new TextDecoder();
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (...vals: unknown[]) => Promise<unknown>;

export interface CjsModule {
	id: string;
	filename: string;
	path: string;
	exports: unknown;
	loaded: boolean;
	parent: CjsModule | null;
	children: CjsModule[];
	paths: string[];
	require: RequireFn;
}

export interface RequireFn {
	(id: string): unknown;
	resolve: ((id: string, opts?: { paths?: string[] }) => string) & { paths: (req: string) => string[] | null };
	cache: Record<string, CjsModule>;
	extensions: Record<string, (m: CjsModule, filename: string) => void>;
	main: CjsModule | undefined;
}

interface PkgJson {
	name?: string;
	main?: string;
	module?: string;
	type?: string;
	exports?: unknown;
	imports?: Record<string, unknown>;
}

/**
 * Strip UTF-8 BOM and hashbang line (#!/usr/bin/env node).
 */
function stripHeader(src: string): string {
	let s = src.charCodeAt(0) === 0xfeff ? src.slice(1) : src;
	if (s.startsWith("#!")) {
		const nl = s.indexOf("\n");
		s = nl >= 0 ? s.slice(nl) : "";
	}
	return s;
}

/**
 * Token-aware rewrite of dynamic `import(` -> `__kw_import__(` and
 * `import.meta` -> `__kw_meta__`, skipping strings, comments, and template literals.
 */
function rewriteDynamicImportAndMeta(src: string): string {
	if (!src.includes("import")) return src;
	let out = "";
	let i = 0;
	const n = src.length;
	const isId = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
	let last = 0;
	while (i < n) {
		const c = src.charCodeAt(i);
		// Line comment
		if (c === 47 && src.charCodeAt(i + 1) === 47) {
			i += 2;
			while (i < n && src.charCodeAt(i) !== 10) i++;
			continue;
		}
		// Block comment
		if (c === 47 && src.charCodeAt(i + 1) === 42) {
			i += 2;
			while (i < n && !(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47)) i++;
			i += 2;
			continue;
		}
		// Single or double quoted string
		if (c === 34 || c === 39) {
			const q = c;
			i++;
			while (i < n) {
				const ch = src.charCodeAt(i++);
				if (ch === 92) { i++; continue; }
				if (ch === q) break;
			}
			continue;
		}
		// Template literal (simplified: skip non-interpolated parts; handle ${...} by recursing)
		if (c === 96) {
			i++;
			while (i < n) {
				const ch = src.charCodeAt(i++);
				if (ch === 92) { i++; continue; }
				if (ch === 96) break;
				if (ch === 36 && src.charCodeAt(i) === 123) {
					// ${ ... }
					i++;
					let depth = 1;
					const exprStart = i;
					while (i < n && depth > 0) {
						const ec = src.charCodeAt(i);
						if (ec === 123) depth++;
						else if (ec === 125) depth--;
						else if (ec === 34 || ec === 39) {
							const q = ec;
							i++;
							while (i < n) {
								const sc = src.charCodeAt(i++);
								if (sc === 92) { i++; continue; }
								if (sc === q) break;
							}
							continue;
						}
						if (depth > 0) i++;
					}
					const expr = src.slice(exprStart, i);
					const rew = rewriteDynamicImportAndMeta(expr);
					if (rew !== expr) {
						out += src.slice(last, exprStart) + rew;
						last = i;
					}
					i++;
				}
			}
			continue;
		}
		// Check for `import` keyword
		if (c === 105 && src.startsWith("import", i)) {
			const prev = i > 0 ? src.charCodeAt(i - 1) : 0;
			const next = i + 6 < n ? src.charCodeAt(i + 6) : 0;
			if (!isId(prev) && prev !== 46 && !isId(next)) {
				let j = i + 6;
				while (j < n && (src.charCodeAt(j) === 32 || src.charCodeAt(j) === 9 || src.charCodeAt(j) === 10 || src.charCodeAt(j) === 13)) j++;
				if (src.charCodeAt(j) === 40) { // import(
					out += src.slice(last, i) + "__kw_import__(";
					last = j + 1;
					i = j + 1;
					continue;
				}
				if (src.charCodeAt(j) === 46 && src.startsWith("meta", j + 1) && !isId(src.charCodeAt(j + 5))) { // import.meta
					out += src.slice(last, i) + "__kw_meta__";
					last = j + 5;
					i = j + 5;
					continue;
				}
			}
		}
		i++;
	}
	return last === 0 ? src : out + src.slice(last);
}

/**
 * Lightweight zero-dependency ESM -> executable async module body compiler.
 * Supports static imports, named/default/star exports, re-exports, dynamic import(), import.meta.
 */
function transformEsmToBody(raw: string): string {
	const src = stripHeader(raw);
	const lines = src.split("\n");
	const out: string[] = [];
	let impIdx = 0;

	// Join multi-line import/export statements at top level (simple brace tracking).
	const stmts: string[] = [];
	let acc = "";
	let braceDepth = 0;
	let inImportExport = false;

	for (const line of lines) {
		const trimmed = line.trim();
		if (!inImportExport && (/^(import|export)\b/.test(trimmed)) && !/^import\s*\(/.test(trimmed) && !/^import\.meta\b/.test(trimmed)) {
			acc = line;
			braceDepth = 0;
			for (const ch of line) {
				if (ch === "{") braceDepth++;
				else if (ch === "}") braceDepth--;
			}
			const isBlockExport = /^export\s+(default\s+)?(async\s+)?(function|class)\b/.test(trimmed) ||
				/^export\s+(const|let|var)\b/.test(trimmed) ||
				/^export\s+default\b/.test(trimmed);
			if (!isBlockExport && (braceDepth > 0 || (/^import\b/.test(trimmed) && !/["'`]/.test(trimmed)))) {
				inImportExport = true;
			} else {
				stmts.push(acc);
				acc = "";
			}
		} else if (inImportExport) {
			acc += "\n" + line;
			for (const ch of line) {
				if (ch === "{") braceDepth++;
				else if (ch === "}") braceDepth--;
			}
			if (braceDepth <= 0 && (/from\s*["'`]/.test(acc) || /;/.test(trimmed) || /^import\s*["'`]/.test(acc.trim()))) {
				stmts.push(acc);
				acc = "";
				inImportExport = false;
			}
		} else {
			stmts.push(line);
		}
	}
	if (acc) stmts.push(acc);

	const parseNamedList = (inner: string): Array<[string, string]> => {
		const cleaned = inner.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
		return cleaned.split(",").map((s) => s.trim()).filter(Boolean).map((item) => {
			const m = item.match(/^(\S+)\s+as\s+(\S+)$/);
			return m ? [m[1]!, m[2]!] : [item, item];
		});
	};
	const deferredExports: Array<[string, string]> = [];

	for (const stmt of stmts) {
		const t = stmt.trim();
		// import "spec"
		let m = t.match(/^import\s+["']([^"']+)["']\s*;?$/);
		if (m) {
			out.push(`await __kw_import__(${JSON.stringify(m[1])});`);
			continue;
		}
		// import * as ns from "spec"
		m = t.match(/^import\s+\*\s+as\s+([\w$]+)\s+from\s+["']([^"']+)["']\s*;?$/);
		if (m) {
			out.push(`const ${m[1]} = await __kw_import__(${JSON.stringify(m[2])});`);
			continue;
		}
		// import def, * as ns from "spec"
		m = t.match(/^import\s+([\w$]+)\s*,\s*\*\s+as\s+([\w$]+)\s+from\s+["']([^"']+)["']\s*;?$/);
		if (m) {
			const v = `__m${impIdx++}`;
			out.push(`const ${v} = await __kw_import__(${JSON.stringify(m[3])}); const ${m[1]} = ${v}.default ?? ${v}; const ${m[2]} = ${v};`);
			continue;
		}
		// import def, { ... } from "spec"
		m = t.match(/^import\s+([\w$]+)\s*,\s*\{([\s\S]*?)\}\s+from\s+["']([^"']+)["']\s*;?$/);
		if (m) {
			const v = `__m${impIdx++}`;
			const binds = parseNamedList(m[2]!).map(([k, a]) => `${k}: ${a}`).join(", ");
			out.push(`const ${v} = await __kw_import__(${JSON.stringify(m[3])}); const ${m[1]} = ${v}.default ?? ${v}; const { ${binds} } = ${v};`);
			continue;
		}
		// import { ... } from "spec"
		m = t.match(/^import\s+\{([\s\S]*?)\}\s+from\s+["']([^"']+)["']\s*;?$/);
		if (m) {
			const v = `__m${impIdx++}`;
			const binds = parseNamedList(m[1]!).map(([k, a]) => `${k}: ${a}`).join(", ");
			out.push(`const ${v} = await __kw_import__(${JSON.stringify(m[2])}); const { ${binds} } = ${v};`);
			continue;
		}
		// import def from "spec"
		m = t.match(/^import\s+([\w$]+)\s+from\s+["']([^"']+)["']\s*;?$/);
		if (m) {
			const v = `__m${impIdx++}`;
			out.push(`const ${v} = await __kw_import__(${JSON.stringify(m[2])}); const ${m[1]} = ${v}.default ?? ${v};`);
			continue;
		}
		// export * as ns from "spec"
		m = t.match(/^export\s+\*\s+as\s+([\w$]+)\s+from\s+["']([^"']+)["']\s*;?$/);
		if (m) {
			out.push(`__kw_exports__[${JSON.stringify(m[1])}] = await __kw_import__(${JSON.stringify(m[2])});`);
			continue;
		}
		// export * from "spec"
		m = t.match(/^export\s+\*\s+from\s+["']([^"']+)["']\s*;?$/);
		if (m) {
			const v = `__m${impIdx++}`;
			out.push(`const ${v} = await __kw_import__(${JSON.stringify(m[1])}); for (const __k of Object.keys(${v})) { if (__k !== "default") __kw_exports__[__k] = ${v}[__k]; }`);
			continue;
		}
		// export { ... } from "spec"
		m = t.match(/^export\s+\{([\s\S]*?)\}\s+from\s+["']([^"']+)["']\s*;?$/);
		if (m) {
			const v = `__m${impIdx++}`;
			const assigns = parseNamedList(m[1]!).map(([k, a]) => `__kw_exports__[${JSON.stringify(a)}] = ${v}[${JSON.stringify(k)}];`).join(" ");
			out.push(`const ${v} = await __kw_import__(${JSON.stringify(m[2])}); ${assigns}`);
			continue;
		}
		// export { ... }
		m = t.match(/^export\s+\{([\s\S]*?)\}\s*;?$/);
		if (m) {
			for (const [k, a] of parseNamedList(m[1]!)) deferredExports.push([a, k]);
			continue;
		}
		// export default function/class name...
		m = t.match(/^export\s+default\s+(async\s+)?(function\*?|class)\s+([\w$]+)/);
		if (m) {
			out.push(stmt.replace(/^\s*export\s+default\s+/, ""));
			deferredExports.push(["default", m[3]!]);
			continue;
		}
		// export default ...
		if (/^export\s+default\b/.test(t)) {
			out.push(stmt.replace(/^\s*export\s+default\b/, "__kw_exports__.default ="));
			continue;
		}
		// export async function / function / class Name
		m = t.match(/^export\s+(async\s+)?(function\*?|class)\s+([\w$]+)/);
		if (m) {
			out.push(stmt.replace(/^\s*export\s+/, ""));
			deferredExports.push([m[3]!, m[3]!]);
			continue;
		}
		// export const/let/var name = ...
		m = t.match(/^export\s+(const|let|var)\s+([\w$]+)/);
		if (m) {
			out.push(stmt.replace(/^\s*export\s+/, ""));
			deferredExports.push([m[2]!, m[2]!]);
			continue;
		}
		// export const { a, b } = ...
		m = t.match(/^export\s+(const|let|var)\s+\{([^}]+)\}\s*=/);
		if (m) {
			const names = m[2]!.split(",").map((s) => s.trim().split(":").pop()!.split("=")[0]!.trim()).filter(Boolean);
			out.push(stmt.replace(/^\s*export\s+/, ""));
			for (const nm of names) deferredExports.push([nm, nm]);
			continue;
		}
		out.push(stmt);
	}
	for (const [expName, localName] of deferredExports) {
		out.push(`__kw_exports__[${JSON.stringify(expName)}] = ${localName};`);
	}
	return rewriteDynamicImportAndMeta(out.join("\n"));
}

function matchExportsTarget(target: unknown, conditions: string[]): string | null {
	if (typeof target === "string") return target;
	if (Array.isArray(target)) {
		for (const item of target) {
			const r = matchExportsTarget(item, conditions);
			if (r) return r;
		}
		return null;
	}
	if (target && typeof target === "object") {
		for (const [cond, val] of Object.entries(target as Record<string, unknown>)) {
			if (conditions.includes(cond)) {
				const r = matchExportsTarget(val, conditions);
				if (r) return r;
			}
		}
	}
	return null;
}

function resolvePackageExports(exportsField: unknown, subpath: string, conditions: string[]): string | null {
	if (exportsField === undefined || exportsField === null) return null;
	if (typeof exportsField === "string") return subpath === "." ? exportsField : null;
	if (Array.isArray(exportsField)) return subpath === "." ? matchExportsTarget(exportsField, conditions) : null;
	if (typeof exportsField === "object") {
		const obj = exportsField as Record<string, unknown>;
		const keys = Object.keys(obj);
		// Shorthand conditional object without "." or "#" keys
		if (keys.length && !keys[0]!.startsWith(".") && !keys[0]!.startsWith("#")) {
			return subpath === "." ? matchExportsTarget(obj, conditions) : null;
		}
		if (Object.prototype.hasOwnProperty.call(obj, subpath)) {
			return matchExportsTarget(obj[subpath], conditions);
		}
		// Wildcard pattern match (e.g. "./*": "./dist/*.js")
		for (const [pattern, target] of Object.entries(obj)) {
			const star = pattern.indexOf("*");
			if (star < 0) continue;
			const pre = pattern.slice(0, star);
			const suf = pattern.slice(star + 1);
			if (subpath.startsWith(pre) && subpath.endsWith(suf) && subpath.length >= pre.length + suf.length) {
				const matched = subpath.slice(pre.length, subpath.length - suf.length);
				const resolved = matchExportsTarget(target, conditions);
				if (resolved) return resolved.replace(/\*/g, matched);
			}
		}
	}
	return null;
}

export interface ModuleLoader {
	requireFrom(fromFile: string): RequireFn;
	runMain(scriptPath: string): Promise<void>;
	evalCode(code: string, print: boolean, isEsm: boolean): Promise<void>;
	moduleBuiltin: Record<string, unknown>;
}

export function createModuleLoader(
	rpc: GuestRpc,
	pathMod: PathModule,
	proc: ProcessHandle,
	consoleObj: Record<string, unknown>,
	builtins: Record<string, unknown>,
): ModuleLoader {
	const cjsCache: Record<string, CjsModule> = {};
	const esmCache = new Map<string, Promise<Record<string, unknown>>>();
	const pkgCache = new Map<string, PkgJson | null>();
	const prefetchedBytes = new Map<string, Uint8Array>();

	const normalizeBuiltin = (id: string): string => (id.startsWith("node:") ? id.slice(5) : id);

	const readPkgJson = (dir: string): PkgJson | null => {
		if (pkgCache.has(dir)) return pkgCache.get(dir)!;
		const p = pathMod.join(dir, "package.json");
		try {
			const bytes = rpc.readFile(p);
			const pkg = JSON.parse(utf8d.decode(bytes)) as PkgJson;
			pkgCache.set(dir, pkg);
			return pkg;
		} catch {
			pkgCache.set(dir, null);
			return null;
		}
	};

	const nearestPkgType = (filePath: string): string => {
		let dir = pathMod.dirname(filePath);
		for (;;) {
			const pkg = readPkgJson(dir);
			if (pkg?.type) return pkg.type;
			const parent = pathMod.dirname(dir);
			if (parent === dir) return "commonjs";
			dir = parent;
		}
	};

	const nearestPkg = (filePath: string): { dir: string; pkg: PkgJson } | null => {
		let dir = pathMod.dirname(filePath);
		for (;;) {
			const pkg = readPkgJson(dir);
			if (pkg) return { dir, pkg };
			const parent = pathMod.dirname(dir);
			if (parent === dir) return null;
			dir = parent;
		}
	};

	const isEsmFile = (filePath: string): boolean => {
		if (filePath.endsWith(".mjs")) return true;
		if (filePath.endsWith(".cjs") || filePath.endsWith(".json") || filePath.endsWith(".node")) return false;
		if (filePath.endsWith(".js")) return nearestPkgType(filePath) === "module";
		return false;
	};

	/** Resolve a file or directory target using compound R_RESOLVE_BATCH (1 RTT!). */
	const resolvePathTarget = (base: string, isImport: boolean): string | null => {
		if (isImport) {
			const hit = rpc.resolveBatch([base], true);
			if (hit) {
				if (hit.data) prefetchedBytes.set(hit.realpath, hit.data);
				return hit.realpath;
			}
			return null;
		}
		// Fast path: check base, base.js, base.json, base.cjs, base.node, base/package.json, base/index.js, base/index.json in 1 RTT!
		const candidates = [
			base,
			base + ".js",
			base + ".json",
			base + ".cjs",
			base + ".node",
			pathMod.join(base, "package.json"),
			pathMod.join(base, "index.js"),
			pathMod.join(base, "index.json"),
			pathMod.join(base, "index.cjs"),
		];
		const hit = rpc.resolveBatch(candidates, true);
		if (!hit) return null;
		if (hit.index === 5) {
			// Matched base/package.json! Cache it and resolve its `main` field.
			let pkg: PkgJson | null = null;
			if (hit.data) {
				try {
					pkg = JSON.parse(utf8d.decode(hit.data)) as PkgJson;
					pkgCache.set(base, pkg);
				} catch {
					pkgCache.set(base, null);
				}
			}
			if (pkg?.main) {
				const mainPath = pathMod.resolve(base, pkg.main);
				const mainCands = [mainPath, mainPath + ".js", mainPath + ".json", pathMod.join(mainPath, "index.js"), pathMod.join(mainPath, "index.json")];
				const mhit = rpc.resolveBatch(mainCands, true);
				if (mhit) {
					if (mhit.data) prefetchedBytes.set(mhit.realpath, mhit.data);
					return mhit.realpath;
				}
			}
			// Fallback to index.js / index.json in base
			const ihit = rpc.resolveBatch([pathMod.join(base, "index.js"), pathMod.join(base, "index.json")], true);
			if (ihit) {
				if (ihit.data) prefetchedBytes.set(ihit.realpath, ihit.data);
				return ihit.realpath;
			}
			return null;
		}
		if (hit.data) prefetchedBytes.set(hit.realpath, hit.data);
		return hit.realpath;
	};

	const resolveModule = (rawSpec: string | URL, fromFile: string, isImport: boolean): string => {
		const spec = rawSpec instanceof URL ? rawSpec.href : String(rawSpec);
		// Handle file:// URLs
		if (spec.startsWith("file://")) {
			const p = decodeURIComponent(new URL(spec).pathname);
			const hit = resolvePathTarget(p, false);
			if (hit) return hit;
			throw Object.assign(new Error(`Cannot find module '${spec}'`), { code: "MODULE_NOT_FOUND" });
		}
		const bname = normalizeBuiltin(spec);
		if (Object.prototype.hasOwnProperty.call(builtins, bname)) return `node:${bname}`;

		const fromDir = pathMod.dirname(fromFile);
		const conditions = isImport ? ["node", "import", "default"] : ["node", "require", "default"];

		// Subpath #imports
		if (spec.startsWith("#")) {
			const np = nearestPkg(fromFile);
			if (np?.pkg.imports) {
				const target = resolvePackageExports(np.pkg.imports, spec, conditions);
				if (target) {
					if (target.startsWith("./") || target.startsWith("../")) {
						const hit = resolvePathTarget(pathMod.resolve(np.dir, target), false);
						if (hit) return hit;
					} else {
						return resolveModule(target, pathMod.join(np.dir, "package.json"), isImport);
					}
				}
			}
			throw Object.assign(new Error(`Package import specifier "${spec}" is not defined`), { code: "ERR_PACKAGE_IMPORT_NOT_DEFINED" });
		}

		// Relative or absolute path
		if (spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/") || spec === "." || spec === "..") {
			const target = pathMod.resolve(fromDir, spec);
			const hit = resolvePathTarget(target, false);
			if (hit) return hit;
			throw Object.assign(new Error(`Cannot find module '${spec}' from '${fromFile}'`), { code: "MODULE_NOT_FOUND" });
		}

		// Bare package specifier: split package name and subpath
		let pkgName: string;
		let subpath: string;
		if (spec.startsWith("@")) {
			const s1 = spec.indexOf("/");
			const s2 = s1 >= 0 ? spec.indexOf("/", s1 + 1) : -1;
			pkgName = s2 >= 0 ? spec.slice(0, s2) : spec;
			subpath = s2 >= 0 ? "." + spec.slice(s2) : ".";
		} else {
			const s1 = spec.indexOf("/");
			pkgName = s1 >= 0 ? spec.slice(0, s1) : spec;
			subpath = s1 >= 0 ? "." + spec.slice(s1) : ".";
		}

		// Check self-reference inside nearest package
		const selfPkg = nearestPkg(fromFile);
		if (selfPkg && selfPkg.pkg.name === pkgName && selfPkg.pkg.exports) {
			const exp = resolvePackageExports(selfPkg.pkg.exports, subpath, conditions);
			if (exp) {
				const hit = resolvePathTarget(pathMod.resolve(selfPkg.dir, exp), false);
				if (hit) return hit;
			}
		}

		// Walk node_modules up the directory tree
		let dir = fromDir;
		for (;;) {
			const pkgDir = pathMod.join(dir, "node_modules", pkgName);
			const pkg = readPkgJson(pkgDir);
			if (pkg) {
				if (pkg.exports !== undefined) {
					const exp = resolvePackageExports(pkg.exports, subpath, conditions);
					if (exp) {
						const hit = resolvePathTarget(pathMod.resolve(pkgDir, exp), false);
						if (hit) return hit;
					}
				}
				if (subpath === ".") {
					const entry = pkg.main ? pathMod.resolve(pkgDir, pkg.main) : pathMod.join(pkgDir, "index.js");
					const hit = resolvePathTarget(entry, false);
					if (hit) return hit;
				} else {
					const hit = resolvePathTarget(pathMod.resolve(pkgDir, subpath), false);
					if (hit) return hit;
				}
			} else if (subpath !== ".") {
				const hit = resolvePathTarget(pathMod.resolve(pkgDir, subpath), false);
				if (hit) return hit;
			} else {
				const hit = resolvePathTarget(pkgDir, false);
				if (hit) return hit;
			}
			const parent = pathMod.dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
		throw Object.assign(new Error(`Cannot find module '${spec}' from '${fromFile}'`), { code: "MODULE_NOT_FOUND" });
	};

	const readText = (filePath: string): string => {
		const cached = prefetchedBytes.get(filePath);
		if (cached) {
			prefetchedBytes.delete(filePath);
			return utf8d.decode(cached);
		}
		return utf8d.decode(rpc.readFile(filePath));
	};

	const loadEsm = (filePath: string): Promise<Record<string, unknown>> => {
		const existing = esmCache.get(filePath);
		if (existing) return existing;
		const p = (async (): Promise<Record<string, unknown>> => {
			if (filePath.startsWith("node:")) {
				const mod = builtins[filePath.slice(5)] as Record<string, unknown>;
				return { default: mod, ...mod };
			}
			if (filePath.endsWith(".node")) throw new FallbackRequest(`native addon ${filePath}`);
			if (!isEsmFile(filePath)) {
				const cjs = loadCjs(filePath, null);
				if (cjs && typeof cjs === "object") return { default: cjs, ...(cjs as Record<string, unknown>) };
				return { default: cjs };
			}
			const src = readText(filePath);
			const body = transformEsmToBody(src);
			const ns: Record<string, unknown> = Object.create(null);
			Object.defineProperty(ns, Symbol.toStringTag, { value: "Module" });
			const dir = pathMod.dirname(filePath);
			const meta = {
				url: `file://${filePath.split("/").map((s) => encodeURIComponent(s)).join("/")}`,
				dirname: dir,
				filename: filePath,
				resolve: (spec: string) => {
					const r = resolveModule(spec, filePath, true);
					return r.startsWith("node:") ? r : `file://${r}`;
				},
			};
			const dynImport = (spec: string) => loadEsm(resolveModule(spec, filePath, true));
			const fn = new AsyncFunction(
				"__kw_import__", "__kw_meta__", "__kw_exports__",
				`${body}\n//# sourceURL=${filePath}`,
			);
			await fn(dynImport, meta, ns);
			return ns;
		})();
		esmCache.set(filePath, p);
		return p;
	};

	const extensions: Record<string, (m: CjsModule, filename: string) => void> = {
		".js": (mod, filename) => {
			const src = rewriteDynamicImportAndMeta(stripHeader(readText(filename)));
			const dir = pathMod.dirname(filename);
			const dynImport = (spec: string) => loadEsm(resolveModule(spec, filename, true));
			const meta = { url: `file://${filename}`, dirname: dir, filename };
			const fn = new Function(
				"exports", "require", "module", "__filename", "__dirname", "__kw_import__", "__kw_meta__",
				`${src}\n//# sourceURL=${filename}`,
			);
			fn(mod.exports, mod.require, mod, filename, dir, dynImport, meta);
		},
		".json": (mod, filename) => {
			mod.exports = JSON.parse(stripHeader(readText(filename)));
		},
		".node": (_mod, filename) => {
			throw new FallbackRequest(`native addon ${filename}`);
		},
	};
	extensions[".cjs"] = extensions[".js"]!;

	const loadCjs = (resolved: string, parent: CjsModule | null): unknown => {
		if (resolved.startsWith("node:")) return builtins[resolved.slice(5)];
		if (resolved.endsWith(".node")) throw new FallbackRequest(`native addon ${resolved}`);
		const cached = cjsCache[resolved];
		if (cached) return cached.exports;

		// Node 22+: if a CJS file requires an ESM file without top-level await, check for simple sync ESM
		const mod: CjsModule = {
			id: resolved,
			filename: resolved,
			path: pathMod.dirname(resolved),
			exports: {},
			loaded: false,
			parent,
			children: [],
			paths: [],
			require: undefined as unknown as RequireFn,
		};
		mod.require = makeRequire(resolved, mod);
		if (parent) parent.children.push(mod);
		cjsCache[resolved] = mod;
		try {
			const ext = pathMod.extname(resolved);
			const handler = extensions[ext] ?? extensions[".js"]!;
			handler(mod, resolved);
			mod.loaded = true;
		} catch (e) {
			delete cjsCache[resolved];
			throw e;
		}
		return mod.exports;
	};

	const makeRequire = (fromFile: string, parent: CjsModule | null): RequireFn => {
		const req = ((id: string) => {
			const b = normalizeBuiltin(id);
			if (Object.prototype.hasOwnProperty.call(builtins, b)) return builtins[b];
			const resolved = resolveModule(id, fromFile, false);
			return loadCjs(resolved, parent);
		}) as RequireFn;
		req.resolve = Object.assign(
			(id: string, opts?: { paths?: string[] }) => {
				const b = normalizeBuiltin(id);
				if (Object.prototype.hasOwnProperty.call(builtins, b)) return b;
				if (opts?.paths?.length) {
					for (const p of opts.paths) {
						try {
							return resolveModule(id, pathMod.join(pathMod.resolve(p), "index.js"), false);
						} catch {}
					}
				}
				const r = resolveModule(id, fromFile, false);
				return r.startsWith("node:") ? r.slice(5) : r;
			},
			{ paths: () => [pathMod.join(pathMod.dirname(fromFile), "node_modules")] },
		);
		req.cache = cjsCache;
		req.extensions = extensions;
		req.main = undefined;
		return req;
	};

	const builtinList = Object.keys(builtins);
	const createRequire = (filename: string | URL): RequireFn => {
		const p = filename instanceof URL ? decodeURIComponent(filename.pathname) : filename.startsWith("file://") ? decodeURIComponent(new URL(filename).pathname) : pathMod.resolve(filename);
		return makeRequire(p, null);
	};

	class Module {
		id: string;
		filename = "";
		exports: unknown = {};
		loaded = false;
		parent: CjsModule | null;
		children: CjsModule[] = [];
		constructor(id = "", parent: CjsModule | null = null) {
			this.id = id;
			this.parent = parent;
		}
		static builtinModules = builtinList;
		static isBuiltin = (id: string) => builtinList.includes(normalizeBuiltin(id));
		static createRequire = createRequire;
		static _cache = cjsCache;
		static _extensions = extensions;
		static _resolveFilename = (req: string, parent?: { filename?: string }) => {
			const r = resolveModule(req, parent?.filename ?? pathMod.join(proc.cwd(), "index.js"), false);
			return r.startsWith("node:") ? r.slice(5) : r;
		};
		static syncBuiltinESMExports = () => {};
		static register = () => {};
	}

	const moduleBuiltin = Object.assign(Module as unknown as Record<string, unknown>, {
		Module,
		createRequire,
		builtinModules: builtinList,
		isBuiltin: Module.isBuiltin,
		syncBuiltinESMExports: Module.syncBuiltinESMExports,
		register: Module.register,
	});
	builtins.module = moduleBuiltin;
	proc.getBuiltinModule = (id: string) => builtins[normalizeBuiltin(id)];

	const runMain = async (scriptPath: string): Promise<void> => {
		const abs = pathMod.resolve(scriptPath);
		const resolved = resolvePathTarget(abs, false) ?? abs;
		if (isEsmFile(resolved)) {
			await loadEsm(resolved);
		} else {
			loadCjs(resolved, null);
		}
	};

	const evalCode = async (code: string, print: boolean, isEsm: boolean): Promise<void> => {
		const virtualFile = pathMod.join(proc.cwd(), "[eval]");
		if (isEsm) {
			const body = transformEsmToBody(code);
			const ns: Record<string, unknown> = Object.create(null);
			const dynImport = (spec: string) => loadEsm(resolveModule(spec, virtualFile, true));
			const meta = { url: `file://${virtualFile}`, dirname: proc.cwd(), filename: virtualFile };
			const req = makeRequire(virtualFile, null);
			const fn = new AsyncFunction("__kw_import__", "__kw_meta__", "__kw_exports__", "process", "Buffer", "console", "global", "require", body);
			await fn(dynImport, meta, ns, proc, KwBuffer, consoleObj, globalThis, req);
			return;
		}
		const req = makeRequire(virtualFile, null);
		const dynImport = (spec: string) => loadEsm(resolveModule(spec, virtualFile, true));
		const meta = { url: `file://${virtualFile}`, dirname: proc.cwd(), filename: virtualFile };
		const rewritten = rewriteDynamicImportAndMeta(code);
		const fn = new Function(
			"require", "process", "Buffer", "console", "global", "__filename", "__dirname", "__kw_import__", "__kw_meta__",
			print ? `return (${rewritten});` : rewritten,
		);
		const res = fn(req, proc, KwBuffer, consoleObj, globalThis, virtualFile, proc.cwd(), dynImport, meta);
		if (print) (consoleObj.log as (...a: unknown[]) => void)(res);
	};

	return {
		requireFrom: (f) => makeRequire(f, null),
		runMain,
		evalCode,
		moduleBuiltin,
	};
}
