/**
 * First-class integration for `@juicesharp/rpiv-ask-user-question` via its
 * stable `rpiv:*` event contract and tool schema/result envelope.
 *
 * Keeps zero hard runtime dependency on the plugin package so LazyPi works
 * cleanly whether or not `rpiv-ask-user-question` is installed.
 */

import { getGlyphs, normalizeLineEndings } from "./terminal.ts";

export const ASK_USER_QUESTION_TOOL_NAME = "ask_user_question";

export const ASK_USER_PROMPT_EVENT = "rpiv:ask-user:prompt";
export const ASK_USER_BLOCKED_EVENT = "rpiv:ask-user:blocked";
export const ASK_USER_ANSWER_EVENT = "rpiv:ask-user:answer";
export const ASK_USER_ANSWER_RESULT_EVENT = "rpiv:ask-user:answer-result";

const RECOMMENDED_SUFFIX = /\s*\(Recommended\)$/;
const DECLINE_PREFIX = "User declined to answer questions";

export interface AskUserPromptOption {
	label: string;
	description: string;
	hasPreview?: boolean;
}

export interface AskUserPromptQuestion {
	question: string;
	header: string;
	multiSelect: boolean;
	options: AskUserPromptOption[];
}

export interface AskUserPromptEventPayload {
	questions: ReadonlyArray<AskUserPromptQuestion>;
	toolCallId?: string;
}

export interface AskUserBlockedEventPayload {
	active: boolean;
	toolCallId?: string;
}

export interface AskUserAnswerDetail {
	questionIndex: number;
	question: string;
	kind: "option" | "custom" | "multi";
	answer: string | null;
	selected?: string[];
	notes?: string;
	preview?: string;
}

export interface AskUserQuestionnaireDetails {
	answers: AskUserAnswerDetail[];
	cancelled: boolean;
	globalNote?: string;
	unanswered?: number[];
	error?: string;
}

export interface ActiveAskUserPrompt {
	toolCallId: string;
	questions: AskUserPromptQuestion[];
	headers: string[];
	blocked: boolean;
	startedAt: number;
}

export interface FormattedAskUserResult {
	summary: string;
	output: string;
	cancelled: boolean;
}

export function isAskUserQuestionTool(toolName: string): boolean {
	return toolName.trim().toLowerCase() === ASK_USER_QUESTION_TOOL_NAME;
}

function stripRecommended(label: string): string {
	return label.replace(RECOMMENDED_SUFFIX, "").trim();
}

function truncateText(text: string, maxLen: number): string {
	const cleaned = text.replace(/\s+/g, " ").trim();
	if (cleaned.length <= maxLen) return cleaned;
	return `${cleaned.slice(0, Math.max(1, maxLen - 1))}…`;
}

function parseQuestionsFromArgs(args?: Record<string, unknown>): AskUserPromptQuestion[] {
	if (!args || !Array.isArray(args.questions)) return [];
	const out: AskUserPromptQuestion[] = [];
	for (const raw of args.questions) {
		if (!raw || typeof raw !== "object") continue;
		const q = raw as Record<string, unknown>;
		const question = typeof q.question === "string" ? q.question.trim() : "";
		const header = typeof q.header === "string" ? q.header.trim() : "";
		const multiSelect = q.multiSelect === true;
		const options: AskUserPromptOption[] = Array.isArray(q.options)
			? q.options
					.filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
					.map((o) => ({
						label: typeof o.label === "string" ? o.label : "",
						description: typeof o.description === "string" ? o.description : "",
						hasPreview:
							typeof o.preview === "string"
								? o.preview.length > 0
								: o.hasPreview === true,
					}))
			: [];
		if (question || header) {
			out.push({ question, header, multiSelect, options });
		}
	}
	return out;
}

export function extractAskUserHeaders(
	args?: Record<string, unknown>,
	prompt?: ActiveAskUserPrompt,
): string[] {
	if (prompt && prompt.headers.length > 0) return [...prompt.headers];
	const questions = prompt?.questions.length ? prompt.questions : parseQuestionsFromArgs(args);
	return questions
		.map((q) => q.header.trim() || truncateText(q.question, 24))
		.filter((h) => h.length > 0);
}

export function describeAskUserTarget(
	args?: Record<string, unknown>,
	prompt?: ActiveAskUserPrompt,
): string {
	const headers = extractAskUserHeaders(args, prompt);
	if (headers.length > 0) {
		return truncateText(headers.join(" · "), 72);
	}
	return "questionnaire";
}

function isQuestionnaireDetails(value: unknown): value is AskUserQuestionnaireDetails {
	if (!value || typeof value !== "object") return false;
	const obj = value as Record<string, unknown>;
	return Array.isArray(obj.answers) && typeof obj.cancelled === "boolean";
}

