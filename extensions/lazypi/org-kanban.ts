import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Type } from "typebox";

export type OrgPriority = "A" | "B" | "C";

export interface OrgKanbanColumn {
	id: string;
	keyword: string;
	label: string;
	isDone: boolean;
}

export interface OrgKanbanCard {
	id: string;
	filePath: string;
	lineNumber: number;
	endLineNumber: number;
	level: number;
	status: string;
	priority?: OrgPriority;
	title: string;
	tags: string[];
	scheduled?: string;
	deadline?: string;
	closed?: string;
	properties: Record<string, string>;
	body: string;
}

export interface OrgKanbanBoard {
	columns: OrgKanbanColumn[];
	cards: OrgKanbanCard[];
	files: string[];
	warnings: string[];
}

export interface OrgKanbanOptions {
	cwd?: string;
	files?: string[];
	env?: NodeJS.ProcessEnv;
	allowedRoots?: string[];
	allowOutsideRoots?: boolean;
}

export interface CardFilter {
	status?: string;
	tag?: string;
	priority?: OrgPriority;
	query?: string;
	filePath?: string;
}

export interface CreateCardOptions {
	filePath: string;
	title: string;
	status?: string;
	priority?: OrgPriority;
	tags?: string[];
	body?: string;
	level?: number;
}

export interface UpdateCardPatch {
	title?: string;
	status?: string;
	priority?: OrgPriority | null;
	tags?: string[];
	body?: string;
}

export const DEFAULT_COLUMNS: OrgKanbanColumn[] = [
	{ id: "TODO", keyword: "TODO", label: "TODO", isDone: false },
	{ id: "IN-PROGRESS", keyword: "IN-PROGRESS", label: "IN-PROGRESS", isDone: false },
	{ id: "WAIT", keyword: "WAIT", label: "WAIT", isDone: false },
	{ id: "DONE", keyword: "DONE", label: "DONE", isDone: true },
];

const HEADING_RE = /^(\*+)\s+(.*)$/;
const PRIORITY_RE = /^\[#([A-C])\]\s+(.*)$/;
const TAGS_RE = /\s+(:[A-Za-z0-9_@#%:]+:)\s*$/;
const TODO_DIRECTIVE_RE = /^#\+(?:TODO|SEQ_TODO):\s*(.+)$/i;
const SCHEDULED_RE = /SCHEDULED:\s*(<[^>]+>|\[[^\]]+\])/;
const DEADLINE_RE = /DEADLINE:\s*(<[^>]+>|\[[^\]]+\])/;
const CLOSED_RE = /CLOSED:\s*(<[^>]+>|\[[^\]]+\])/;
const DRAWER_START_RE = /^:([A-Za-z0-9_-]+):$/;
const BEGIN_BLOCK_RE = /^\s*#\+BEGIN_([A-Za-z0-9_-]+)/i;
const END_BLOCK_RE = /^\s*#\+END_([A-Za-z0-9_-]+)/i;
const PROP_LINE_RE = /^\s*:([A-Za-z0-9_-]+):\s*(.*)$/;

function stripBom(raw: string): { bom: string; text: string } {
	if (raw.startsWith("\uFEFF")) {
		return { bom: "\uFEFF", text: raw.slice(1) };
	}
	return { bom: "", text: raw };
}

function sanitizeSingleLine(value: string): string {
	return value.replace(/[\r\n]+/g, " ").trim();
}

function detectLineEnding(content: string): "\r\n" | "\n" {
	return content.includes("\r\n") ? "\r\n" : "\n";
}

function splitLines(content: string): string[] {
	return content.replace(/\r\n/g, "\n").split("\n");
}

function atomicWriteFile(filePath: string, content: string): void {
	const dir = dirname(filePath);
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true });
	}
	const tmpPath = join(
		dir,
		`.lazypi-org-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`,
	);
	writeFileSync(tmpPath, content, "utf8");
	renameSync(tmpPath, filePath);
}

