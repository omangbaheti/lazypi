import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveAgentDir } from "./persistence.ts";
import { stripUtf8Bom } from "./terminal.ts";
import type {
	SkillConfigScope,
	SkillInvocationState,
	SkillStateSource,
} from "./types.ts";

const SCHEMA_VERSION = 2;
const SCHEMA_VERSION_KEY = "$schemaVersion";
const MODEL_INVOCATION_KEY = "modelInvocation";
const FULL_DISABLED_KEY = "disabled";

export interface SupiPathsOptions {
	cwd: string;
	homeDir?: string;
	agentDir?: string;
}

export function getSupiConfigPath(
	scope: SkillConfigScope,
	options: SupiPathsOptions,
): string {
	if (scope === "project") {
		return join(options.cwd, ".pi", "supi", "config.json");
	}
	const agentDir = options.agentDir ?? resolveAgentDir(options.homeDir);
	return join(agentDir, "supi", "config.json");
}

function readJsonObject(filePath: string): Record<string, unknown> {
	if (!existsSync(filePath)) return {};
	try {
		const raw = JSON.parse(stripUtf8Bom(readFileSync(filePath, "utf8")));
		if (raw && typeof raw === "object" && !Array.isArray(raw)) {
			return raw as Record<string, unknown>;
		}
	} catch {
		// ignore corrupt JSON
	}
	return {};
}

function parseSkillStateFromRecord(value: unknown): SkillInvocationState | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const rec = value as Record<string, unknown>;
	if (rec[FULL_DISABLED_KEY] === true) return "disabled";
	const inv = rec[MODEL_INVOCATION_KEY];
	if (inv === "enabled") return "enabled";
	if (inv === "disabled") return "model-disabled";
	return undefined;
}

/**
 * Reads the persisted SuPi v2 `skills` section for one scope (`global` or `project`).
 * Compatible with `@mrclrchtr/supi-skills` (`~/.pi/agent/supi/config.json` & `<cwd>/.pi/supi/config.json`).
 */
export function readSupiSkillStates(
	scope: SkillConfigScope,
	options: SupiPathsOptions,
): Map<string, SkillInvocationState> {
	const filePath = getSupiConfigPath(scope, options);
	const root = readJsonObject(filePath);
	const section = root.skills;
	const result = new Map<string, SkillInvocationState>();
	if (!section || typeof section !== "object" || Array.isArray(section)) {
		return result;
	}
	const rec = section as Record<string, unknown>;

	// Support legacy v1 boolean map (`skills.modelInvocation: { foo: true }`) gracefully
	const isV2 = rec[SCHEMA_VERSION_KEY] === SCHEMA_VERSION;
	if (
		!isV2 &&
		rec[MODEL_INVOCATION_KEY] &&
		typeof rec[MODEL_INVOCATION_KEY] === "object" &&
		!Array.isArray(rec[MODEL_INVOCATION_KEY])
	) {
		for (const [name, legacyDisabled] of Object.entries(
			rec[MODEL_INVOCATION_KEY] as Record<string, unknown>,
		)) {
			if (typeof legacyDisabled === "boolean") {
				result.set(name, legacyDisabled ? "model-disabled" : "enabled");
			}
		}
	}

	for (const [key, val] of Object.entries(rec)) {
		if (key.startsWith("$") || key === MODEL_INVOCATION_KEY) continue;
		const parsed = parseSkillStateFromRecord(val);
		if (parsed) result.set(key, parsed);
	}
	return result;
}

function applySkillStateToSection(
	section: Record<string, unknown>,
	name: string,
	state: SkillInvocationState | undefined,
): void {
	if (state === undefined) {
		delete section[name];
		return;
	}
	const prevRec =
		section[name] && typeof section[name] === "object" && !Array.isArray(section[name])
			? { ...(section[name] as Record<string, unknown>) }
			: {};

	if (state === "enabled") {
		prevRec[MODEL_INVOCATION_KEY] = "enabled";
		delete prevRec[FULL_DISABLED_KEY];
	} else if (state === "model-disabled") {
		prevRec[MODEL_INVOCATION_KEY] = "disabled";
		delete prevRec[FULL_DISABLED_KEY];
	} else {
		// Full disable: set modelInvocation="disabled" (valid for supi-skills!) + disabled=true
		prevRec[MODEL_INVOCATION_KEY] = "disabled";
		prevRec[FULL_DISABLED_KEY] = true;
	}
	section[name] = prevRec;
}

/**
 * Persists multiple skill state updates in a single atomic read-modify-write cycle
 * without clobbering any other sections or entries in `supi/config.json`.
 */
export function writeSupiSkillStatesBatch(
	updates: Iterable<readonly [string, SkillInvocationState | undefined]>,
	scope: SkillConfigScope,
	options: SupiPathsOptions,
): boolean {
	const filePath = getSupiConfigPath(scope, options);
	const root = readJsonObject(filePath);
	const existingSection =
		root.skills && typeof root.skills === "object" && !Array.isArray(root.skills)
			? { ...(root.skills as Record<string, unknown>) }
			: {};

	existingSection[SCHEMA_VERSION_KEY] = SCHEMA_VERSION;

	for (const [name, state] of updates) {
		applySkillStateToSection(existingSection, name, state);
	}

	const nextRoot = { ...root, skills: existingSection };
	try {
		mkdirSync(dirname(filePath), { recursive: true });
		writeFileSync(filePath, `${JSON.stringify(nextRoot, null, 2)}\n`, "utf8");
		return true;
	} catch {
		return false;
	}
}

/**
 * Persists (or unsets when `state === undefined`) a skill state in SuPi v2 format
 * without clobbering any other sections or entries in `supi/config.json`.
 */
export function writeSupiSkillState(
	name: string,
	state: SkillInvocationState | undefined,
	scope: SkillConfigScope,
	options: SupiPathsOptions,
): boolean {
	return writeSupiSkillStatesBatch([[name, state]], scope, options);
}

export function cycleSkillState(current: SkillInvocationState): SkillInvocationState {
	if (current === "enabled") return "model-disabled";
	if (current === "model-disabled") return "disabled";
	return "enabled";
}

export function formatSkillStateLabel(state: SkillInvocationState): string {
	if (state === "enabled") return "Visible";
	if (state === "model-disabled") return "Model-off";
	return "Disabled";
}

export function resolveEffectiveSkillState(params: {
	name: string;
	sourceDefaultDisabled: boolean;
	targetScope: SkillConfigScope;
	globalStates: ReadonlyMap<string, SkillInvocationState>;
	projectStates: ReadonlyMap<string, SkillInvocationState>;
	legacyDisabled?: ReadonlySet<string>;
}): {
	state: SkillInvocationState;
	stateSource: SkillStateSource;
	globalState?: SkillInvocationState;
	projectState?: SkillInvocationState;
} {
	const globalState =
		params.globalStates.get(params.name) ??
		(params.legacyDisabled?.has(params.name) ? "disabled" : undefined);
	const projectState = params.projectStates.get(params.name);

	if (params.targetScope === "project" && projectState !== undefined) {
		return { state: projectState, stateSource: "project", globalState, projectState };
	}
	if (globalState !== undefined) {
		return { state: globalState, stateSource: "global", globalState, projectState };
	}
	return {
		state: params.sourceDefaultDisabled ? "model-disabled" : "enabled",
		stateSource: "default",
		globalState,
		projectState,
	};
}
