export type PaneId = "session" | "checkpoints" | "extensions" | "output";
export type InputFocus = PaneId | "prompt";
export type CheckpointFilter = "all" | "code" | "pinned" | "forks";
export type ThreadKind = "project" | "main" | "fork" | "subagent";
export type ThreadStatus = "working" | "blocked" | "idle" | "done" | "error" | "cancelled" | "parked";
export type ThreadFilter = "global" | "project" | "history";
export type ExtensionsTab = "skills" | "plugins" | "mcp";
export type McpExposureMode = "codemode" | "deferred" | "direct" | "hidden";
export type SkillInvocationState = "enabled" | "model-disabled" | "disabled";
export type SkillConfigScope = "project" | "global";
export type PresetConfigScope = "project" | "global";
export type PresetThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type SkillStateSource = "project" | "global" | "default";
export type SkillSortMode = "alpha" | "group";
export type OutputTab = "transcript" | "diff" | "tools" | "thinking" | "context" | "raw";
export type DiffFileStatus = "M" | "A" | "D" | "R" | "?";
export type DiffScope = "all" | "checkpoint";
export type CacheBreakReason = "ttl_expired" | "model_switch" | "thinking_switch" | "compaction" | "prefix_mutated" | "provider_eviction" | "cold_start";

export interface PromptCacheUsage {
	input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens?: number;
	cost?: {
		input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number;
	};
}

export interface PromptCacheBreakEvent {
	checkpointId?: string; turnIndex: number; timestamp: number; hitRate: number; prevHitRate?: number;
	cacheRead: number; cacheWrite: number; uncachedInput: number; reason: CacheBreakReason; detail: string;
}

export interface PromptCacheSummary {
	turnCount: number; totalInput: number; totalOutput: number; totalCacheRead: number; totalCacheWrite: number;
	hitRate: number; lastHitRate: number; lastCacheRead: number; lastCacheWrite: number; lastInput: number;
	lastTimestamp?: number; estimatedSavingsUsd: number; lastTurnMissed: boolean;
	lastBreak?: PromptCacheBreakEvent; breakCount: number; isWarm: boolean; pendingPrefixBustReason?: string;
}

export interface DiffHunkLine {
	kind: "ctx" | "add" | "del" | "hunk";
	lineNo?: number;
	text: string;
}

export interface FileDiffRecord {
	path: string; status?: DiffFileStatus; source?: "git" | "checkpoint"; checkpointId?: string;
	added: number; removed: number; lines: DiffHunkLine[];
}

export interface CodemodeChildCall {
	id?: string;
	name: string;
	target: string;
	status: "running" | "ok" | "error" | "cancelled";
	durationMs?: number;
	error?: string;
}

export interface ToolCallRecord {
	id: string; name: string; target: string; status: "running" | "ok" | "error" | "cancelled";
	summary: string; output: string; startedAt: number; durationMs?: number; expanded: boolean; args?: Record<string, unknown>;
	children?: CodemodeChildCall[];
	version?: number;
}

export type RawTimelineEntry =
	| { kind: "thinking"; text: string }
	| { kind: "tool"; toolId: string }
	| { kind: "assistant"; text: string }
	| { kind: "error"; text: string; aborted?: boolean };

export interface UserBashRecord {
	command: string; excludeFromContext: boolean; status: "running" | "ok" | "error" | "cancelled";
	output: string; exitCode?: number; cancelled?: boolean; truncated?: boolean;
	fullOutputPath?: string; fullOutputError?: string; durationMs?: number;
}

export interface AgentPingRecord {
	name: string; kind: "subagent" | "sibling"; status: "done" | "error" | "cancelled" | "ping";
	sessionPath?: string; worktreePath?: string; worktreeBranch?: string; customType?: string;
}

