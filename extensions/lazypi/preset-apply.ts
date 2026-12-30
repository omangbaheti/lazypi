import { PALETTE, paint, renderBoxPane, sanitizeTerminalLine, stripForcedBg } from "./ansi.ts";
import { PRESET_NAME_RE, clampThinkingLevel, normalizePresetSlug } from "./presets-store.ts";
import { getGlyphs } from "./terminal.ts";
import type { PresetModelOption, PresetThinkingLevel, SubagentPreset } from "./types.ts";
import { fitCell } from "./ui-kit.ts";

export type ApplicablePreset = SubagentPreset & { visibleSkills?: string[] };

export interface PresetSessionState {
	model: string;
	thinking: PresetThinkingLevel;
	systemPrompt?: string;
	skills: string[];
	visibleSkills: string[];
	tools: string[];
	mcpServers: string[];
}

export interface PresetSessionSnapshot {
	capturedAt: number;
	state: PresetSessionState;
}

export type PresetCacheImpact = "none" | "partial" | "bust";

export type PresetFieldKey =
	| "model"
	| "thinking"
	| "systemPrompt"
	| "skills"
	| "visibleSkills"
	| "tools"
	| "mcpServers";

export interface PresetFieldDiff<T = unknown> {
	field: PresetFieldKey;
	changed: boolean;
	inherited: boolean;
	from: T;
	to: T;
	note?: string;
}

export interface PresetApplyImpact {
	presetName: string;
	hasChanges: boolean;
	changedFields: PresetFieldKey[];
	diffs: {
		model: PresetFieldDiff<string>;
		thinking: PresetFieldDiff<PresetThinkingLevel>;
		systemPrompt: PresetFieldDiff<string | undefined>;
		skills: PresetFieldDiff<string[]>;
		visibleSkills: PresetFieldDiff<string[]>;
		tools: PresetFieldDiff<string[]>;
		mcpServers: PresetFieldDiff<string[]>;
	};
	effectiveState: PresetSessionState;
	cacheImpact: PresetCacheImpact;
	cacheReasons: string[];
	warnings: string[];
	thinkingClamped?: {
		requested: PresetThinkingLevel;
		applied: PresetThinkingLevel;
		model: string;
	};
}

export interface PresetSessionAdapter {
	getCurrentState: () => PresetSessionState | Promise<PresetSessionState>;
	setModel?: (model: string) => void | Promise<void>;
	setThinking?: (thinking: PresetThinkingLevel) => void | Promise<void>;
	setSystemPromptOverride?: (systemPrompt: string | undefined) => void | Promise<void>;
	setSkillConfig?: (config: { skills: string[]; visibleSkills: string[] }) => void | Promise<void>;
	setTools?: (tools: string[]) => void | Promise<void>;
	setMcpServers?: (mcpServers: string[]) => void | Promise<void>;
}

export interface PresetApplyResult {
	ok: boolean;
	presetName: string;
	impact: PresetApplyImpact;
	appliedFields: PresetFieldKey[];
	baselineCaptured: boolean;
	rolledBack?: boolean;
	rollbackErrors?: string[];
	error?: string;
}

export interface PresetRevertResult {
	ok: boolean;
	revertedFromPreset?: string;
	restoredState?: PresetSessionState;
	restoredFields: PresetFieldKey[];
	error?: string;
}

export type ApplyPresetCommand =
	| { kind: "apply"; presetName: string }
	| { kind: "revert" }
	| { kind: "picker" };

const ORDERED_FIELDS: readonly PresetFieldKey[] = [
	"model",
	"thinking",
	"systemPrompt",
	"skills",
	"visibleSkills",
	"tools",
	"mcpServers",
];

const CACHE_BUST_REASONS: ReadonlyArray<[PresetFieldKey, string]> = [
	["model", "Switching model invalidates the prompt prefix cache"],
	["systemPrompt", "Mutating system prompt invalidates the prompt prefix cache"],
	["skills", "Changing injected skills alters system context and busts the prompt cache"],
	["visibleSkills", "Changing visible skills alters the skill catalog and busts the prompt cache"],
	["tools", "Changing enabled tools alters tool definitions and busts the prompt cache"],
	["mcpServers", "Changing MCP servers alters tool definitions and busts the prompt cache"],
];

