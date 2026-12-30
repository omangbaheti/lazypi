import { fuzzyMatch } from "@earendil-works/pi-tui";

export interface TextRange {
	start: number;
	end: number;
}

export function cleanSingleLine(value: string): string {
	return value.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
}

export function truncatePlain(value: string, maxLen: number): string {
	if (maxLen <= 0) return "";
	return value.length <= maxLen ? value : value.slice(0, Math.max(1, maxLen - 1)) + "…";
}

export function escapeXmlAttr(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

export function slugify(value: string, maxLen = 40): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, maxLen)
		.replace(/-+$/g, "");
}

export function hashDualFnv1a(text: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x9e3779b9;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 0x01000193);
		h2 = Math.imul(h2 ^ ((c << 5) ^ i), 0x01000193);
	}
	return `${text.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

export function stripYamlFrontmatter(raw: string): { frontmatter: Record<string, string>; body: string } {
	const text = (raw.startsWith("\uFEFF") ? raw.slice(1) : raw).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	const m = text.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/);
	if (!m) return { frontmatter: {}, body: text };
	const frontmatter: Record<string, string> = {};
	const lines = m[1].split("\n");
	let activeKey: string | null = null;
	for (const line of lines) {
		const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
		if (kv) {
			activeKey = kv[1];
			let val = kv[2].trim();
			if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
				val = val.slice(1, -1);
			}
			frontmatter[activeKey] = val === "|" || val === ">" ? "" : val;
		} else if (activeKey && /^[ \t]+\S/.test(line)) {
			const part = line.trim();
			frontmatter[activeKey] = frontmatter[activeKey] ? `${frontmatter[activeKey]} ${part}` : part;
		} else {
			activeKey = null;
		}
	}
	return { frontmatter, body: text.slice(m[0].length) };
}

export function findIgnoredRanges(
	text: string,
	xmlTags: readonly string[] = ["handoff_context", "thread_ref", "skill"],
): TextRange[] {
	const ranges: TextRange[] = [];
	const len = text.length;
	let pos = 0;
	let fenceChar = "";
	let fenceLen = 0;
	let fenceStart = -1;

	while (pos <= len) {
		const nl = text.indexOf("\n", pos);
		const lineEnd = nl === -1 ? len : nl;
		const line = text.slice(pos, lineEnd);
		if (!fenceChar) {
			const open = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);
			if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
				fenceChar = open[1][0];
				fenceLen = open[1].length;
				fenceStart = pos;
			}
		} else {
			const close = line.match(/^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/);
			if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
				ranges.push({ start: fenceStart, end: nl === -1 ? len : nl + 1 });
				fenceChar = "";
				fenceLen = 0;
				fenceStart = -1;
			}
		}
		if (nl === -1) break;
		pos = nl + 1;
	}
	if (fenceChar && fenceStart >= 0) {
		ranges.push({ start: fenceStart, end: len });
	}

	let i = 0;
	while (i < len) {
		if (isOffsetInsideRanges(i, ranges)) {
			i++;
			continue;
		}
		if (text[i] === "`") {
			let ticks = 0;
			while (i + ticks < len && text[i + ticks] === "`") ticks++;
			const delim = "`".repeat(ticks);
			let search = i + ticks;
			let closed = -1;
			while (search < len) {
				const idx = text.indexOf(delim, search);
				if (idx === -1) break;
				const beforeOk = idx === 0 || text[idx - 1] !== "`";
				const afterOk = idx + ticks >= len || text[idx + ticks] !== "`";
				if (beforeOk && afterOk) {
					closed = idx + ticks;
					break;
				}
				search = idx + 1;
			}
			if (closed !== -1) {
				ranges.push({ start: i, end: closed });
				i = closed;
				continue;
			}
			i += ticks;
			continue;
		}
		i++;
	}

	if (xmlTags.length > 0) {
		const tagPattern = new RegExp(`<(${xmlTags.join("|")})(?:\\s[^>]*)?>[\\s\\S]*?</\\1>`, "g");
		let m: RegExpExecArray | null;
		while ((m = tagPattern.exec(text)) !== null) {
			ranges.push({ start: m.index, end: m.index + m[0].length });
		}
	}

	ranges.sort((a, b) => a.start - b.start);
	return ranges;
}

export function isOffsetInsideRanges(offset: number, ranges: readonly TextRange[]): boolean {
	for (const r of ranges) {
		if (offset < r.start) return false;
		if (offset >= r.start && offset < r.end) return true;
	}
	return false;
}

export function spliceOutSpans(text: string, spans: readonly TextRange[]): string {
	if (spans.length === 0) return text;
	const sorted = [...spans].sort((a, b) => b.start - a.start);
	let result = text;
	for (const span of sorted) {
		const before = result.slice(0, span.start);
		const after = result.slice(span.end);
		const lineStart = before.lastIndexOf("\n") + 1;
		const lineEndRel = after.indexOf("\n");
		const beforeOnLine = before.slice(lineStart);
		const afterOnLine = lineEndRel === -1 ? after : after.slice(0, lineEndRel);
		if (beforeOnLine.trim() === "" && afterOnLine.trim() === "") {
			if (lineEndRel !== -1) {
				result = before.slice(0, lineStart) + after.slice(lineEndRel + 1);
			} else if (lineStart > 0) {
				result = before.slice(0, lineStart - 1);
			} else {
				result = "";
			}
		} else {
			const trimmedBefore = before.replace(/[ \t]+$/, "");
			const trimmedAfter = after.replace(/^[ \t]+/, "");
			const needSpace =
				trimmedBefore.length > 0 &&
				trimmedAfter.length > 0 &&
				!trimmedBefore.endsWith("\n") &&
				!trimmedAfter.startsWith("\n") &&
				!/[([{\s]$/.test(trimmedBefore) &&
				!/^[)\]},.;:!?\s]/.test(trimmedAfter);
			result = trimmedBefore + (needSpace ? " " : "") + trimmedAfter;
		}
	}
	return result.replace(/^\n+|\n+$/g, "");
}

export function scoreFuzzyText(query: string, target: string, contiguousOnly = false): number | null {
	const q = query.trim().toLowerCase();
	if (!q) return 0;
	const t = target.toLowerCase();
	if (t === q) return 0;
	if (t.startsWith(q)) return 2 + (t.length - q.length) * 0.01;
	const idx = t.indexOf(q);
	if (idx >= 0) return 10 + idx * 0.25 + (t.length - q.length) * 0.01;
	if (contiguousOnly) return null;
	const fm = fuzzyMatch(q, t);
	return fm.matches ? 40 + fm.score : null;
}