function formatSingleAnswerValue(answer: AskUserAnswerDetail | undefined): string {
	if (!answer) return "not answered";
	const typed =
		typeof answer.answer === "string" && answer.answer.trim().length > 0
			? `"${answer.answer.trim()}"`
			: undefined;
	if (answer.kind === "option") {
		return stripRecommended(answer.answer ?? "") || "not answered";
	}
	if (answer.kind === "custom") {
		return typed ?? "not answered";
	}
	const picks = [
		...(Array.isArray(answer.selected) ? answer.selected.map(stripRecommended) : []),
		...(typed ? [typed] : []),
	].filter(Boolean);
	return picks.length > 0 ? picks.join(", ") : "not answered";
}

function stripPreviewFences(preview: string): string[] {
	const lines = normalizeLineEndings(preview).split("\n");
	const start = lines[0]?.trim().startsWith("```") ? 1 : 0;
	const end =
		lines.length > start && lines[lines.length - 1]?.trim() === "```"
			? lines.length - 1
			: lines.length;
	return lines.slice(start, end);
}

function firstNonEmptyTrimmed(text: string): string | undefined {
	let start = 0;
	const len = text.length;
	while (start < len) {
		const nl = text.indexOf("\n", start);
		const end = nl === -1 ? len : nl;
		const trimmed = text.slice(start, end).trim();
		if (trimmed.length > 0) return trimmed;
		if (nl === -1) break;
		start = nl + 1;
	}
	return undefined;
}

export function formatAskUserResult(
	args: Record<string, unknown> | undefined,
	details: unknown,
	fallbackText: string,
	isError: boolean,
): FormattedAskUserResult {
	const g = getGlyphs();
	const cleanFallback = normalizeLineEndings(fallbackText);
	const firstLine = firstNonEmptyTrimmed(cleanFallback) ?? "done";

	const parsed = isQuestionnaireDetails(details) ? details : undefined;
	if (isError || parsed?.error) {
		return {
			summary: `${g.cross} ${truncateText(firstLine, 38)}`,
			output: cleanFallback || firstLine,
			cancelled: false,
		};
	}

	if (!parsed) {
		if (firstLine.startsWith(DECLINE_PREFIX)) {
			return {
				summary: `${g.cross} no answer`,
				output: `${g.cross} no answer`,
				cancelled: true,
			};
		}
		return {
			summary: `${g.check} ${truncateText(firstLine, 38)}`,
			output: cleanFallback || firstLine,
			cancelled: false,
		};
	}

	if (parsed.cancelled) {
		const outLines = [`${g.cross} no answer`];
		if (parsed.globalNote?.trim()) {
			outLines.push(`${g.pencil} ${parsed.globalNote.trim()}`);
		}
		return {
			summary: `${g.cross} no answer`,
			output: outLines.join("\n"),
			cancelled: true,
		};
	}

	const argQuestions = parseQuestionsFromArgs(args);
	const totalQuestions = Math.max(argQuestions.length, parsed.answers.length);
	const lines: string[] = [];

	if (totalQuestions <= 1) {
		const q = argQuestions[0];
		const ans = parsed.answers[0];
		const ansText = formatSingleAnswerValue(ans);
		const qText = q?.question || ans?.question;
		if (qText) lines.push(qText);
		lines.push(`${g.check} ${ansText}`);
		if (ans?.preview?.trim()) {
			for (const pl of stripPreviewFences(ans.preview).slice(0, 6)) {
				lines.push(`│ ${pl}`);
			}
		}
		if (ans?.notes?.trim()) {
			lines.push(`${g.pencil} ${ans.notes.trim()}`);
		}
		if (parsed.globalNote?.trim()) {
			lines.push(`${g.pencil} ${parsed.globalNote.trim()}`);
		}
		return {
			summary: `${g.check} ${truncateText(ansText, 38)}`,
			output: lines.join("\n"),
			cancelled: false,
		};
	}

	const compactPairs: string[] = [];
	let answeredCount = 0;
	for (let i = 0; i < totalQuestions; i++) {
		const q = argQuestions[i];
		const ans = parsed.answers.find((a) => a.questionIndex === i);
		const header = q?.header || `Q${i + 1}`;
		const ansText = formatSingleAnswerValue(ans);
		if (ans) {
			answeredCount++;
			compactPairs.push(`${header}: ${ansText}`);
		}
		lines.push(`${header}: ${ans ? `${g.check} ${ansText}` : `${g.cross} not answered`}`);
		const qText = q?.question || ans?.question;
		if (qText) lines.push(`  ${qText}`);
		if (ans?.preview?.trim()) {
			for (const pl of stripPreviewFences(ans.preview).slice(0, 4)) {
				lines.push(`  │ ${pl}`);
			}
		}
		if (ans?.notes?.trim()) {
			lines.push(`  ${g.pencil} ${ans.notes.trim()}`);
		}
	}
	if (parsed.globalNote?.trim()) {
		lines.push(`${g.pencil} ${parsed.globalNote.trim()}`);
	}

	const compactJoined = compactPairs.join(" · ");
	const summary =
		compactJoined.length > 0 && compactJoined.length <= 40
			? `${g.check} ${compactJoined}`
			: `${g.check} ${answeredCount}/${totalQuestions} answered`;

	return {
		summary,
		output: lines.join("\n"),
		cancelled: false,
	};
}