export interface Checkpoint {
	id: string; index: number; title: string; summary?: string; explicitTitle: boolean;
	firstEntryId?: string; tailEntryId?: string; pinned: boolean; streaming: boolean;
	livePhase?: "thinking" | "text" | "tool" | "waiting_user" | "bash"; createdAt: number;
	userPrompt: string; assistantText: string; thinkingText: string;
	tools: ToolCallRecord[]; diffs: FileDiffRecord[]; userBash?: UserBashRecord; agentPing?: AgentPingRecord; timeline?: RawTimelineEntry[];
	tokensUsed?: number; costUsd?: number; inputTokens?: number; outputTokens?: number;
	cacheReadTokens?: number; cacheWriteTokens?: number; cacheSavingsUsd?: number; cacheMiss?: boolean;
	cacheBreakReason?: CacheBreakReason; cacheBreakDetail?: string;
	version?: number;
}

export interface ManagedSkill {
	name: string; description: string; scope: "global" | "project" | "package" | "runtime";
	source: string; filePath: string; group: string; groupColor: string;
	state: SkillInvocationState; stateSource: SkillStateSource; sourceDefaultDisabled: boolean;
	globalState?: SkillInvocationState; projectState?: SkillInvocationState;
	enabled: boolean; canPersistToSettings: boolean;
}

export interface ManagedPlugin {
	id: string; name: string; type: "npm" | "git" | "local" | "builtin"; version: string;
	scope: "user" | "project" | "runtime"; description: string; tools: string[];
	estimatedTokens: number; enabled: boolean; isSelf: boolean; requiresReloadForUi: boolean;
}

export interface ManagedMcpTool {
	name: string; fullName: string; serverName: string; description: string; enabled: boolean;
	exposure: McpExposureMode; explicitExposure?: McpExposureMode; active: boolean;
	estimatedTokens: number; readOnly?: boolean; destructive?: boolean;
}

export interface ManagedMcpServer {
	name: string; transport: "stdio" | "http" | "runtime"; endpoint: string; description: string;
	scope: "global" | "project" | "extension" | "runtime"; sourcePath?: string; overridePath?: string;
	enabled: boolean; exposure: McpExposureMode; connected: boolean;
	tools: ManagedMcpTool[]; estimatedTokens: number;
}

export interface ForkTreeNode {
	path: string; id: string; name: string; explicitName?: string; parentSessionPath?: string;
	createdMs: number; modifiedMs: number; messageCount: number; firstMessage: string;
	depth: number; prefix: string; isCurrent: boolean; isSynthetic?: boolean;
}

export interface ThreadNode {
	id: string; sessionPath: string; parentSessionPath?: string; kind: ThreadKind; name: string;
	explicitName?: string; model?: string; status: ThreadStatus; resolved: boolean; resolvedAt?: number;
	cwd: string; projectRoot?: string; projectName?: string; worktreeBranch?: string; worktreePath?: string;
	paneId?: string; tabId?: string; workspaceId?: string; isCurrent: boolean; depth: number; prefix: string;
	hasChildren: boolean; childCount: number; messageCount: number; createdMs: number; modifiedMs: number;
	sourceCheckpointId?: string; summary?: string; isSynthetic?: boolean;
}

export interface GitSummary {
	branch: string;
	dirty: boolean;
	added: number;
	removed: number;
	modifiedFiles: number;
	diffs?: FileDiffRecord[];
}

export interface PersistedLazyPiConfig {
	version: 1; autoOpen: boolean; zenMode: boolean; extensionsCollapsed: boolean; extensionsTab: ExtensionsTab;
	skillScope?: SkillConfigScope; skillSort?: SkillSortMode; skillGroups?: Record<string, string>; collapsedSkillGroups?: string[];
	sidebarWidthRatio?: number; threadsWidthRatio?: number; diffFilesWidthRatio?: number;
	mcpScope?: SkillConfigScope; autoRecallThread?: boolean;
	disabledSkills: string[]; disabledPlugins: string[]; disabledMcpServers?: string[]; disabledMcpTools?: string[];
}

