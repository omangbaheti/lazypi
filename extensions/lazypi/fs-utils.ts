import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";

export function stripUtf8Bom(raw: string): { bom: string; text: string } {
	return raw.startsWith("\uFEFF") ? { bom: "\uFEFF", text: raw.slice(1) } : { bom: "", text: raw };
}

export function detectEol(raw: string): "\r\n" | "\n" {
	return raw.includes("\r\n") ? "\r\n" : "\n";
}

export function detectJsonIndent(raw: string): string {
	const m = raw.match(/^[ \t]+(?=")/m);
	return m ? m[0] : "  ";
}

export function normalizeFsPath(p: string): string {
	if (!p) return "";
	const resolved = resolve(p);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function writeFileAtomic(
	filePath: string,
	content: string,
	opts?: { mode?: number },
): boolean {
	const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		mkdirSync(dirname(filePath), { recursive: true });
		writeFileSync(tmp, content, opts?.mode !== undefined ? { encoding: "utf8", mode: opts.mode } : "utf8");
		if (opts?.mode !== undefined) {
			try {
				chmodSync(tmp, opts.mode);
			} catch {
			}
		}
		renameSync(tmp, filePath);
		return true;
	} catch {
		try {
			rmSync(tmp, { force: true });
		} catch {
		}
		return false;
	}
}

export function readTextFile(filePath: string): string | null {
	try {
		if (!existsSync(filePath)) return null;
		return stripUtf8Bom(readFileSync(filePath, "utf8")).text;
	} catch {
		return null;
	}
}

export function readJsonFile<T>(filePath: string, fallback: T): T {
	const raw = readTextFile(filePath);
	if (raw === null) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

export interface JsonFileWithFormat {
	data: Record<string, unknown>;
	eol: "\r\n" | "\n";
	indent: string;
	bom: string;
	existed: boolean;
}

export function readJsonWithFormat(filePath: string): JsonFileWithFormat {
	try {
		if (!existsSync(filePath)) {
			return { data: {}, eol: "\n", indent: "  ", bom: "", existed: false };
		}
		const raw = readFileSync(filePath, "utf8");
		const { bom, text } = stripUtf8Bom(raw);
		const eol = detectEol(text);
		const indent = detectJsonIndent(text);
		const parsed = JSON.parse(text);
		const data =
			parsed && typeof parsed === "object" && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: {};
		return { data, eol, indent, bom, existed: true };
	} catch {
		return { data: {}, eol: "\n", indent: "  ", bom: "", existed: false };
	}
}

export function writeJsonAtomic(
	filePath: string,
	data: unknown,
	opts?: { eol?: "\r\n" | "\n"; indent?: string | number; bom?: string; mode?: number; trailingNewline?: boolean },
): boolean {
	const eol = opts?.eol ?? "\n";
	const indent = opts?.indent ?? 2;
	const trailing = opts?.trailingNewline !== false ? "\n" : "";
	let serialized = JSON.stringify(data, null, indent) + trailing;
	if (eol === "\r\n") serialized = serialized.replace(/\n/g, "\r\n");
	return writeFileAtomic(filePath, (opts?.bom ?? "") + serialized, { mode: opts?.mode });
}

export class LruCache<K, V> {
	private map = new Map<K, { value: V; bytes: number }>();
	private totalBytes = 0;
	private readonly maxEntries: number;
	private readonly maxBytes: number;
	private readonly sizeOf: (value: V) => number;

	constructor(maxEntries: number, maxBytes = Infinity, sizeOf: (value: V) => number = () => 0) {
		this.maxEntries = Math.max(1, maxEntries);
		this.maxBytes = maxBytes;
		this.sizeOf = sizeOf;
	}

	get size(): number {
		return this.map.size;
	}

	get bytes(): number {
		return this.totalBytes;
	}

	get(key: K): V | undefined {
		const entry = this.map.get(key);
		if (!entry) return undefined;
		this.map.delete(key);
		this.map.set(key, entry);
		return entry.value;
	}

	has(key: K): boolean {
		return this.map.has(key);
	}

	set(key: K, value: V): void {
		const bytes = this.maxBytes < Infinity ? Math.max(0, this.sizeOf(value)) : 0;
		const existing = this.map.get(key);
		if (existing) {
			this.totalBytes -= existing.bytes;
			this.map.delete(key);
		}
		if (bytes > this.maxBytes) return;
		this.map.set(key, { value, bytes });
		this.totalBytes += bytes;
		while (this.map.size > this.maxEntries || this.totalBytes > this.maxBytes) {
			const first = this.map.entries().next();
			if (first.done) break;
			this.map.delete(first.value[0]);
			this.totalBytes -= first.value[1].bytes;
		}
	}

	delete(key: K): boolean {
		const existing = this.map.get(key);
		if (!existing) return false;
		this.totalBytes -= existing.bytes;
		return this.map.delete(key);
	}

	clear(): void {
		this.map.clear();
		this.totalBytes = 0;
	}
}
