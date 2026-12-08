// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Zero-dependency universal Node.js EventEmitter implementation.

type Listener = (...args: unknown[]) => void;

export class EventEmitter {
	static defaultMaxListeners = 10;
	_events: Map<string | symbol, Listener[]> | undefined;
	_maxListeners: number | undefined;

	#map(): Map<string | symbol, Listener[]> {
		return this._events ?? (this._events = new Map());
	}

	setMaxListeners(n: number): this {
		this._maxListeners = n;
		return this;
	}

	getMaxListeners(): number {
		return this._maxListeners ?? EventEmitter.defaultMaxListeners;
	}

	addListener(event: string | symbol, fn: Listener): this {
		const m = this.#map();
		let list = m.get(event);
		if (!list) {
			list = [];
			m.set(event, list);
		}
		list.push(fn);
		return this;
	}

	on(event: string | symbol, fn: Listener): this {
		const m = this.#map();
		let list = m.get(event);
		if (!list) {
			list = [];
			m.set(event, list);
		}
		list.push(fn);
		return this;
	}

	prependListener(event: string | symbol, fn: Listener): this {
		const m = this.#map();
		let list = m.get(event);
		if (!list) {
			list = [];
			m.set(event, list);
		}
		list.unshift(fn);
		return this;
	}

	once(event: string | symbol, fn: Listener): this {
		const wrap: Listener & { listener?: Listener } = (...args: unknown[]) => {
			this.removeListener(event, wrap);
			fn.apply(this, args);
		};
		wrap.listener = fn;
		return this.on(event, wrap);
	}

	prependOnceListener(event: string | symbol, fn: Listener): this {
		const wrap: Listener & { listener?: Listener } = (...args: unknown[]) => {
			this.removeListener(event, wrap);
			fn.apply(this, args);
		};
		wrap.listener = fn;
		return this.prependListener(event, wrap);
	}

	removeListener(event: string | symbol, fn: Listener): this {
		const m = this._events;
		if (!m) return this;
		const list = m.get(event);
		if (!list) return this;
		const idx = list.findIndex((l) => l === fn || (l as { listener?: Listener }).listener === fn);
		if (idx >= 0) list.splice(idx, 1);
		if (!list.length) m.delete(event);
		return this;
	}

	off(event: string | symbol, fn: Listener): this {
		const m = this._events;
		if (!m) return this;
		const list = m.get(event);
		if (!list) return this;
		const idx = list.findIndex((l) => l === fn || (l as { listener?: Listener }).listener === fn);
		if (idx >= 0) list.splice(idx, 1);
		if (!list.length) m.delete(event);
		return this;
	}

	removeAllListeners(event?: string | symbol): this {
		if (!this._events) return this;
		if (event === undefined) this._events.clear();
		else this._events.delete(event);
		return this;
	}

	emit(event: string | symbol, ...args: unknown[]): boolean {
		const list = this._events?.get(event);
		if (!list || !list.length) {
			if (event === "error") {
				const err = args[0];
				throw err instanceof Error ? err : new Error(`Unhandled error: ${String(err)}`);
			}
			return false;
		}
		for (const fn of list.slice()) fn.apply(this, args);
		return true;
	}

	listeners(event: string | symbol): Listener[] {
		const list = this._events?.get(event);
		return list ? list.map((l) => (l as { listener?: Listener }).listener ?? l) : [];
	}

	rawListeners(event: string | symbol): Listener[] {
		const list = this._events?.get(event);
		return list ? list.slice() : [];
	}

	listenerCount(event: string | symbol): number {
		return this._events?.get(event)?.length ?? 0;
	}

	eventNames(): Array<string | symbol> {
		return this._events ? Array.from(this._events.keys()) : [];
	}

	static once(emitter: EventEmitter, name: string | symbol): Promise<unknown[]> {
		return new Promise((resolve, reject) => {
			const onErr = (err: unknown) => {
				emitter.off(name, onEvt);
				reject(err);
			};
			const onEvt = (...args: unknown[]) => {
				emitter.off("error", onErr);
				resolve(args);
			};
			emitter.once(name, onEvt);
			if (name !== "error") emitter.once("error", onErr);
		});
	}
}

export function createEventsModule(): Record<string, unknown> {
	const fn = EventEmitter as unknown as Record<string, unknown>;
	fn.EventEmitter = EventEmitter;
	fn.default = EventEmitter;
	return fn;
}