function getAllowedRoots(options: OrgKanbanOptions = {}): string[] {
	const cwd = resolve(options.cwd ?? process.cwd());
	const roots = new Set<string>();
	if (options.allowedRoots && options.allowedRoots.length > 0) {
		for (const root of options.allowedRoots) {
			roots.add(resolve(cwd, root));
		}
	} else {
		roots.add(cwd);
		if (options.files) {
			for (const entry of options.files) {
				const abs = resolve(cwd, entry);
				roots.add(existsSync(abs) && statSync(abs).isDirectory() ? abs : dirname(abs));
			}
		}
	}
	return [...roots];
}

function resolveRealOrNearestParent(targetPath: string): string {
	let cur = resolve(targetPath);
	const tail: string[] = [];
	while (!existsSync(cur)) {
		const parent = dirname(cur);
		if (parent === cur) break;
		tail.push(cur.slice(parent.length + (parent.endsWith("/") || parent.endsWith("\\") ? 0 : 1)));
		cur = parent;
	}
	const realBase = existsSync(cur) ? realpathSync(cur) : cur;
	return tail.length > 0 ? join(realBase, ...tail.reverse()) : realBase;
}

export function assertPathAllowed(filePath: string, options: OrgKanbanOptions = {}): string {
	const cwd = resolve(options.cwd ?? process.cwd());
	const resolved = isAbsolute(filePath) ? resolve(filePath) : resolve(cwd, filePath);
	if (!resolved.toLowerCase().endsWith(".org")) {
		throw new Error(`Only .org files are allowed: ${filePath}`);
	}
	if (options.allowOutsideRoots) {
		return resolved;
	}
	const realTarget = resolveRealOrNearestParent(resolved);
	const roots = getAllowedRoots(options).map(resolveRealOrNearestParent);
	const allowed = roots.some((root) => {
		const rel = relative(root, realTarget);
		return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
	});
	if (!allowed) {
		throw new Error(`Path outside allowed roots: ${filePath}`);
	}
	return resolved;
}

function splitEnvPaths(raw: string): string[] {
	return raw
		.split(delimiter)
		.map((s) => s.trim())
		.filter(Boolean);
}

export function discoverOrgFiles(options: OrgKanbanOptions = {}): {
	files: string[];
	warnings: string[];
} {
	const cwd = resolve(options.cwd ?? process.cwd());
	const env = options.env ?? process.env;
	const warnings: string[] = [];
	const found = new Set<string>();

	const collectEntry = (entry: string) => {
		const abs = isAbsolute(entry) ? resolve(entry) : resolve(cwd, entry);
		if (!existsSync(abs)) {
			warnings.push(`Org path not found: ${entry}`);
			return;
		}
		const st = statSync(abs);
		if (st.isDirectory()) {
			const entries = readdirSync(abs)
				.filter((name) => name.toLowerCase().endsWith(".org"))
				.sort();
			for (const name of entries) {
				found.add(join(abs, name));
			}
		} else if (st.isFile()) {
			found.add(abs);
		}
	};

	if (options.files && options.files.length > 0) {
		for (const entry of options.files) {
			collectEntry(entry);
		}
	} else if (env.LAZYPI_ORG_AGENDA_FILES && env.LAZYPI_ORG_AGENDA_FILES.trim()) {
		for (const entry of splitEnvPaths(env.LAZYPI_ORG_AGENDA_FILES)) {
			collectEntry(entry);
		}
	} else {
		const candidates = [join(cwd, "tasks.org"), join(cwd, "todo.org")];
		for (const file of candidates) {
			if (existsSync(file) && statSync(file).isFile()) {
				found.add(file);
			}
		}
		const orgDir = join(cwd, "org");
		if (existsSync(orgDir) && statSync(orgDir).isDirectory()) {
			const entries = readdirSync(orgDir)
				.filter((name) => name.toLowerCase().endsWith(".org"))
				.sort();
			for (const name of entries) {
				found.add(join(orgDir, name));
			}
		}
	}

	return { files: [...found], warnings };
}

