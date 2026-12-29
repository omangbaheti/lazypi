import { PALETTE, padRight, paint, renderBoxPane, sanitizeTerminalLine, stripForcedBg } from "./ansi.ts";
import { PRESET_NAME_RE, clampThinkingLevel, normalizePresetSlug } from "./presets-store.ts";
import { getGlyphs } from "./terminal.ts";
import type { PresetModelOption, PresetThinkingLevel, SubagentPreset } from "./types.ts";

/**
 * Forward-compatible preset type supporting `visibleSkills` both in worktrees
 * branched from HEAD and when merged onto main.
 */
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
	const sortedA = [...a].sort();
	const sortedB = [...b].sort();
	for (let i = 0; i < sortedA.length; i++) {
		if (sortedA[i] !== sortedB[i]) return false;
	}
	return true;
}

function cloneState(state: PresetSessionState): PresetSessionState {
	return {
		model: state.model,
		thinking: state.thinking,
		systemPrompt: state.systemPrompt,
		skills: [...state.skills],
		visibleSkills: [...state.visibleSkills],
		tools: [...state.tools],
		mcpServers: [...state.mcpServers],
	};
}

function findModelOption(
	modelId: string,
	modelOptions?: readonly PresetModelOption[],
): PresetModelOption | undefined {
	if (!modelId || !modelOptions || modelOptions.length === 0) return undefined;
	const target = modelId.trim().toLowerCase();
	return (
		modelOptions.find((m) => m.fullId.toLowerCase() === target) ??
		modelOptions.find((m) => m.id.toLowerCase() === target)
	);
}

/**
 * Analyze per-field changes and prompt-cache impact of applying a preset in-place
 * to the current session state.
 */
