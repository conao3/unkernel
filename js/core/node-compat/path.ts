// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Zero-dependency POSIX node:path implementation. Universal.

function normalizeString(path: string, allowAboveRoot: boolean): string {
	const parts = path.split("/");
	const out: string[] = [];
	for (const p of parts) {
		if (!p || p === ".") continue;
		if (p === "..") {
			if (out.length && out[out.length - 1] !== "..") out.pop();
			else if (allowAboveRoot) out.push("..");
		} else {
			out.push(p);
		}
	}
	return out.join("/");
}

export interface ParsedPath {
	root: string;
	dir: string;
	base: string;
	ext: string;
	name: string;
}

export interface PathModule {
	sep: string;
	delimiter: string;
	isAbsolute(p: string): boolean;
	normalize(p: string): string;
	join(...paths: string[]): string;
	resolve(...paths: string[]): string;
	relative(from: string, to: string): string;
	dirname(p: string): string;
	basename(p: string, suffix?: string): string;
	extname(p: string): string;
	parse(p: string): ParsedPath;
	format(obj: Partial<ParsedPath>): string;
	toNamespacedPath(p: string): string;
	posix: PathModule;
	win32: PathModule;
}

export function createPathModule(getCwd: () => string): PathModule {
	const isAbsolute = (p: string): boolean => p.length > 0 && p.charCodeAt(0) === 47;

	const normalize = (p: string): string => {
		if (!p.length) return ".";
		const abs = isAbsolute(p);
		const trailing = p.charCodeAt(p.length - 1) === 47;
		let res = normalizeString(p, !abs);
		if (!res.length) {
			if (abs) return "/";
			return trailing ? "./" : ".";
		}
		if (trailing) res += "/";
		return abs ? "/" + res : res;
	};

	const join = (...paths: string[]): string => {
		let joined = "";
		for (const seg of paths) {
			if (!seg) continue;
			joined = joined ? joined + "/" + seg : seg;
		}
		return joined ? normalize(joined) : ".";
	};

	const resolve = (...paths: string[]): string => {
		let resolved = "";
		let abs = false;
		for (let i = paths.length - 1; i >= -1 && !abs; i--) {
			const p = i >= 0 ? paths[i]! : getCwd();
			if (!p) continue;
			resolved = resolved ? p + "/" + resolved : p;
			abs = isAbsolute(p);
		}
		resolved = normalizeString(resolved, !abs);
		return abs ? "/" + resolved : resolved || ".";
	};

	const relative = (from: string, to: string): string => {
		const f = resolve(from);
		const t = resolve(to);
		if (f === t) return "";
		const fp = f === "/" ? [] : f.slice(1).split("/");
		const tp = t === "/" ? [] : t.slice(1).split("/");
		let same = 0;
		const min = Math.min(fp.length, tp.length);
		while (same < min && fp[same] === tp[same]) same++;
		const out: string[] = [];
		for (let i = same; i < fp.length; i++) out.push("..");
		for (let i = same; i < tp.length; i++) out.push(tp[i]!);
		return out.join("/");
	};

	const dirname = (p: string): string => {
		if (!p.length) return ".";
		const abs = isAbsolute(p);
		let end = p.length - 1;
		while (end >= 0 && p.charCodeAt(end) === 47) end--;
		if (end < 0) return "/";
		const slash = p.lastIndexOf("/", end);
		if (slash < 0) return ".";
		if (slash === 0) return "/";
		let s = slash;
		while (s > 0 && p.charCodeAt(s - 1) === 47) s--;
		return s === 0 ? (abs ? "/" : ".") : p.slice(0, s);
	};

	const basename = (p: string, suffix?: string): string => {
		let end = p.length;
		while (end > 0 && p.charCodeAt(end - 1) === 47) end--;
		if (end === 0) return "";
		const start = p.lastIndexOf("/", end - 1) + 1;
		const base = p.slice(start, end);
		if (suffix && base.endsWith(suffix) && base !== suffix) {
			return base.slice(0, base.length - suffix.length);
		}
		return base;
	};

	const extname = (p: string): string => {
		const base = basename(p);
		const dot = base.lastIndexOf(".");
		if (dot <= 0) return "";
		return base.slice(dot);
	};

	const parse = (p: string): ParsedPath => {
		const root = isAbsolute(p) ? "/" : "";
		const base = basename(p);
		const ext = extname(base);
		const name = ext ? base.slice(0, base.length - ext.length) : base;
		const dir = dirname(p);
		return { root, dir: dir === "." && !p.includes("/") ? "" : dir, base, ext, name };
	};

	const format = (obj: Partial<ParsedPath>): string => {
		const dir = obj.dir || obj.root || "";
		const base = obj.base || ((obj.name || "") + (obj.ext || ""));
		if (!dir) return base;
		return dir === obj.root ? dir + base : dir + "/" + base;
	};

	const mod: PathModule = {
		sep: "/",
		delimiter: ":",
		isAbsolute,
		normalize,
		join,
		resolve,
		relative,
		dirname,
		basename,
		extname,
		parse,
		format,
		toNamespacedPath: (p: string) => p,
		posix: undefined as unknown as PathModule,
		win32: undefined as unknown as PathModule,
	};
	mod.posix = mod;
	mod.win32 = mod;
	return mod;
}