export function parseTodoSequences(lines: string[]): OrgKanbanColumn[] {
	const columns: OrgKanbanColumn[] = [];
	const seen = new Set<string>();
	let inBlock: string | null = null;

	for (const line of lines) {
		if (inBlock !== null) {
			const endMatch = line.match(END_BLOCK_RE);
			if (endMatch && endMatch[1].toUpperCase() === inBlock) {
				inBlock = null;
			}
			continue;
		}
		const beginMatch = line.match(BEGIN_BLOCK_RE);
		if (beginMatch) {
			inBlock = beginMatch[1].toUpperCase();
			continue;
		}
		const m = line.match(TODO_DIRECTIVE_RE);
		if (!m) continue;
		const spec = m[1].trim();
		const parts = spec.split("|");
		const activeRaw = (parts[0] ?? "").trim().split(/\s+/).filter(Boolean);
		const doneRaw =
			parts.length > 1 ? parts.slice(1).join(" ").trim().split(/\s+/).filter(Boolean) : [];

		const cleanKw = (token: string) => token.replace(/\([^)]*\)$/, "").trim();
		const activeKws = activeRaw.map(cleanKw).filter(Boolean);
		const doneKws = doneRaw.map(cleanKw).filter(Boolean);

		if (parts.length === 1 && activeKws.length > 1) {
			const last = activeKws.pop()!;
			doneKws.push(last);
		}

		for (const kw of activeKws) {
			if (!seen.has(kw)) {
				seen.add(kw);
				columns.push({ id: kw, keyword: kw, label: kw, isDone: false });
			}
		}
		for (const kw of doneKws) {
			if (!seen.has(kw)) {
				seen.add(kw);
				columns.push({ id: kw, keyword: kw, label: kw, isDone: true });
			}
		}
	}

	return columns;
}

interface ParsedSectionMeta {
	planningEndIndex: number;
	drawerEndIndex: number;
	scheduled?: string;
	deadline?: string;
	closed?: string;
	properties: Record<string, string>;
}

function parseSectionMeta(lines: string[], headingIndex: number, sectionEndIndex: number): ParsedSectionMeta {
	let idx = headingIndex + 1;
	let scheduled: string | undefined;
	let deadline: string | undefined;
	let closed: string | undefined;

	// Planning lines immediately after heading (SCHEDULED, DEADLINE, CLOSED)
	while (idx <= sectionEndIndex) {
		const trimmed = lines[idx].trim();
		if (!trimmed) break;
		const hasSched = SCHEDULED_RE.exec(trimmed);
		const hasDead = DEADLINE_RE.exec(trimmed);
		const hasClosed = CLOSED_RE.exec(trimmed);
		if (!hasSched && !hasDead && !hasClosed) break;
		if (hasSched) scheduled = hasSched[1];
		if (hasDead) deadline = hasDead[1];
		if (hasClosed) closed = hasClosed[1];
		idx++;
	}
	const planningEndIndex = idx - 1;

	// Consecutive drawers (:PROPERTIES:, :LOGBOOK:, etc.)
	const properties: Record<string, string> = {};
	let drawerEndIndex = planningEndIndex;
	while (idx <= sectionEndIndex) {
		const trimmed = lines[idx].trim();
		const dm = trimmed.match(DRAWER_START_RE);
		if (!dm || dm[1].toUpperCase() === "END") break;
		const isProperties = dm[1].toUpperCase() === "PROPERTIES";
		let d = idx + 1;
		let foundEnd = false;
		while (d <= sectionEndIndex) {
			const dTrimmed = lines[d].trim();
			if (dTrimmed.toUpperCase() === ":END:") {
				drawerEndIndex = d;
				idx = d + 1;
				foundEnd = true;
				break;
			}
			if (isProperties) {
				const pm = lines[d].match(PROP_LINE_RE);
				if (pm) {
					properties[pm[1].toUpperCase()] = pm[2].trim();
				}
			}
			d++;
		}
		if (!foundEnd) break;
	}

	return { planningEndIndex, drawerEndIndex, scheduled, deadline, closed, properties };
}