export function analyzePresetApplyImpact(
	current: PresetSessionState,
	preset: ApplicablePreset,
	modelOptions?: readonly PresetModelOption[],
): PresetApplyImpact {
	const currentSkills = normalizeList(current.skills);
	const currentVisibleSkills = normalizeList(current.visibleSkills);
	const currentTools = normalizeList(current.tools);
	const currentMcp = normalizeList(current.mcpServers);

	// 1. Model (empty = inherit current; resolve canonical fullId when modelOptions provided)
	const warnings: string[] = [];
	const currentModelOption = findModelOption(current.model, modelOptions);
	const presetModel = (preset.model ?? "").trim();
	const modelInherited = presetModel.length === 0;
	const rawEffectiveModel = modelInherited ? current.model : presetModel;
	const modelOption = findModelOption(rawEffectiveModel, modelOptions);
	if (!modelInherited && modelOptions && modelOptions.length > 0 && !modelOption) {
		warnings.push(`Model "${presetModel}" was not found in available model options.`);
	}
	const canonicalCurrentModel = currentModelOption?.fullId ?? current.model;
	const effectiveModel = modelOption?.fullId ?? rawEffectiveModel;
	const modelChanged = effectiveModel !== canonicalCurrentModel;

	// 2. Thinking level (check target model capabilities if modelOptions provided)
	const supportedThinkingLevels =
		modelOption?.supportedThinkingLevels && modelOption.supportedThinkingLevels.length > 0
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
			thinkingClamped = {
				requested: preset.thinking,
				applied: clamped,
				model: effectiveModel,
			};
			warnings.push(
				`Model "${effectiveModel}" does not support thinking level "${preset.thinking}"; clamped to "${clamped}".`,
			);
		}
	}
	const thinkingChanged = effectiveThinking !== current.thinking;

	// 3. System prompt (undefined or empty = inherit current)
	const hasPresetPrompt =
		typeof preset.systemPrompt === "string" && preset.systemPrompt.trim().length > 0;
	const effectiveSystemPrompt = hasPresetPrompt ? preset.systemPrompt : current.systemPrompt;
	const systemPromptChanged = effectiveSystemPrompt !== current.systemPrompt;

	// 4. Skills (empty = inherit current)
	const presetSkills = normalizeList(preset.skills);
	const skillsInherited = presetSkills.length === 0;
	const effectiveSkills = skillsInherited ? currentSkills : presetSkills;
	const skillsChanged = !listsEqual(currentSkills, effectiveSkills);

	// 5. Visible skills (undefined or empty = inherit current; must be disjoint from injected skills)
	const presetVisibleSkills = normalizeList(preset.visibleSkills);
	const visibleSkillsInherited = presetVisibleSkills.length === 0;
	const injectedSkillsSet = new Set(effectiveSkills);
	const rawEffectiveVisibleSkills = visibleSkillsInherited ? currentVisibleSkills : presetVisibleSkills;
	const effectiveVisibleSkills = rawEffectiveVisibleSkills.filter((skill) => !injectedSkillsSet.has(skill));
	const visibleSkillsChanged = !listsEqual(currentVisibleSkills, effectiveVisibleSkills);

	// 6. Tools (empty = inherit current)
	const presetTools = normalizeList(preset.tools);
	const toolsInherited = presetTools.length === 0;
	const effectiveTools = toolsInherited ? currentTools : presetTools;
	const toolsChanged = !listsEqual(currentTools, effectiveTools);

	// 7. MCP servers (empty = inherit current)
	const presetMcp = normalizeList(preset.mcpServers);
	const mcpInherited = presetMcp.length === 0;
	const effectiveMcp = mcpInherited ? currentMcp : presetMcp;
	const mcpChanged = !listsEqual(currentMcp, effectiveMcp);

	const diffs: PresetApplyImpact["diffs"] = {
		model: {
			field: "model",
			changed: modelChanged,
			inherited: modelInherited,
			from: current.model,
			to: effectiveModel,
		},
		thinking: {
			field: "thinking",
			changed: thinkingChanged,
			inherited: false,
			from: current.thinking,
			to: effectiveThinking,
			note: thinkingClamped
				? `clamped from ${thinkingClamped.requested} to ${thinkingClamped.applied}`
				: undefined,
		},
		systemPrompt: {
			field: "systemPrompt",
			changed: systemPromptChanged,
			inherited: !hasPresetPrompt,
			from: current.systemPrompt,
			to: effectiveSystemPrompt,
		},
		skills: {
			field: "skills",
			changed: skillsChanged,
			inherited: skillsInherited,
			from: currentSkills,
			to: effectiveSkills,
		},
		visibleSkills: {
			field: "visibleSkills",
			changed: visibleSkillsChanged,
			inherited: visibleSkillsInherited,
			from: currentVisibleSkills,
			to: effectiveVisibleSkills,
		},
		tools: {
			field: "tools",
			changed: toolsChanged,
			inherited: toolsInherited,
			from: currentTools,
			to: effectiveTools,
		},
		mcpServers: {
			field: "mcpServers",
			changed: mcpChanged,
			inherited: mcpInherited,
			from: currentMcp,
			to: effectiveMcp,
		},
	};

	const changedFields: PresetFieldKey[] = [];
	for (const key of [
		"model",
		"thinking",
		"systemPrompt",
		"skills",
		"visibleSkills",
		"tools",
		"mcpServers",
	] as const) {
		if (diffs[key].changed) changedFields.push(key);
	}

	const cacheReasons: string[] = [];
	let cacheImpact: PresetCacheImpact = "none";

	if (modelChanged) {
		cacheReasons.push("Switching model invalidates the prompt prefix cache");
	}
	if (systemPromptChanged) {
		cacheReasons.push("Mutating system prompt invalidates the prompt prefix cache");
	}
	if (skillsChanged) {
		cacheReasons.push("Changing injected skills alters system context and busts the prompt cache");
	}
	if (visibleSkillsChanged) {
		cacheReasons.push("Changing visible skills alters the skill catalog and busts the prompt cache");
	}
	if (toolsChanged) {
		cacheReasons.push("Changing enabled tools alters tool definitions and busts the prompt cache");
	}
	if (mcpChanged) {
		cacheReasons.push("Changing MCP servers alters tool definitions and busts the prompt cache");
	}

	if (cacheReasons.length > 0) {
		cacheImpact = "bust";
	} else if (thinkingChanged) {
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

/**
 * Manages reversible in-place preset application for the current session.
 * Preserves the original baseline snapshot across multiple sequential preset applies.
 */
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
		if (!this.baseline) return null;
		return {
			capturedAt: this.baseline.capturedAt,
			state: cloneState(this.baseline.state),
		};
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

	async apply(
		preset: ApplicablePreset,
		adapter: PresetSessionAdapter,
		modelOptions?: readonly PresetModelOption[],
	): Promise<PresetApplyResult> {
		if (this.inFlight) {
			const emptyState: PresetSessionState = {
				model: "",
				thinking: preset.thinking,
				skills: [],
				visibleSkills: [],
				tools: [],
				mcpServers: [],
			};
			return {
				ok: false,
				presetName: preset.name,
				impact: analyzePresetApplyImpact(emptyState, preset, modelOptions),
				appliedFields: [],
				baselineCaptured: false,
				error: "Another preset apply or revert operation is already in progress.",
			};
		}

		this.inFlight = true;
		let capturedBaselineNow = false;
		const appliedFields: PresetFieldKey[] = [];
		const skippedFields: PresetFieldKey[] = [];
		const rollbacks: Array<() => Promise<void> | void> = [];
		let impact: PresetApplyImpact | undefined;

		try {
			const before = cloneState(await adapter.getCurrentState());
			impact = analyzePresetApplyImpact(before, preset, modelOptions);
			capturedBaselineNow = this.baseline === null;
			if (capturedBaselineNow) {
				this.baseline = {
					capturedAt: Date.now(),
					state: cloneState(before),
				};
			}

			if (impact.diffs.model.changed) {
				if (adapter.setModel) {
					await adapter.setModel(impact.effectiveState.model);
					appliedFields.push("model");
					rollbacks.push(() => adapter.setModel?.(before.model));
				} else {
					skippedFields.push("model");
				}
			}

			if (impact.diffs.thinking.changed) {
				if (adapter.setThinking) {
					await adapter.setThinking(impact.effectiveState.thinking);
					appliedFields.push("thinking");
					rollbacks.push(() => adapter.setThinking?.(before.thinking));
				} else {
					skippedFields.push("thinking");
				}
			}

			if (impact.diffs.systemPrompt.changed) {
				if (adapter.setSystemPromptOverride) {
					await adapter.setSystemPromptOverride(impact.effectiveState.systemPrompt);
					appliedFields.push("systemPrompt");
					rollbacks.push(() => adapter.setSystemPromptOverride?.(before.systemPrompt));
				} else {
					skippedFields.push("systemPrompt");
				}
			}

			if (impact.diffs.skills.changed || impact.diffs.visibleSkills.changed) {
				if (adapter.setSkillConfig) {
					await adapter.setSkillConfig({
						skills: [...impact.effectiveState.skills],
						visibleSkills: [...impact.effectiveState.visibleSkills],
					});
					if (impact.diffs.skills.changed) appliedFields.push("skills");
					if (impact.diffs.visibleSkills.changed) appliedFields.push("visibleSkills");
					rollbacks.push(() =>
						adapter.setSkillConfig?.({
							skills: [...before.skills],
							visibleSkills: [...before.visibleSkills],
						}),
					);
				} else {
					if (impact.diffs.skills.changed) skippedFields.push("skills");
					if (impact.diffs.visibleSkills.changed) skippedFields.push("visibleSkills");
				}
			}

			if (impact.diffs.tools.changed) {
				if (adapter.setTools) {
					await adapter.setTools([...impact.effectiveState.tools]);
					appliedFields.push("tools");
					rollbacks.push(() => adapter.setTools?.([...before.tools]));
				} else {
					skippedFields.push("tools");
				}
			}

			if (impact.diffs.mcpServers.changed) {
				if (adapter.setMcpServers) {
					await adapter.setMcpServers([...impact.effectiveState.mcpServers]);
					appliedFields.push("mcpServers");
					rollbacks.push(() => adapter.setMcpServers?.([...before.mcpServers]));
				} else {
					skippedFields.push("mcpServers");
				}
			}

			if (skippedFields.length > 0) {
				impact.warnings.push(
					`Skipped unsupported session setter(s): ${skippedFields.join(", ")}.`,
				);
			}

			this.appliedPresetName = preset.name;
			this.appliedAt = Date.now();
			this.lastImpact = impact;
			this.history.push(preset.name);

			return {
				ok: true,
				presetName: preset.name,
				impact,
				appliedFields,
				baselineCaptured: capturedBaselineNow,
			};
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
			if (capturedBaselineNow && rolledBack) {
				this.baseline = null;
			}
			const message = err instanceof Error ? err.message : String(err);
			const fallbackImpact =
				impact ??
				analyzePresetApplyImpact(
					{
						model: "",
						thinking: preset.thinking,
						skills: [],
						visibleSkills: [],
						tools: [],
						mcpServers: [],
					},
					preset,
					modelOptions,
				);
			return {
				ok: false,
				presetName: preset.name,
				impact: fallbackImpact,
				appliedFields: [],
				baselineCaptured: capturedBaselineNow && !rolledBack,
				rolledBack,
				rollbackErrors: rollbackErrors.length > 0 ? rollbackErrors : undefined,
				error: message,
			};
		} finally {
			this.inFlight = false;
		}
	}

	async revert(adapter: PresetSessionAdapter): Promise<PresetRevertResult> {
		if (this.inFlight) {
			return {
				ok: false,
				restoredFields: [],
				error: "Another preset apply or revert operation is already in progress.",
			};
		}
		if (!this.baseline) {
			return {
				ok: false,
				restoredFields: [],
				error: "No active preset override to revert.",
			};
		}

		this.inFlight = true;
		const target = cloneState(this.baseline.state);
		const restoredFields: PresetFieldKey[] = [];

		try {
			const current = cloneState(await adapter.getCurrentState());
			if (current.model !== target.model && adapter.setModel) {
				await adapter.setModel(target.model);
				restoredFields.push("model");
			}
			if (current.thinking !== target.thinking && adapter.setThinking) {
				await adapter.setThinking(target.thinking);
				restoredFields.push("thinking");
			}
			if (current.systemPrompt !== target.systemPrompt && adapter.setSystemPromptOverride) {
				await adapter.setSystemPromptOverride(target.systemPrompt);
				restoredFields.push("systemPrompt");
			}
			const skillsDiff = !listsEqual(current.skills, target.skills);
			const visibleDiff = !listsEqual(current.visibleSkills, target.visibleSkills);
			if ((skillsDiff || visibleDiff) && adapter.setSkillConfig) {
				await adapter.setSkillConfig({
					skills: [...target.skills],
					visibleSkills: [...target.visibleSkills],
				});
				if (skillsDiff) restoredFields.push("skills");
				if (visibleDiff) restoredFields.push("visibleSkills");
			}
			if (!listsEqual(current.tools, target.tools) && adapter.setTools) {
				await adapter.setTools([...target.tools]);
				restoredFields.push("tools");
			}
			if (!listsEqual(current.mcpServers, target.mcpServers) && adapter.setMcpServers) {
				await adapter.setMcpServers([...target.mcpServers]);
				restoredFields.push("mcpServers");
			}

			const revertedFromPreset = this.appliedPresetName ?? undefined;
			this.baseline = null;
			this.appliedPresetName = null;
			this.appliedAt = null;
			this.lastImpact = null;
			this.history = [];

			return {
				ok: true,
				revertedFromPreset,
				restoredState: target,
				restoredFields,
			};
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return {
				ok: false,
				revertedFromPreset: this.appliedPresetName ?? undefined,
				restoredFields,
				error: message,
			};
		} finally {
			this.inFlight = false;
		}
	}
}