const MAX_HISTORY_ENTRIES = 32;

const EMPTY_STATE = (thinking: PresetThinkingLevel = "off"): PresetSessionState => ({
	model: "",
	thinking,
	skills: [],
	visibleSkills: [],
	tools: [],
	mcpServers: [],
});

function normalizeList(items?: readonly string[]): string[] {
	if (!Array.isArray(items)) return [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of items) {
		const trimmed = typeof raw === "string" ? raw.trim() : "";
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out;
}

function listsEqual(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	const sa = [...a].sort();
	const sb = [...b].sort();
	for (let i = 0; i < sa.length; i++) if (sa[i] !== sb[i]) return false;
	return true;
}

function cloneState(s: PresetSessionState): PresetSessionState {
	return {
		model: s.model,
		thinking: s.thinking,
		systemPrompt: s.systemPrompt,
		skills: [...s.skills],
		visibleSkills: [...s.visibleSkills],
		tools: [...s.tools],
		mcpServers: [...s.mcpServers],
	};
}

function findModelOption(modelId: string, modelOptions?: readonly PresetModelOption[]): PresetModelOption | undefined {
	if (!modelId || !modelOptions?.length) return undefined;
	const target = modelId.trim().toLowerCase();
	return (
		modelOptions.find((m) => m.fullId.toLowerCase() === target) ??
		modelOptions.find((m) => m.id.toLowerCase() === target)
	);
}

export function analyzePresetApplyImpact(
	current: PresetSessionState,
	preset: ApplicablePreset,
	modelOptions?: readonly PresetModelOption[],
): PresetApplyImpact {
	const currentSkills = normalizeList(current.skills);
	const currentVisibleSkills = normalizeList(current.visibleSkills);
	const currentTools = normalizeList(current.tools);
	const currentMcp = normalizeList(current.mcpServers);
	const warnings: string[] = [];

	const currentModelOption = findModelOption(current.model, modelOptions);
	const presetModel = (preset.model ?? "").trim();
	const modelInherited = presetModel.length === 0;
	const rawEffectiveModel = modelInherited ? current.model : presetModel;
	const modelOption = findModelOption(rawEffectiveModel, modelOptions);
	if (!modelInherited && modelOptions?.length && !modelOption) {
		warnings.push(`Model "${presetModel}" was not found in available model options.`);
	}
	const effectiveModel = modelOption?.fullId ?? rawEffectiveModel;

	const supportedThinkingLevels =
		modelOption?.supportedThinkingLevels?.length
			? modelOption.supportedThinkingLevels
			: modelOption?.reasoning === false
				? (["off"] as PresetThinkingLevel[])
				: undefined;
	let effectiveThinking: PresetThinkingLevel = preset.thinking;
	let thinkingClamped: PresetApplyImpact["thinkingClamped"];
	if (supportedThinkingLevels) {
		const clamped = clampThinkingLevel(preset.thinking, supportedThinkingLevels);
		if (clamped !== preset.thinking) {
			effectiveThinking = clamped;
			thinkingClamped = { requested: preset.thinking, applied: clamped, model: effectiveModel };
			warnings.push(`Model "${effectiveModel}" does not support thinking level "${preset.thinking}"; clamped to "${clamped}".`);
		}
	}

	const hasPresetPrompt = typeof preset.systemPrompt === "string" && preset.systemPrompt.trim().length > 0;
	const effectiveSystemPrompt = hasPresetPrompt ? preset.systemPrompt : current.systemPrompt;

	const presetSkills = normalizeList(preset.skills);
	const effectiveSkills = presetSkills.length === 0 ? currentSkills : presetSkills;
	const injectedSet = new Set(effectiveSkills);
	const presetVisibleSkills = normalizeList(preset.visibleSkills);
	const effectiveVisibleSkills = (presetVisibleSkills.length === 0 ? currentVisibleSkills : presetVisibleSkills).filter(
		(s) => !injectedSet.has(s),
	);
	const presetTools = normalizeList(preset.tools);
	const effectiveTools = presetTools.length === 0 ? currentTools : presetTools;
	const presetMcp = normalizeList(preset.mcpServers);
	const effectiveMcp = presetMcp.length === 0 ? currentMcp : presetMcp;

	const diffs: PresetApplyImpact["diffs"] = {
		model: { field: "model", changed: effectiveModel !== (currentModelOption?.fullId ?? current.model), inherited: modelInherited, from: current.model, to: effectiveModel },
		thinking: {
			field: "thinking",
			changed: effectiveThinking !== current.thinking,
			inherited: false,
			from: current.thinking,
			to: effectiveThinking,
			note: thinkingClamped ? `clamped from ${thinkingClamped.requested} to ${thinkingClamped.applied}` : undefined,
		},
		systemPrompt: { field: "systemPrompt", changed: effectiveSystemPrompt !== current.systemPrompt, inherited: !hasPresetPrompt, from: current.systemPrompt, to: effectiveSystemPrompt },
		skills: { field: "skills", changed: !listsEqual(currentSkills, effectiveSkills), inherited: presetSkills.length === 0, from: currentSkills, to: effectiveSkills },
		visibleSkills: { field: "visibleSkills", changed: !listsEqual(currentVisibleSkills, effectiveVisibleSkills), inherited: presetVisibleSkills.length === 0, from: currentVisibleSkills, to: effectiveVisibleSkills },
		tools: { field: "tools", changed: !listsEqual(currentTools, effectiveTools), inherited: presetTools.length === 0, from: currentTools, to: effectiveTools },
		mcpServers: { field: "mcpServers", changed: !listsEqual(currentMcp, effectiveMcp), inherited: presetMcp.length === 0, from: currentMcp, to: effectiveMcp },
	};

	const changedFields = ORDERED_FIELDS.filter((k) => diffs[k].changed);
	const cacheReasons = CACHE_BUST_REASONS.filter(([k]) => diffs[k].changed).map(([, msg]) => msg);
	let cacheImpact: PresetCacheImpact = "none";
	if (cacheReasons.length > 0) {
		cacheImpact = "bust";
	} else if (diffs.thinking.changed) {
		cacheImpact = "partial";
		cacheReasons.push("Changing thinking level preserves prompt prefix but may partially affect cache reuse");
	}

	return {
		presetName: preset.name,
		hasChanges: changedFields.length > 0,
		changedFields,
		diffs,
		effectiveState: {
			model: effectiveModel,
			thinking: effectiveThinking,
			systemPrompt: effectiveSystemPrompt,
			skills: effectiveSkills,
			visibleSkills: effectiveVisibleSkills,
			tools: effectiveTools,
			mcpServers: effectiveMcp,
		},
		cacheImpact,
		cacheReasons,
		warnings,
		thinkingClamped,
	};
}

async function syncStateToAdapter(
	from: PresetSessionState,
	to: PresetSessionState,
	adapter: PresetSessionAdapter,
	applied: PresetFieldKey[],
	skipped?: PresetFieldKey[],
	rollbacks?: Array<() => Promise<void> | void>,
): Promise<void> {
	const applySingle = async <T>(
		field: PresetFieldKey,
		changed: boolean,
		setter: ((val: T) => void | Promise<void>) | undefined,
		nextVal: T,
		prevVal: T,
	): Promise<void> => {
		if (!changed) return;
		if (!setter) {
			skipped?.push(field);
			return;
		}
		await setter(nextVal);
		applied.push(field);
		rollbacks?.push(() => setter(prevVal));
	};

	await applySingle("model", to.model !== from.model, adapter.setModel, to.model, from.model);
	await applySingle("thinking", to.thinking !== from.thinking, adapter.setThinking, to.thinking, from.thinking);
	await applySingle("systemPrompt", to.systemPrompt !== from.systemPrompt, adapter.setSystemPromptOverride, to.systemPrompt, from.systemPrompt);

	const skillsChanged = !listsEqual(from.skills, to.skills);
	const visChanged = !listsEqual(from.visibleSkills, to.visibleSkills);
	if (skillsChanged || visChanged) {
		if (adapter.setSkillConfig) {
			await adapter.setSkillConfig({ skills: [...to.skills], visibleSkills: [...to.visibleSkills] });
			if (skillsChanged) applied.push("skills");
			if (visChanged) applied.push("visibleSkills");
			rollbacks?.push(() => adapter.setSkillConfig?.({ skills: [...from.skills], visibleSkills: [...from.visibleSkills] }));
		} else {
			if (skillsChanged) skipped?.push("skills");
			if (visChanged) skipped?.push("visibleSkills");
		}
	}

	await applySingle("tools", !listsEqual(from.tools, to.tools), adapter.setTools, [...to.tools], [...from.tools]);
	await applySingle("mcpServers", !listsEqual(from.mcpServers, to.mcpServers), adapter.setMcpServers, [...to.mcpServers], [...from.mcpServers]);
}

export class InPlacePresetManager {
	private baseline: PresetSessionSnapshot | null = null;
	private appliedPresetName: string | null = null;
	private appliedAt: number | null = null;
	private lastImpact: PresetApplyImpact | null = null;
	private history: string[] = [];
	private inFlight = false;

	isActive(): boolean {
		return this.appliedPresetName !== null && this.baseline !== null;
	}

	getBaseline(): PresetSessionSnapshot | null {
		return this.baseline ? { capturedAt: this.baseline.capturedAt, state: cloneState(this.baseline.state) } : null;
	}

	getActivePresetName(): string | null {
		return this.appliedPresetName;
	}

	getAppliedAt(): number | null {
		return this.appliedAt;
	}

	getLastImpact(): PresetApplyImpact | null {
		return this.lastImpact;
	}

	getHistory(): string[] {
		return [...this.history];
	}

	private async withLock<T>(fn: () => Promise<T>): Promise<T> {
		this.inFlight = true;
		try {
			return await fn();
		} finally {
			this.inFlight = false;
		}
	}

	async apply(
		preset: ApplicablePreset,
		adapter: PresetSessionAdapter,
		modelOptions?: readonly PresetModelOption[],
	): Promise<PresetApplyResult> {
		if (this.inFlight) {
			return {
				ok: false,
				presetName: preset.name,
				impact: analyzePresetApplyImpact(EMPTY_STATE(preset.thinking), preset, modelOptions),
				appliedFields: [],
				baselineCaptured: false,
				error: "Another preset apply or revert operation is already in progress.",
			};
		}

		return this.withLock(async () => {
			let capturedBaselineNow = false;
			const appliedFields: PresetFieldKey[] = [];
			const skippedFields: PresetFieldKey[] = [];
			const rollbacks: Array<() => Promise<void> | void> = [];
			let impact: PresetApplyImpact | undefined;

			try {
				const before = cloneState(await adapter.getCurrentState());
				impact = analyzePresetApplyImpact(before, preset, modelOptions);
				capturedBaselineNow = this.baseline === null;
				if (capturedBaselineNow) this.baseline = { capturedAt: Date.now(), state: cloneState(before) };

				const syncFrom = { ...before, model: impact.diffs.model.changed ? before.model : impact.effectiveState.model };
				await syncStateToAdapter(syncFrom, impact.effectiveState, adapter, appliedFields, skippedFields, rollbacks);
				if (skippedFields.length > 0) {
					impact.warnings.push(`Skipped unsupported session setter(s): ${skippedFields.join(", ")}.`);
				}

				this.appliedPresetName = preset.name;
				this.appliedAt = Date.now();
				this.lastImpact = impact;
				this.history.push(preset.name);
				if (this.history.length > MAX_HISTORY_ENTRIES) {
					this.history.splice(0, this.history.length - MAX_HISTORY_ENTRIES);
				}

				return { ok: true, presetName: preset.name, impact, appliedFields, baselineCaptured: capturedBaselineNow };
			} catch (err) {
				const rollbackErrors: string[] = [];
				for (let i = rollbacks.length - 1; i >= 0; i--) {
					try {
						await rollbacks[i]!();
					} catch (rbErr) {
						rollbackErrors.push(rbErr instanceof Error ? rbErr.message : String(rbErr));
					}
				}
				const rolledBack = rollbackErrors.length === 0;
				if (capturedBaselineNow && rolledBack) this.baseline = null;
				return {
					ok: false,
					presetName: preset.name,
					impact: impact ?? analyzePresetApplyImpact(EMPTY_STATE(preset.thinking), preset, modelOptions),
					appliedFields: [],
					baselineCaptured: capturedBaselineNow && !rolledBack,
					rolledBack,
					rollbackErrors: rollbackErrors.length > 0 ? rollbackErrors : undefined,
					error: err instanceof Error ? err.message : String(err),
				};
			}
		});
	}

	async revert(adapter: PresetSessionAdapter): Promise<PresetRevertResult> {
		if (this.inFlight) {
			return { ok: false, restoredFields: [], error: "Another preset apply or revert operation is already in progress." };
		}
		if (!this.baseline) {
			return { ok: false, restoredFields: [], error: "No active preset override to revert." };
		}

		return this.withLock(async () => {
			const target = cloneState(this.baseline!.state);
			const restoredFields: PresetFieldKey[] = [];
			try {
				const current = cloneState(await adapter.getCurrentState());
				await syncStateToAdapter(current, target, adapter, restoredFields);
				const revertedFromPreset = this.appliedPresetName ?? undefined;
				this.baseline = null;
				this.appliedPresetName = null;
				this.appliedAt = null;
				this.lastImpact = null;
				this.history = [];
				return { ok: true, revertedFromPreset, restoredState: target, restoredFields };
			} catch (err) {
				return {
					ok: false,
					revertedFromPreset: this.appliedPresetName ?? undefined,
					restoredFields,
					error: err instanceof Error ? err.message : String(err),
				};
			}
		});
	}
}

export function parseApplyPresetCommand(input: string): ApplyPresetCommand | null {
	const match = /^\/(?:apply-preset|preset-apply)(?:\s+(.*))?$/i.exec(input.trim());
	if (!match) return null;
	const rest = (match[1] ?? "").trim();
	if (!rest) return { kind: "picker" };
	const firstToken = rest.split(/\s+/)[0] ?? "";
	const lower = firstToken.toLowerCase();
	if (lower === "--revert" || lower === "revert") return { kind: "revert" };
	if (firstToken.startsWith("-")) return null;
	const slug = normalizePresetSlug(firstToken.startsWith("@") ? firstToken.slice(1) : firstToken);
	return slug && PRESET_NAME_RE.test(slug) ? { kind: "apply", presetName: slug } : null;
}

export function formatApplyPresetFeedback(result: PresetApplyResult | PresetRevertResult): string {
	const g = getGlyphs();
	if ("restoredFields" in result) {
		if (!result.ok) return `${g.cross} Preset revert failed: ${result.error ?? "unknown error"}`;
		const fromLabel = result.revertedFromPreset ? `@${result.revertedFromPreset}` : "preset";
		const fields = result.restoredFields.length > 0 ? ` (restored: ${result.restoredFields.join(", ")})` : " (already at baseline)";
		return `${g.check} Reverted ${fromLabel} to original session state${fields}`;
	}
	if (!result.ok) {
		const rb = result.rolledBack === true ? " (rolled back)" : result.rolledBack === false ? " (rollback failed)" : "";
		return `${g.cross} Failed to apply @${result.presetName}${rb}: ${result.error ?? "unknown error"}`;
	}
	if (!result.impact.hasChanges) return `${g.check} Preset @${result.presetName} active (no session changes needed)`;
	const fields = result.appliedFields.length > 0 ? result.appliedFields.join(", ") : "none applied";
	const cacheTag = result.impact.cacheImpact !== "none" ? ` · cache: ${result.impact.cacheImpact}` : "";
	const warnTag = result.impact.warnings.length > 0 ? ` · ${result.impact.warnings[0]}` : "";
	return `${g.check} Applied @${result.presetName} (${fields})${cacheTag}${warnTag}`;
}

export function formatActivePresetBadge(manager: InPlacePresetManager): string {
	const name = manager.getActivePresetName();
	return name ? paint(`${getGlyphs().diamond} preset:@${name}`, PALETTE.accent, PALETTE.bold) : "";
}

const sanitizeInline = (text: string): string => stripForcedBg(sanitizeTerminalLine(text.replace(/[\r\n]+/g, " ")));

function formatDiffValue(val: unknown): string {
	if (val === undefined || val === "") return "(none)";
	if (Array.isArray(val) && val.length === 0) return "(inherit)";
	const s = sanitizeInline(Array.isArray(val) ? val.map(String).join(", ") : String(val));
	return s.length > 36 ? `${s.slice(0, 35)}…` : s;
}

export function renderApplyPresetConfirmBox(
	preset: ApplicablePreset,
	impact: PresetApplyImpact,
	width: number,
	height: number,
): string[] {
	const safeW = Math.floor(width);
	const safeH = Math.floor(height);
	if (safeW <= 0 || safeH <= 0) return [];
	const g = getGlyphs();
	const boxW = Math.max(4, safeW);
	const boxH = Math.max(2, safeH);
	const innerW = Math.max(0, boxW - 2);
	const [cacheColor, cacheLabel] =
		impact.cacheImpact === "bust"
			? [PALETTE.danger, "CACHE BUST"]
			: impact.cacheImpact === "partial"
				? [PALETTE.accent, "CACHE PARTIAL"]
				: [PALETTE.success, "CACHE SAFE"];

	const lines: string[] = [
		fitCell(
			`${paint(`${g.diamond} ${cacheLabel}`, cacheColor, PALETTE.bold)} ${paint(impact.hasChanges ? `${impact.changedFields.length} field(s) will change` : "No session fields will change", PALETTE.inkMuted)}`,
			innerW,
		),
		...impact.cacheReasons.map((r) => fitCell(paint(`  ${g.caretRight} ${sanitizeInline(r)}`, cacheColor), innerW)),
		...impact.warnings.map((w) => fitCell(paint(`  ! ${sanitizeInline(w)}`, PALETTE.accent), innerW)),
		fitCell(paint(g.dashRule.repeat(Math.min(innerW, 48)), PALETTE.dim), innerW),
	];

	const changed = ORDERED_FIELDS.filter((k) => impact.diffs[k].changed);
	if (changed.length === 0) {
		lines.push(fitCell(paint("All preset fields match the current session.", PALETTE.inkMuted), innerW));
	} else {
		for (const key of changed) {
			const diff = impact.diffs[key];
			const noteStr = diff.note ? paint(` (${sanitizeInline(diff.note)})`, PALETTE.accent) : "";
			lines.push(
				fitCell(
					`${paint(key, PALETTE.info, PALETTE.bold)}: ${paint(formatDiffValue(diff.from), PALETTE.inkMuted)} ${g.arrowRight} ${paint(formatDiffValue(diff.to), PALETTE.bold)}${noteStr}`,
					innerW,
				),
			);
		}
	}

	const bodyHeight = Math.max(0, boxH - 2);
	const contentLines: string[] = [];
	if (bodyHeight > 0) {
		const maxContent = Math.max(0, bodyHeight - 1);
		contentLines.push(...lines.slice(0, maxContent));
		while (contentLines.length < maxContent) contentLines.push(fitCell("", innerW));
		contentLines.push(fitCell(paint("[Enter] Apply · [r] Revert · [Esc] Cancel", PALETTE.inkMuted), innerW));
	}

	return renderBoxPane({
		title: `Apply Preset @${sanitizeInline(preset.name)}`,
		rightLabel: cacheLabel,
		width: boxW,
		height: boxH,
		focused: true,
		borderColor: impact.cacheImpact === "bust" ? PALETTE.danger : PALETTE.accent,
		lines: contentLines,
	})
		.slice(0, safeH)
		.map((line) => stripForcedBg(sanitizeTerminalLine(line)));
}