/**
 * Tracks live `rpiv-ask-user-question` prompts and blocked waits across
 * potentially concurrent tool calls.
 */
export class AskUserQuestionTracker {
	private readonly prompts = new Map<string, ActiveAskUserPrompt>();

	onPrompt(payload: unknown): ActiveAskUserPrompt | undefined {
		if (!payload || typeof payload !== "object") return undefined;
		const obj = payload as Partial<AskUserPromptEventPayload>;
		const toolCallId =
			typeof obj.toolCallId === "string" && obj.toolCallId.trim()
				? obj.toolCallId.trim()
				: "__default__";
		const rawQuestions = Array.isArray(obj.questions) ? obj.questions : [];
		const questions: AskUserPromptQuestion[] = rawQuestions
			.filter((q): q is AskUserPromptQuestion => Boolean(q && typeof q === "object"))
			.map((q) => ({
				question: typeof q.question === "string" ? q.question : "",
				header: typeof q.header === "string" ? q.header : "",
				multiSelect: q.multiSelect === true,
				options: Array.isArray(q.options) ? [...q.options] : [],
			}));
		const headers = questions
			.map((q) => q.header.trim() || truncateText(q.question, 24))
			.filter(Boolean);
		const existing = this.prompts.get(toolCallId);
		const next: ActiveAskUserPrompt = {
			toolCallId,
			questions,
			headers,
			blocked: existing?.blocked ?? false,
			startedAt: existing?.startedAt ?? Date.now(),
		};
		this.prompts.set(toolCallId, next);
		return next;
	}

	onBlocked(payload: unknown): boolean {
		if (!payload || typeof payload !== "object") return this.isBlocked();
		const obj = payload as Partial<AskUserBlockedEventPayload>;
		if (typeof obj.active !== "boolean") return this.isBlocked();
		const toolCallId =
			typeof obj.toolCallId === "string" && obj.toolCallId.trim()
				? obj.toolCallId.trim()
				: "__default__";

		if (obj.active) {
			const existing = this.prompts.get(toolCallId);
			if (existing) {
				existing.blocked = true;
			} else {
				this.prompts.set(toolCallId, {
					toolCallId,
					questions: [],
					headers: [],
					blocked: true,
					startedAt: Date.now(),
				});
			}
		} else {
			this.prompts.delete(toolCallId);
			if (toolCallId !== "__default__" && this.prompts.size === 1 && this.prompts.has("__default__")) {
				this.prompts.delete("__default__");
			}
		}
		return this.isBlocked();
	}

	onToolStart(toolCallId: string, args: Record<string, unknown>): void {
		if (!toolCallId) return;
		const existing = this.prompts.get(toolCallId);
		if (existing && existing.headers.length > 0) return;
		const questions = parseQuestionsFromArgs(args);
		const headers = extractAskUserHeaders(args);
		this.prompts.set(toolCallId, {
			toolCallId,
			questions,
			headers,
			blocked: existing?.blocked ?? false,
			startedAt: existing?.startedAt ?? Date.now(),
		});
	}

	onToolEnd(toolCallId: string): void {
		if (!toolCallId) return;
		this.prompts.delete(toolCallId);
	}

	getPrompt(toolCallId: string): ActiveAskUserPrompt | undefined {
		return this.prompts.get(toolCallId);
	}

	getActivePrompts(): ActiveAskUserPrompt[] {
		return Array.from(this.prompts.values()).filter((p) => p.blocked);
	}

	isBlocked(): boolean {
		for (const p of this.prompts.values()) {
			if (p.blocked) return true;
		}
		return false;
	}

	getActiveHeaders(): string[] {
		const seen = new Set<string>();
		const out: string[] = [];
		for (const p of this.prompts.values()) {
			if (!p.blocked) continue;
			for (const h of p.headers) {
				if (!seen.has(h)) {
					seen.add(h);
					out.push(h);
				}
			}
		}
		return out;
	}

	clear(): void {
		this.prompts.clear();
	}
}