/**
 * Parse `/apply-preset` and `/preset-apply` slash commands.
 */
export function parseApplyPresetCommand(input: string): ApplyPresetCommand | null {
	const trimmed = input.trim();
	const match = /^\/(?:apply-preset|preset-apply)(?:\s+(.*))?$/i.exec(trimmed);
	if (!match) return null;
	const rest = (match[1] ?? "").trim();
	if (!rest) {
		return { kind: "picker" };
	}
	const firstToken = rest.split(/\s+/)[0] ?? "";
	const lower = firstToken.toLowerCase();
	if (lower === "--revert" || lower === "revert") {
		return { kind: "revert" };
	}
	if (firstToken.startsWith("-")) {
		return null;
	}
	const cleaned = firstToken.startsWith("@") ? firstToken.slice(1) : firstToken;
	const slug = normalizePresetSlug(cleaned);
	if (!slug || !PRESET_NAME_RE.test(slug)) {
		return null;
	}
	return { kind: "apply", presetName: slug };
}

function isRevertResult(
	result: PresetApplyResult | PresetRevertResult,
): result is PresetRevertResult {
	return "restoredFields" in result;
}

/**
 * Format user-facing status/toast feedback for apply or revert results.
 */
export function formatApplyPresetFeedback(result: PresetApplyResult | PresetRevertResult): string {
	const g = getGlyphs();
	if (isRevertResult(result)) {
		if (!result.ok) {
			return `${g.cross} Preset revert failed: ${result.error ?? "unknown error"}`;
		}
		const fromLabel = result.revertedFromPreset ? `@${result.revertedFromPreset}` : "preset";
		const fieldsSummary =
			result.restoredFields.length > 0
				? ` (restored: ${result.restoredFields.join(", ")})`
				: " (already at baseline)";
		return `${g.check} Reverted ${fromLabel} to original session state${fieldsSummary}`;
	}

	if (!result.ok) {
		const rb =
			result.rolledBack === true
				? " (rolled back)"
				: result.rolledBack === false
					? " (rollback failed)"
					: "";
		return `${g.cross} Failed to apply @${result.presetName}${rb}: ${result.error ?? "unknown error"}`;
	}

	if (!result.impact.hasChanges) {
		return `${g.check} Preset @${result.presetName} active (no session changes needed)`;
	}

	const fields = result.appliedFields.length > 0 ? result.appliedFields.join(", ") : "none applied";
	const cacheTag =
		result.impact.cacheImpact === "bust"
			? " · cache: bust"
			: result.impact.cacheImpact === "partial"
				? " · cache: partial"
				: "";
	const warnTag =
		result.impact.warnings.length > 0 ? ` · ${result.impact.warnings[0]}` : "";
	return `${g.check} Applied @${result.presetName} (${fields})${cacheTag}${warnTag}`;
}