export interface SessionCheckpointEntry {
	id: string;
	title: string;
	summary?: string;
	pinned?: boolean;
	createdAt: number;
}

export interface SessionPinEntry { id: string; pinned: boolean; }

export interface SessionCheckpointDiffEntry {
	checkpointId: string;
	diffs: FileDiffRecord[];
	capturedAt: number;
}

export interface SessionUiStateEntry {
	zenMode?: boolean; extensionsCollapsed?: boolean; extensionsTab?: ExtensionsTab; selectedCheckpointId?: string;
	outputTab?: OutputTab; sidebarWidthRatio?: number; threadsWidthRatio?: number; diffFilesWidthRatio?: number;
}

export type PresetSkillState = "off" | "visible" | "on";

export interface SubagentPreset {
	name: string; model: string; thinking: PresetThinkingLevel; skills: string[]; visibleSkills?: string[];
	tools: string[]; mcpServers: string[]; systemPrompt?: string; scope?: PresetConfigScope; updatedAt?: number;
}

export interface PresetModelOption {
	provider: string; id: string; fullId: string;
	name?: string; reasoning?: boolean; supportedThinkingLevels?: PresetThinkingLevel[];
}

export interface FuzzyCommandSuggestion {
	value: string; label: string; description: string;
	kind: "command" | "model" | "thinking" | "skill" | "prompt" | "checkpoint" | "preset" | "thread" | "recall" | "file" | "dir";
	score: number;
	trailingSpace?: boolean;
}

export interface HitRegion {
	x: number; y: number; width: number; height: number;
	action:
		| { type: "focus_pane"; pane: PaneId } | { type: "focus_prompt" } | { type: "toggle_zen" } | { type: "disable_lazypi" }
		| { type: "toggle_ext_collapse" } | { type: "select_ckpt_filter"; filter: CheckpointFilter } | { type: "select_ckpt"; id: string }
		| { type: "select_fork"; index: number; activate: boolean } | { type: "select_thread_filter"; filter: ThreadFilter }
		| { type: "select_thread"; sessionPath: string; activate: boolean } | { type: "toggle_thread_collapse"; sessionPath: string }
		| { type: "accept_thread_picker"; sessionPath: string } | { type: "jump_attention_thread" }
		| { type: "select_ext_tab"; tab: ExtensionsTab } | { type: "select_ext_row"; index: number; toggle: boolean }
		| { type: "toggle_skill_scope" } | { type: "toggle_skill_sort" } | { type: "toggle_skill_group"; group: string }
		| { type: "toggle_all_skills" } | { type: "open_skills_modal" } | { type: "toggle_mcp_scope" }
		| { type: "select_mcp_tool"; serverName: string; toolIndex: number; toggle: boolean } | { type: "focus_ext_inspector" }
		| { type: "select_output_tab"; tab: OutputTab } | { type: "select_context_tile"; index: number; zoom: boolean }
		| { type: "toggle_context_window_mode" } | { type: "context_zoom_out" } | { type: "select_transcript_line"; lineIndex: number }
		| { type: "select_diff_scope"; scope: DiffScope } | { type: "select_diff_file"; index: number }
		| { type: "focus_diff_subpane"; subpane: "files" | "diff" } | { type: "toggle_tool"; checkpointId: string; toolIndex: number; lineIndex?: number }
		| { type: "jump_delta"; delta: -1 | 1 } | { type: "snap_live" } | { type: "accept_autocomplete"; index: number }
		| { type: "toggle_autocomplete_recall" } | { type: "accept_quickjump"; id: string }
		| { type: "focus_fork_field"; field: "name" | "dir" | "mode" } | { type: "set_fork_worktree"; worktree: boolean }
		| { type: "select_fork_dir"; index: number } | { type: "noop" } | { type: "close_modal" } | { type: "open_help" }
		| { type: "open_quickjump" } | { type: "open_quota" } | { type: "open_btw" };
}
