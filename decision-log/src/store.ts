import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { LogEvent } from "./schema.ts";

/** XDG data dir: the log is a record that cannot be recreated. */
export function dataDir(): string {
	return join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "decision-log");
}

/** XDG state dir: the lock, safe to lose. */
function stateDir(): string {
	return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "decision-log");
}

export function logPath(): string {
	return join(dataDir(), "decisions.jsonl");
}

const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 5_000;

/** Cross-process lock around log appends and view writes (mkdir is atomic). */
export function withLock<T>(fn: () => T): T {
	const dir = stateDir();
	mkdirSync(dir, { recursive: true });
	const lock = join(dir, "log.lock");
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	for (;;) {
		try {
			mkdirSync(lock);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			try {
				if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { recursive: true, force: true });
			} catch {
				// Lock vanished between the failed mkdir and the stat: retry.
			}
			if (Date.now() > deadline) throw new Error(`decision-log: timed out waiting for ${lock}`);
			Bun.sleepSync(15);
		}
	}
	try {
		return fn();
	} finally {
		rmSync(lock, { recursive: true, force: true });
	}
}

export function readLog(path = logPath()): LogEvent[] {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const events: LogEvent[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			events.push(JSON.parse(line) as LogEvent);
		} catch {
			// A torn trailing line from a crash: skip it rather than lose the whole log.
		}
	}
	return events;
}

/**
 * Appends events whose ids are not already in the log, under the lock, then
 * calls `after` with the full log and the events actually written while still
 * holding it. Returns the events actually written.
 */
export function appendEvents(events: LogEvent[], after?: (log: LogEvent[], fresh: LogEvent[]) => void, path = logPath()): LogEvent[] {
	return withLock(() => {
		const log = readLog(path);
		const known = new Set(log.map(event => event.id));
		const fresh = events.filter(event => !known.has(event.id) && known.add(event.id));
		if (fresh.length > 0) {
			mkdirSync(join(path, ".."), { recursive: true });
			const fd = openSync(path, "a");
			try {
				writeSync(fd, fresh.map(event => `${JSON.stringify(event)}\n`).join(""));
			} finally {
				closeSync(fd);
			}
			log.push(...fresh);
		}
		after?.(log, fresh);
		return fresh;
	});
}

/** Stable id from its parts, so a replayed capture maps to the same round. */
export function stableId(prefix: string, ...parts: string[]): string {
	return `${prefix}_${new Bun.CryptoHasher("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 10)}`;
}

export function randomId(prefix: string): string {
	return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
}