/**
 * Format a compact adaptive-ANSI status-bar badge for the currently active preset.
 * Returns an empty string when no preset override is active.
 */
export function formatActivePresetBadge(manager: InPlacePresetManager): string {
	const name = manager.getActivePresetName();
	if (!name) return "";
	const g = getGlyphs();
	return paint(`${g.diamond} preset:@${name}`, PALETTE.accent, PALETTE.bold);
}

function sanitizeInline(text: string): string {
	return stripForcedBg(sanitizeTerminalLine(text.replace(/[\r\n]+/g, " ")));
}

function formatDiffValue(val: unknown): string {
	if (val === undefined || val === "") return "(none)";
	if (Array.isArray(val)) {
		if (val.length === 0) return "(inherit)";
		const joined = sanitizeInline(val.map((item) => String(item)).join(", "));
		return joined.length > 36 ? `${joined.slice(0, 35)}…` : joined;
	}
	const s = sanitizeInline(String(val));
	return s.length > 36 ? `${s.slice(0, 35)}…` : s;
}

/**
 * Render an adaptive-ANSI confirmation box for applying a preset in-place.
 * Uses zero forced RGB backgrounds.
 */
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
	const lines: string[] = [];

	// Cache impact banner
	const cacheColor =
		impact.cacheImpact === "bust"
			? PALETTE.danger
			: impact.cacheImpact === "partial"
				? PALETTE.accent
				: PALETTE.success;
	const cacheLabel =
		impact.cacheImpact === "bust"
			? "CACHE BUST"
			: impact.cacheImpact === "partial"
				? "CACHE PARTIAL"
				: "CACHE SAFE";

	lines.push(
		padRight(
			`${paint(`${g.diamond} ${cacheLabel}`, cacheColor, PALETTE.bold)} ${paint(
				impact.hasChanges
					? `${impact.changedFields.length} field(s) will change`
					: "No session fields will change",
				PALETTE.inkMuted,
			)}`,
			innerW,
		),
	);

	for (const reason of impact.cacheReasons) {
		lines.push(padRight(paint(`  ${g.caretRight} ${sanitizeInline(reason)}`, cacheColor), innerW));
	}

	for (const warning of impact.warnings) {
		lines.push(padRight(paint(`  ! ${sanitizeInline(warning)}`, PALETTE.accent), innerW));
	}

	lines.push(padRight(paint(g.dashRule.repeat(Math.min(innerW, 48)), PALETTE.dim), innerW));

	// Field diffs
	const orderedKeys: PresetFieldKey[] = [
		"model",
		"thinking",
		"systemPrompt",
		"skills",
		"visibleSkills",
		"tools",
		"mcpServers",
	];
	let renderedDiffs = 0;
	for (const key of orderedKeys) {
		const diff = impact.diffs[key];
		if (!diff.changed) continue;
		renderedDiffs++;
		const fromStr = formatDiffValue(diff.from);
		const toStr = formatDiffValue(diff.to);
		const noteStr = diff.note ? paint(` (${sanitizeInline(diff.note)})`, PALETTE.accent) : "";
		lines.push(
			padRight(
				`${paint(key, PALETTE.info, PALETTE.bold)}: ${paint(fromStr, PALETTE.inkMuted)} ${g.arrowRight} ${paint(toStr, PALETTE.bold)}${noteStr}`,
				innerW,
			),
		);
	}
	if (renderedDiffs === 0) {
		lines.push(padRight(paint("All preset fields match the current session.", PALETTE.inkMuted), innerW));
	}

	// Reserve last line for keybinding footer when height allows
	const bodyHeight = Math.max(0, boxH - 2);
	const contentLines: string[] = [];
	if (bodyHeight > 0) {
		const footer = padRight(
			paint("[Enter] Apply · [r] Revert · [Esc] Cancel", PALETTE.inkMuted),
			innerW,
		);
		const maxContent = Math.max(0, bodyHeight - 1);
		contentLines.push(...lines.slice(0, maxContent));
		while (contentLines.length < maxContent) {
			contentLines.push(padRight("", innerW));
		}
		contentLines.push(footer);
	}

	const safePresetName = sanitizeInline(preset.name);
	const rendered = renderBoxPane({
		title: `Apply Preset @${safePresetName}`,
		rightLabel: cacheLabel,
		width: boxW,
		height: boxH,
		focused: true,
		borderColor: impact.cacheImpact === "bust" ? PALETTE.danger : PALETTE.accent,
		lines: contentLines,
	});

	return rendered
		.slice(0, safeH)
		.map((line) => stripForcedBg(sanitizeTerminalLine(line)));
}