function parseOrgFile(filePath: string): {
	columns: OrgKanbanColumn[];
	cards: OrgKanbanCard[];
} {
	const { text } = stripBom(readFileSync(filePath, "utf8"));
	const lines = splitLines(text);
	const customColumns = parseTodoSequences(lines);
	const effectiveColumns = customColumns.length > 0 ? customColumns : DEFAULT_COLUMNS;
	const keywordSet = new Set(effectiveColumns.map((c) => c.keyword));

	const headingIndices: number[] = [];
	let inBlock: string | null = null;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (inBlock !== null) {
			const endMatch = line.match(END_BLOCK_RE);
			if (endMatch && endMatch[1].toUpperCase() === inBlock) {
				inBlock = null;
			}
			continue;
		}
		const beginMatch = line.match(BEGIN_BLOCK_RE);
		if (beginMatch) {
			inBlock = beginMatch[1].toUpperCase();
			continue;
		}
		if (HEADING_RE.test(line)) {
			headingIndices.push(i);
		}
	}

	const cards: OrgKanbanCard[] = [];
	for (let h = 0; h < headingIndices.length; h++) {
		const lineIdx = headingIndices[h];
		const nextHeadingIdx = h + 1 < headingIndices.length ? headingIndices[h + 1] : lines.length;
		const sectionEndIndex = nextHeadingIdx - 1;

		const hm = lines[lineIdx].match(HEADING_RE);
		if (!hm) continue;
		const level = hm[1].length;
		let rest = hm[2];

		// Extract TODO keyword
		const firstSpace = rest.search(/\s/);
		const firstToken = firstSpace === -1 ? rest : rest.slice(0, firstSpace);
		if (!keywordSet.has(firstToken)) {
			continue;
		}
		const status = firstToken;
		rest = firstSpace === -1 ? "" : rest.slice(firstSpace).trimStart();

		// Extract optional priority
		let priority: OrgPriority | undefined;
		const pm = rest.match(PRIORITY_RE);
		if (pm) {
			priority = pm[1] as OrgPriority;
			rest = pm[2];
		}

		// Extract trailing tags
		let tags: string[] = [];
		const tm = rest.match(TAGS_RE);
		if (tm) {
			tags = tm[1].split(":").filter(Boolean);
			rest = rest.slice(0, rest.length - tm[0].length);
		}
		const title = rest.trim();

		const meta = parseSectionMeta(lines, lineIdx, sectionEndIndex);
		const bodyStart = meta.drawerEndIndex + 1;
		const bodyLines = bodyStart <= sectionEndIndex ? lines.slice(bodyStart, sectionEndIndex + 1) : [];
		// Trim trailing blank lines from body view while keeping internal formatting
		while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim() === "") {
			bodyLines.pop();
		}

		const id = meta.properties.ID || `${filePath}#L${lineIdx + 1}`;

		cards.push({
			id,
			filePath,
			lineNumber: lineIdx + 1,
			endLineNumber: sectionEndIndex + 1,
			level,
			status,
			priority,
			title,
			tags,
			scheduled: meta.scheduled,
			deadline: meta.deadline,
			closed: meta.closed,
			properties: meta.properties,
			body: bodyLines.join("\n"),
		});
	}

	return { columns: customColumns, cards };
}

export function loadKanbanBoard(options: OrgKanbanOptions = {}): OrgKanbanBoard {
	const { files, warnings } = discoverOrgFiles(options);
	const mergedColumns: OrgKanbanColumn[] = [];
	const seenCol = new Set<string>();
	const cards: OrgKanbanCard[] = [];

	let hasCustomColumns = false;
	for (const filePath of files) {
		try {
			const parsed = parseOrgFile(filePath);
			if (parsed.columns.length > 0) {
				hasCustomColumns = true;
				for (const col of parsed.columns) {
					if (!seenCol.has(col.keyword)) {
						seenCol.add(col.keyword);
						mergedColumns.push(col);
					}
				}
			}
			cards.push(...parsed.cards);
		} catch (err) {
			warnings.push(
				`Failed to read ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}

	const columns = hasCustomColumns ? mergedColumns : [...DEFAULT_COLUMNS];
	// Ensure any card status not in columns is represented
	for (const card of cards) {
		if (!columns.some((c) => c.keyword === card.status)) {
			columns.push({
				id: card.status,
				keyword: card.status,
				label: card.status,
				isDone: card.status === "DONE",
			});
		}
	}

	return { columns, cards, files, warnings };
}

export function listCards(board: OrgKanbanBoard, filter: CardFilter = {}): OrgKanbanCard[] {
	return board.cards.filter((card) => {
		if (filter.status && card.status.toUpperCase() !== filter.status.toUpperCase()) {
			return false;
		}
		if (
			filter.tag &&
			!card.tags.some((t) => t.toLowerCase() === filter.tag!.toLowerCase())
		) {
			return false;
		}
		if (filter.priority && card.priority !== filter.priority) {
			return false;
		}
		if (filter.filePath && resolve(card.filePath) !== resolve(filter.filePath)) {
			return false;
		}
		if (filter.query && filter.query.trim()) {
			const q = filter.query.trim().toLowerCase();
			const haystack = [
				card.title,
				card.status,
				card.priority ?? "",
				card.tags.join(" "),
				card.body,
				card.id,
			]
				.join(" ")
				.toLowerCase();
			if (!haystack.includes(q)) return false;
		}
		return true;
	});
}

function formatHeadingLine(parts: {
	level: number;
	status: string;
	priority?: OrgPriority;
	title: string;
	tags?: string[];
}): string {
	const stars = "*".repeat(Math.max(1, parts.level));
	const cleanStatus = sanitizeSingleLine(parts.status).replace(/\s+/g, "");
	const prio = parts.priority ? ` [#${parts.priority}]` : "";
	const cleanTitle = sanitizeSingleLine(parts.title);
	const cleanTags = (parts.tags ?? [])
		.map((t) => sanitizeSingleLine(t).replace(/^:+|:+$/g, "").replace(/\s+/g, "_"))
		.filter(Boolean);
	const tagSuffix = cleanTags.length > 0 ? ` :${cleanTags.join(":")}:` : "";
	return `${stars} ${cleanStatus}${prio} ${cleanTitle}${tagSuffix}`;
}

function getEffectiveColumnsForFile(filePath: string): OrgKanbanColumn[] {
	if (!existsSync(filePath)) return DEFAULT_COLUMNS;
	const { text } = stripBom(readFileSync(filePath, "utf8"));
	const custom = parseTodoSequences(splitLines(text));
	return custom.length > 0 ? custom : DEFAULT_COLUMNS;
}

function assertValidStatusForFile(filePath: string, status: string): void {
	const cols = getEffectiveColumnsForFile(filePath);
	if (!cols.some((c) => c.keyword === status)) {
		throw new Error(
			`Invalid status "${status}" for ${filePath}. Valid statuses: ${cols.map((c) => c.keyword).join(", ")}`,
		);
	}
}

export function createCard(
	createOpts: CreateCardOptions,
	boardOptions: OrgKanbanOptions = {},
): OrgKanbanCard {
	const filePath = assertPathAllowed(createOpts.filePath, boardOptions);
	const status = sanitizeSingleLine(createOpts.status ?? "TODO").replace(/\s+/g, "");
	if (!status) {
		throw new Error("Card status must be non-empty");
	}
	assertValidStatusForFile(filePath, status);

	const level = createOpts.level ?? 1;
	const heading = formatHeadingLine({
		level,
		status,
		priority: createOpts.priority,
		title: createOpts.title,
		tags: createOpts.tags,
	});

	const rawExisting = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
	const { bom, text: existing } = stripBom(rawExisting);
	const eol = existing ? detectLineEnding(existing) : "\n";
	const newLines: string[] = [heading];
	if (createOpts.body && createOpts.body.trim().length > 0) {
		newLines.push(...splitLines(createOpts.body));
	}

	let nextContent: string;
	if (!existing) {
		nextContent = bom + newLines.join(eol) + eol;
	} else {
		const needsLeadingNewline = !existing.endsWith("\n");
		nextContent = bom + existing + (needsLeadingNewline ? eol : "") + newLines.join(eol) + eol;
	}

	atomicWriteFile(filePath, nextContent);

	const parsed = parseOrgFile(filePath);
	const created = parsed.cards[parsed.cards.length - 1];
	if (!created) {
		throw new Error(`Created card could not be re-parsed from ${filePath}`);
	}
	return created;
}

function findCardOrThrow(cardId: string, options: OrgKanbanOptions = {}): OrgKanbanCard {
	const board = loadKanbanBoard(options);
	const card = board.cards.find((c) => c.id === cardId);
	if (!card) {
		throw new Error(`Card not found: ${cardId}`);
	}
	return card;
}

export function moveCard(
	cardId: string,
	targetStatus: string,
	options: OrgKanbanOptions = {},
): OrgKanbanCard {
	const card = findCardOrThrow(cardId, options);
	const nextStatus = sanitizeSingleLine(targetStatus).replace(/\s+/g, "");
	if (!nextStatus) {
		throw new Error("Target status must be non-empty");
	}
	const filePath = assertPathAllowed(card.filePath, options);
	assertValidStatusForFile(filePath, nextStatus);
	const { bom, text } = stripBom(readFileSync(filePath, "utf8"));
	const eol = detectLineEnding(text);
	const lines = splitLines(text);
	const idx = card.lineNumber - 1;
	const origLine = lines[idx];
	const hm = origLine.match(/^(\*+\s+)(\S+)(.*)$/);
	if (!hm) {
		throw new Error(`Expected Org heading at ${filePath}:${card.lineNumber}`);
	}
	lines[idx] = `${hm[1]}${nextStatus}${hm[3]}`;
	atomicWriteFile(filePath, bom + lines.join(eol));

	const updated = parseOrgFile(filePath).cards.find(
		(c) => c.id === card.id || c.lineNumber === card.lineNumber,
	);
	if (!updated) {
		throw new Error(`Updated card not found after move: ${cardId}`);
	}
	return updated;
}

export function updateCard(
	cardId: string,
	patch: UpdateCardPatch,
	options: OrgKanbanOptions = {},
): OrgKanbanCard {
	const card = findCardOrThrow(cardId, options);
	const filePath = assertPathAllowed(card.filePath, options);
	const nextStatus =
		patch.status !== undefined
			? sanitizeSingleLine(patch.status).replace(/\s+/g, "")
			: card.status;
	if (!nextStatus) {
		throw new Error("Target status must be non-empty");
	}
	if (patch.status !== undefined) {
		assertValidStatusForFile(filePath, nextStatus);
	}

	const { bom, text } = stripBom(readFileSync(filePath, "utf8"));
	const eol = detectLineEnding(text);
	const lines = splitLines(text);
	const idx = card.lineNumber - 1;
	const sectionEndIdx = card.endLineNumber - 1;

	const nextPriority =
		patch.priority === null ? undefined : (patch.priority ?? card.priority);
	const nextHeading = formatHeadingLine({
		level: card.level,
		status: nextStatus,
		priority: nextPriority,
		title: patch.title !== undefined ? patch.title : card.title,
		tags: patch.tags !== undefined ? patch.tags : card.tags,
	});
	lines[idx] = nextHeading;

	if (patch.body !== undefined) {
		const meta = parseSectionMeta(lines, idx, sectionEndIdx);
		const bodyStart = meta.drawerEndIndex + 1;
		const replaceCount = Math.max(0, sectionEndIdx - bodyStart + 1);
		// Preserve trailing blank separator lines before next heading
		let trailingBlanks = 0;
		for (let i = sectionEndIdx; i >= bodyStart; i--) {
			if (lines[i].trim() === "") {
				trailingBlanks++;
			} else {
				break;
			}
		}
		const newBodyLines = patch.body.length > 0 ? splitLines(patch.body) : [];
		while (newBodyLines.length > 0 && newBodyLines[newBodyLines.length - 1].trim() === "") {
			newBodyLines.pop();
		}
		for (let b = 0; b < trailingBlanks; b++) {
			newBodyLines.push("");
		}
		lines.splice(bodyStart, replaceCount, ...newBodyLines);
	}

	atomicWriteFile(filePath, bom + lines.join(eol));

	const updated = parseOrgFile(filePath).cards.find(
		(c) => c.id === card.id || c.lineNumber === card.lineNumber,
	);
	if (!updated) {
		throw new Error(`Updated card not found after update: ${cardId}`);
	}
	return updated;
}

export function commentCard(
	cardId: string,
	comment: string,
	author?: string,
	options: OrgKanbanOptions = {},
): OrgKanbanCard {
	const rawLines = splitLines(comment);
	while (rawLines.length > 0 && rawLines[0].trim() === "") rawLines.shift();
	while (rawLines.length > 0 && rawLines[rawLines.length - 1].trim() === "") rawLines.pop();
	if (rawLines.length === 0) {
		throw new Error("Comment must be non-empty");
	}
	const card = findCardOrThrow(cardId, options);
	const filePath = assertPathAllowed(card.filePath, options);
	const { bom, text } = stripBom(readFileSync(filePath, "utf8"));
	const eol = detectLineEnding(text);
	const lines = splitLines(text);
	const idx = card.lineNumber - 1;
	const sectionEndIdx = card.endLineNumber - 1;
	const meta = parseSectionMeta(lines, idx, sectionEndIdx);

	const now = new Date();
	const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
		now.getDate(),
	).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:${String(
		now.getMinutes(),
	).padStart(2, "0")}`;
	const cleanAuthor = author ? sanitizeSingleLine(author) : "";
	const authorPart = cleanAuthor ? ` (${cleanAuthor})` : "";
	const noteLines = [
		`- [${stamp}]${authorPart}: ${rawLines[0].replace(/\r/g, "").trim()}`,
		...rawLines.slice(1).map((l) => `  ${l.replace(/\r/g, "")}`),
	];

	// Insert before trailing blank lines of the section
	let insertAt = sectionEndIdx + 1;
	while (insertAt > meta.drawerEndIndex + 1 && lines[insertAt - 1].trim() === "") {
		insertAt--;
	}
	lines.splice(insertAt, 0, ...noteLines);

	atomicWriteFile(filePath, bom + lines.join(eol));

	const updated = parseOrgFile(filePath).cards.find(
		(c) => c.id === card.id || c.lineNumber === card.lineNumber,
	);
	if (!updated) {
		throw new Error(`Updated card not found after comment: ${cardId}`);
	}
	return updated;
}

export function createOrgKanbanToolDefinition(
	getOptions: () => OrgKanbanOptions = () => ({}),
) {
	return {
		name: "org_kanban",
		label: "Org Kanban",
		description:
			"Inspect and manage Org-mode / org-agenda backed Kanban cards directly on disk (lossless write-back).",
		parameters: Type.Object({
			action: Type.Union([
				Type.Literal("list"),
				Type.Literal("create"),
				Type.Literal("move"),
				Type.Literal("update"),
				Type.Literal("comment"),
				Type.Literal("columns"),
			]),
			cardId: Type.Optional(Type.String({ description: "Card ID for move/update/comment" })),
			filePath: Type.Optional(Type.String({ description: "Target .org file path for create or list filter" })),
			title: Type.Optional(Type.String({ description: "Card title for create/update" })),
			status: Type.Optional(Type.String({ description: "TODO keyword / column status" })),
			priority: Type.Optional(
				Type.Union([Type.Literal("A"), Type.Literal("B"), Type.Literal("C"), Type.Null()]),
			),
			tags: Type.Optional(Type.Array(Type.String())),
			body: Type.Optional(Type.String({ description: "Card body text" })),
			level: Type.Optional(Type.Number({ description: "Heading level (default 1)" })),
			comment: Type.Optional(Type.String({ description: "Comment text for comment action" })),
			author: Type.Optional(Type.String({ description: "Optional comment author" })),
			tag: Type.Optional(Type.String({ description: "Filter by tag in list action" })),
			query: Type.Optional(Type.String({ description: "Search query in list action" })),
		}),
		async execute(_toolCallId: string, params: Record<string, any>) {
			const opts = getOptions();
			const action = String(params.action ?? "");

			if (action === "columns") {
				const board = loadKanbanBoard(opts);
				const summary = board.columns
					.map((c) => `${c.keyword}${c.isDone ? " (done)" : ""}`)
					.join(", ");
				return {
					content: [{ type: "text" as const, text: `Columns: ${summary}` }],
					details: { columns: board.columns, files: board.files, warnings: board.warnings },
				};
			}

			if (action === "list") {
				if (params.filePath) {
					assertPathAllowed(params.filePath, opts);
				}
				const board = loadKanbanBoard(opts);
				const cards = listCards(board, {
					status: params.status,
					tag: params.tag,
					priority: params.priority,
					query: params.query,
					filePath: params.filePath
						? assertPathAllowed(params.filePath, opts)
						: undefined,
				});
				const lines = cards.map(
					(c) =>
						`[${c.status}]${c.priority ? ` [#${c.priority}]` : ""} ${c.title}${
							c.tags.length ? ` :${c.tags.join(":")}:` : ""
						} (${c.id})`,
				);
				return {
					content: [
						{
							type: "text" as const,
							text: lines.length > 0 ? lines.join("\n") : "No matching cards.",
						},
					],
					details: { count: cards.length, cards, columns: board.columns, warnings: board.warnings },
				};
			}

			if (action === "create") {
				if (!params.title || !String(params.title).trim()) {
					throw new Error("create requires a non-empty title");
				}
				const board = loadKanbanBoard(opts);
				const targetFile =
					params.filePath ||
					board.files[0] ||
					join(resolve(opts.cwd ?? process.cwd()), "tasks.org");
				const card = createCard(
					{
						filePath: targetFile,
						title: String(params.title),
						status: params.status,
						priority: params.priority ?? undefined,
						tags: params.tags,
						body: params.body,
						level: params.level,
					},
					opts,
				);
				return {
					content: [
						{
							type: "text" as const,
							text: `Created card [${card.status}] ${card.title} (${card.id})`,
						},
					],
					details: { card },
				};
			}

			if (action === "move") {
				if (!params.cardId || !params.status) {
					throw new Error("move requires cardId and status");
				}
				const card = moveCard(String(params.cardId), String(params.status), opts);
				return {
					content: [
						{
							type: "text" as const,
							text: `Moved card ${card.id} to ${card.status}`,
						},
					],
					details: { card },
				};
			}

			if (action === "update") {
				if (!params.cardId) {
					throw new Error("update requires cardId");
				}
				const card = updateCard(
					String(params.cardId),
					{
						title: params.title,
						status: params.status,
						priority: params.priority,
						tags: params.tags,
						body: params.body,
					},
					opts,
				);
				return {
					content: [
						{
							type: "text" as const,
							text: `Updated card ${card.id}: [${card.status}] ${card.title}`,
						},
					],
					details: { card },
				};
			}

			if (action === "comment") {
				if (!params.cardId || !params.comment) {
					throw new Error("comment requires cardId and comment");
				}
				const card = commentCard(
					String(params.cardId),
					String(params.comment),
					params.author,
					opts,
				);
				return {
					content: [
						{
							type: "text" as const,
							text: `Added comment to ${card.id}`,
						},
					],
					details: { card },
				};
			}

			throw new Error(`Unsupported org_kanban action: ${action}`);
		},
	};
}
