import {
	compositeTuiLine,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	PALETTE,
	fillRow,
	padRight,
	paint,
	paintSelectedRow,
	renderBoxPane,
	renderInputText,
} from "./ansi.ts";
import { extractPrintableInput, isKittyKeyRelease } from "./prompt-input.ts";
import {
	classifySkillInput,
	createSkillsCliClient,
	type RepoSkillInfo,
	type SkillCheckEntry,
	type SkillLockfileSnapshot,
	type SkillManageScope,
	type SkillSearchResult,
	type SkillsCliClient,
} from "./skills-cli.ts";
import {
	HitRegistry,
	clampIndex,
	createTextFieldState,
	ensureScrollVisible,
	handleTextFieldKey,
	type TextFieldState,
} from "./ui-kit.ts";

export type SkillsModalTab = "add" | "lockfile";
export type SkillsModalViewMode = "lockfile" | "search" | "repo";

export interface SkillsModalOpenOptions {
	tab?: SkillsModalTab;
	scope?: SkillManageScope;
	initialQuery?: string;
	autoCheck?: boolean;
	confirmRemoveSkill?: string;
	autoUpdateSkill?: string;
}

export interface SkillsModalDeps {
	client?: SkillsCliClient;
	getProjectCwd(): string;
	getInstalledSkillNames(): ReadonlySet<string>;
	onRequestRender(): void;
	onSkillsChanged?(summary: string): Promise<void> | void;
	onReloadSession?(): void;
	showToast?(message: string): void;
}

interface LockRow {
	name: string;
	source: string;
	commit?: string;
	locked: boolean;
	installed: boolean;
	checkStatus?: string;
}

type AddTreeRow =
	| {
			kind: "repo";
			source: string;
			skillCount: number;
			installedCount: number;
			collapsed: boolean;
			loadedFullRepo: boolean;
			topInstalls?: string;
	  }
	| {
			kind: "skill";
			source: string;
			spec: string;
			name: string;
			description?: string;
			installs?: string;
			url?: string;
			isLastInRepo: boolean;
	  };

type LockTreeRow =
	| {
			kind: "repo";
			source: string;
			locked: boolean;
			skillCount: number;
			installedCount: number;
			updateCount: number;
			missingCount: number;
			collapsed: boolean;
			skills: LockRow[];
	  }
	| {
			kind: "skill";
			source: string;
			row: LockRow;
			isLastInRepo: boolean;
	  };

type SkillsModalHitAction =
	| { type: "toggle_scope" }
	| { type: "focus_input" }
	| { type: "clear_search" }
	| { type: "select_add_row"; index: number }
	| { type: "install_repo_btn"; source: string }
	| { type: "select_lock_row"; index: number }
	| { type: "action"; action: "check" | "update_all" | "restore" | "reload" | "confirm_yes" | "confirm_no" };

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function normalizeRepoSource(raw: string): string {
	return raw
		.trim()
		.replace(/^https?:\/\/(?:www\.)?github\.com\//i, "")
		.replace(/^ssh:\/\/git@github\.com\//i, "")
		.replace(/^git@github\.com:/i, "")
		.replace(/\.git$/i, "")
		.replace(/\/+$/, "")
		.toLowerCase();
}

export class SkillsModalController {
	private readonly deps: SkillsModalDeps;
	private readonly client: SkillsCliClient;
	private readonly hits = new HitRegistry<SkillsModalHitAction>();
	private openState = false;
	private scope: SkillManageScope = "user";
	private focusArea: "input" | "tree" = "input";
	private input: TextFieldState = createTextFieldState("");

	private addMode: "idle" | "search" | "repo" = "idle";
	private activeRepoSource = "";
	private searchResults: SkillSearchResult[] = [];
	private repoSkills: RepoSkillInfo[] = [];
	private collapsedAddRepos = new Set<string>();
	private addCursor = 0;
	private addScroll = 0;

	private lockSnapshot: SkillLockfileSnapshot | null = null;
	private checkStatuses = new Map<string, SkillCheckEntry>();
	private collapsedLockRepos = new Set<string>();
	private lockCursor = 0;
	private lockScroll = 0;
	private confirmRemove?: { label: string; names: string[] };

	private busyLabel?: string;
	private activeAbort?: AbortController;
	private spinnerFrame = 0;
	private spinnerTimer?: ReturnType<typeof setInterval>;

	private banner?: { kind: "info" | "success" | "error"; text: string };
	private needsReloadHint = false;
	private lastBounds = { x: 0, y: 0, w: 0, h: 0 };

	constructor(deps: SkillsModalDeps) {
		this.deps = deps;
		this.client = deps.client ?? createSkillsCliClient();
	}

	isOpen(): boolean {
		return this.openState;
	}

	isTextInputFocused(): boolean {
		return this.openState && this.focusArea === "input" && !this.busyLabel;
	}

	getViewMode(): SkillsModalViewMode {
		return this.addMode === "idle" ? "lockfile" : this.addMode;
	}

	getTab(): SkillsModalTab {
		return this.addMode === "idle" && this.focusArea === "tree" ? "lockfile" : "add";
	}

	getScope(): SkillManageScope {
		return this.scope;
	}

	open(options?: SkillsModalOpenOptions): void {
		this.openState = true;
		if (options?.scope) this.scope = options.scope;
		this.confirmRemove = undefined;
		this.banner = undefined;
		this.refreshLockfile();

		if (options?.confirmRemoveSkill) {
			this.clearSearchState();
			this.focusArea = "tree";
			const rows = this.buildLockTreeRows();
			const idx = rows.findIndex((r) => r.kind === "skill" && r.row.name === options.confirmRemoveSkill);
			if (idx >= 0) this.lockCursor = idx;
			this.confirmRemove = { label: `"${options.confirmRemoveSkill}"`, names: [options.confirmRemoveSkill] };
		} else if (options?.autoUpdateSkill) {
			this.clearSearchState();
			this.focusArea = "tree";
			const rows = this.buildLockTreeRows();
			const idx = rows.findIndex((r) => r.kind === "skill" && r.row.name === options.autoUpdateSkill);
			if (idx >= 0) this.lockCursor = idx;
			void this.runUpdate([options.autoUpdateSkill]);
		} else if (options?.autoCheck) {
			this.clearSearchState();
			this.focusArea = "tree";
			void this.runCheck();
		} else if (options?.initialQuery && options.initialQuery.trim()) {
			const q = options.initialQuery.trim();
			this.input = createTextFieldState(q);
			this.focusArea = "input";
			void this.submitAddInput();
		} else if (options?.tab === "lockfile") {
			this.clearSearchState();
			this.focusArea = "tree";
		} else {
			this.focusArea = "input";
		}

		this.deps.onRequestRender();
	}

	close(): void {
		this.cancelBusy();
		this.openState = false;
		this.confirmRemove = undefined;
		this.hits.clear();
	}

	private clearSearchState(): void {
		this.input = createTextFieldState("");
		this.addMode = "idle";
		this.activeRepoSource = "";
		this.searchResults = [];
		this.repoSkills = [];
		this.collapsedAddRepos.clear();
		this.addCursor = 0;
		this.addScroll = 0;
	}

	private cancelBusy(): void {
		if (this.activeAbort) {
			this.activeAbort.abort();
			this.activeAbort = undefined;
		}
		this.busyLabel = undefined;
		if (this.spinnerTimer) {
			clearInterval(this.spinnerTimer);
			this.spinnerTimer = undefined;
		}
	}

	private beginBusy(label: string): AbortController {
		this.cancelBusy();
		const ctrl = new AbortController();
		this.activeAbort = ctrl;
		this.busyLabel = label;
		this.spinnerFrame = 0;
		this.spinnerTimer = setInterval(() => {
			if (!this.busyLabel || !this.openState) {
				if (this.spinnerTimer) {
					clearInterval(this.spinnerTimer);
					this.spinnerTimer = undefined;
				}
				return;
			}
			this.spinnerFrame = (this.spinnerFrame + 1) % SPINNER_FRAMES.length;
			this.deps.onRequestRender();
		}, 120);
		this.spinnerTimer.unref?.();
		this.deps.onRequestRender();
		return ctrl;
	}

	private endBusy(ctrl: AbortController): boolean {
		if (this.activeAbort !== ctrl) return false;
		this.activeAbort = undefined;
		this.busyLabel = undefined;
		if (this.spinnerTimer) {
			clearInterval(this.spinnerTimer);
			this.spinnerTimer = undefined;
		}
		this.deps.onRequestRender();
		return true;
	}

	private refreshLockfile(): void {
		this.lockSnapshot = this.client.readLockfile(this.scope, this.deps.getProjectCwd());
		const rows = this.buildLockTreeRows();
		this.lockCursor = clampIndex(this.lockCursor, rows.length);
	}

	private toggleScope(): void {
		if (this.busyLabel) return;
		this.scope = this.scope === "user" ? "project" : "user";
		this.checkStatuses.clear();
		this.confirmRemove = undefined;
		this.lockCursor = 0;
		this.lockScroll = 0;
		this.refreshLockfile();
		this.banner = undefined;
		this.deps.onRequestRender();
	}

	private getInstalledBySourceForScope(): ReadonlyMap<string, ReadonlySet<string>> {
		const bySource = new Map<string, Set<string>>();
		if (this.lockSnapshot) {
			for (const entry of this.lockSnapshot.entries) {
				if (!entry.installed) continue;
				const key = normalizeRepoSource(entry.source);
				let names = bySource.get(key);
				if (!names) {
					names = new Set<string>();
					bySource.set(key, names);
				}
				names.add(entry.name);
			}
		}
		return bySource;
	}

	private isInstalledFromSource(bySource: ReadonlyMap<string, ReadonlySet<string>>, source: string, name: string): boolean {
		return bySource.get(normalizeRepoSource(source))?.has(name) ?? false;
	}

	private buildAddTreeRows(): AddTreeRow[] {
		const installedBySource = this.getInstalledBySourceForScope();
		const rows: AddTreeRow[] = [];

		if (this.addMode === "repo" && this.activeRepoSource && this.repoSkills.length > 0) {
			const collapsed = this.collapsedAddRepos.has(this.activeRepoSource);
			const installedCount = this.repoSkills.filter((s) => this.isInstalledFromSource(installedBySource, this.activeRepoSource, s.name)).length;
			rows.push({
				kind: "repo",
				source: this.activeRepoSource,
				skillCount: this.repoSkills.length,
				installedCount,
				collapsed,
				loadedFullRepo: true,
			});
			if (!collapsed) {
				for (let i = 0; i < this.repoSkills.length; i++) {
					const s = this.repoSkills[i]!;
					rows.push({
						kind: "skill",
						source: this.activeRepoSource,
						spec: `${this.activeRepoSource}@${s.name}`,
						name: s.name,
						description: s.description,
						isLastInRepo: i === this.repoSkills.length - 1,
					});
				}
			}
			return rows;
		}

		if (this.addMode === "search" && this.searchResults.length > 0) {
			const repoOrder: string[] = [];
			const byRepo = new Map<string, SkillSearchResult[]>();
			for (const item of this.searchResults) {
				let list = byRepo.get(item.source);
				if (!list) {
					list = [];
					byRepo.set(item.source, list);
					repoOrder.push(item.source);
				}
				list.push(item);
			}

			for (const source of repoOrder) {
				const searchItems = byRepo.get(source)!;
				const children: Array<{ spec: string; name: string; description?: string; installs?: string; url?: string }> = searchItems.map((hit) => ({
					spec: hit.spec,
					name: hit.skillName,
					installs: hit.installs,
					url: hit.url,
				}));

				const collapsed = this.collapsedAddRepos.has(source);
				const installedCount = children.filter((c) => this.isInstalledFromSource(installedBySource, source, c.name)).length;
				rows.push({
					kind: "repo",
					source,
					skillCount: children.length,
					installedCount,
					collapsed,
					loadedFullRepo: false,
					topInstalls: searchItems[0]?.installs,
				});
				if (!collapsed) {
					for (let i = 0; i < children.length; i++) {
						const c = children[i]!;
						rows.push({
							kind: "skill",
							source,
							spec: c.spec,
							name: c.name,
							description: c.description,
							installs: c.installs,
							url: c.url,
							isLastInRepo: i === children.length - 1,
						});
					}
				}
			}
		}

		return rows;
	}

	private getLockRowsFlat(): LockRow[] {
		const snap = this.lockSnapshot;
		if (!snap) return [];
		const rows: LockRow[] = snap.entries.map((e) => ({
			name: e.name,
			source: e.source,
			commit: e.commit,
			locked: true,
			installed: e.installed,
			checkStatus: this.checkStatuses.get(e.name)?.status,
		}));
		for (const name of snap.unlockedLocal) {
			rows.push({
				name,
				source: "local (unlocked)",
				locked: false,
				installed: true,
			});
		}
		return rows;
	}

	private buildLockTreeRows(): LockTreeRow[] {
		const flat = this.getLockRowsFlat();
		if (flat.length === 0) return [];

		const bySource = new Map<string, LockRow[]>();
		for (const row of flat) {
			const list = bySource.get(row.source) ?? [];
			list.push(row);
			bySource.set(row.source, list);
		}

		const sources = Array.from(bySource.keys()).sort((a, b) => {
			if (a === "local (unlocked)") return 1;
			if (b === "local (unlocked)") return -1;
			return a.localeCompare(b);
		});

		const tree: LockTreeRow[] = [];
		for (const source of sources) {
			const skills = bySource.get(source)!;
			skills.sort((a, b) => a.name.localeCompare(b.name));
			const collapsed = this.collapsedLockRepos.has(source);
			const locked = skills.some((s) => s.locked);
			const installedCount = skills.filter((s) => s.installed).length;
			const updateCount = skills.filter((s) => s.checkStatus === "update_available").length;
			const missingCount = skills.filter((s) => !s.installed).length;
			tree.push({
				kind: "repo",
				source,
				locked,
				skillCount: skills.length,
				installedCount,
				updateCount,
				missingCount,
				collapsed,
				skills,
			});
			if (!collapsed) {
				for (let i = 0; i < skills.length; i++) {
					tree.push({
						kind: "skill",
						source,
						row: skills[i]!,
						isLastInRepo: i === skills.length - 1,
					});
				}
			}
		}
		return tree;
	}

	async submitAddInput(): Promise<void> {
		if (this.busyLabel) return;
		const classified = classifySkillInput(this.input.value);
		if (classified.kind === "empty") {
			this.clearSearchState();
			this.focusArea = "tree";
			this.refreshLockfile();
			this.banner = undefined;
			this.deps.onRequestRender();
			return;
		}
		if (classified.kind === "repo") {
			await this.runInspectRepo(classified.source, classified.explicitSkill);
			return;
		}
		await this.runSearch(classified.query);
	}

	private async runSearch(query: string): Promise<void> {
		const ctrl = this.beginBusy(`Searching skills.sh for "${query}"…`);
		this.banner = undefined;
		try {
			const results = await this.client.findSkills(query, ctrl.signal);
			if (!this.endBusy(ctrl)) return;
			this.addMode = "search";
			this.activeRepoSource = "";
			this.searchResults = results;
			this.repoSkills = [];
			this.collapsedAddRepos.clear();
			this.addCursor = 0;
			this.addScroll = 0;
			if (results.length > 0) {
				this.focusArea = "tree";
				this.banner = undefined;
			} else {
				this.focusArea = "input";
				this.banner = { kind: "info", text: `No skills found for "${query}"` };
			}
			this.deps.onRequestRender();
		} catch (err) {
			if (!this.endBusy(ctrl)) return;
			const msg = err instanceof Error ? err.message : String(err);
			if (msg !== "Cancelled") this.banner = { kind: "error", text: msg };
			this.deps.onRequestRender();
		}
	}

	private async runInspectRepo(source: string, explicitSkill?: string): Promise<void> {
		const ctrl = this.beginBusy(`Fetching skills from ${source}…`);
		this.banner = undefined;
		try {
			const skills = await this.client.listRepoSkills(source, ctrl.signal);
			if (!this.endBusy(ctrl)) return;
			this.addMode = "repo";
			this.activeRepoSource = source;
			this.repoSkills = skills;
			this.searchResults = [];
			this.collapsedAddRepos.clear();
			this.addCursor = 0;
			this.addScroll = 0;
			if (skills.length > 0) {
				if (explicitSkill) {
					const idx = skills.findIndex((s) => s.name.toLowerCase() === explicitSkill.toLowerCase());
					if (idx >= 0) this.addCursor = idx + 1;
				}
				this.focusArea = "tree";
				this.banner = undefined;
			} else {
				this.focusArea = "input";
				this.banner = { kind: "error", text: `No skills discovered in ${source}` };
			}
			this.deps.onRequestRender();
		} catch (err) {
			if (!this.endBusy(ctrl)) return;
			const msg = err instanceof Error ? err.message : String(err);
			if (msg !== "Cancelled") this.banner = { kind: "error", text: msg };
			this.deps.onRequestRender();
		}
	}

	private async runInstallFromAdd(): Promise<void> {
		if (this.busyLabel) return;
		const rows = this.buildAddTreeRows();
		if (rows.length === 0) return;
		const cur = rows[clampIndex(this.addCursor, rows.length)]!;
		if (cur.kind === "repo") {
			await this.executeAdd(cur.source);
			return;
		}
		await this.executeAdd(cur.source, [cur.name]);
	}

	private async executeAdd(source: string, skills?: string[]): Promise<void> {
		const countLabel = skills && skills.length > 0 ? `${skills.length} skill${skills.length === 1 ? "" : "s"}` : "all skills";
		const ctrl = this.beginBusy(`Installing ${countLabel} from ${source}…`);
		this.banner = undefined;
		try {
			const res = await this.client.addSkills({
				source,
				skills: skills && skills.length > 0 ? skills : undefined,
				scope: this.scope,
				projectCwd: this.deps.getProjectCwd(),
				signal: ctrl.signal,
			});
			if (!this.endBusy(ctrl)) return;
			this.refreshLockfile();
			if (res.ok) {
				this.needsReloadHint = true;
				this.banner = { kind: "success", text: res.summary };
				this.deps.showToast?.(res.summary);
				await this.deps.onSkillsChanged?.(res.summary);
			} else {
				this.banner = { kind: "error", text: res.error ?? res.summary };
			}
			this.deps.onRequestRender();
		} catch (err) {
			if (!this.endBusy(ctrl)) return;
			const msg = err instanceof Error ? err.message : String(err);
			if (msg !== "Cancelled") this.banner = { kind: "error", text: msg };
			this.deps.onRequestRender();
		}
	}

	private async runCheck(): Promise<void> {
		if (this.busyLabel) return;
		const ctrl = this.beginBusy(`Checking ${this.scope === "user" ? "User (~)" : "Project"} skills for updates…`);
		this.banner = undefined;
		try {
			const entries = await this.client.checkSkills(this.scope, this.deps.getProjectCwd(), ctrl.signal);
			if (!this.endBusy(ctrl)) return;
			this.checkStatuses.clear();
			let updates = 0;
			for (const entry of entries) {
				this.checkStatuses.set(entry.name, entry);
				if (entry.status === "update_available") updates++;
			}
			this.refreshLockfile();
			this.banner = {
				kind: updates > 0 ? "info" : "success",
				text:
					entries.length === 0
						? "No locked skills to check"
						: updates > 0
							? `${updates} update${updates === 1 ? "" : "s"} available · press U to update all`
							: `All ${entries.length} locked skill${entries.length === 1 ? "" : "s"} up to date`,
			};
			this.deps.onRequestRender();
		} catch (err) {
			if (!this.endBusy(ctrl)) return;
			const msg = err instanceof Error ? err.message : String(err);
			if (msg !== "Cancelled") this.banner = { kind: "error", text: msg };
			this.deps.onRequestRender();
		}
	}

	private async runUpdate(names?: string[]): Promise<void> {
		if (this.busyLabel) return;
		const label =
			names && names.length > 0
				? names.length === 1
					? `Updating ${names[0]}…`
					: `Updating ${names.length} skills…`
				: `Updating all ${this.scope === "user" ? "User (~)" : "Project"} skills…`;
		const ctrl = this.beginBusy(label);
		this.banner = undefined;
		try {
			const res = await this.client.updateSkills({
				names,
				scope: this.scope,
				projectCwd: this.deps.getProjectCwd(),
				signal: ctrl.signal,
			});
			if (!this.endBusy(ctrl)) return;
			for (const n of res.skills) this.checkStatuses.set(n, { name: n, status: "up_to_date" });
			this.refreshLockfile();
			if (res.ok) {
				if (res.skills.length > 0) this.needsReloadHint = true;
				this.banner = { kind: "success", text: res.summary };
				this.deps.showToast?.(res.summary);
				if (res.skills.length > 0) await this.deps.onSkillsChanged?.(res.summary);
			} else {
				this.banner = { kind: "error", text: res.error ?? res.summary };
			}
			this.deps.onRequestRender();
		} catch (err) {
			if (!this.endBusy(ctrl)) return;
			const msg = err instanceof Error ? err.message : String(err);
			if (msg !== "Cancelled") this.banner = { kind: "error", text: msg };
			this.deps.onRequestRender();
		}
	}

	private async runRestore(): Promise<void> {
		if (this.busyLabel) return;
		const ctrl = this.beginBusy(`Restoring skills from ${this.scope === "user" ? "~/skills-lock.json" : "skills-lock.json"}…`);
		this.banner = undefined;
		try {
			const res = await this.client.restoreLockedSkills(this.scope, this.deps.getProjectCwd(), ctrl.signal);
			if (!this.endBusy(ctrl)) return;
			this.refreshLockfile();
			if (res.ok) {
				this.needsReloadHint = true;
				this.banner = { kind: "success", text: res.summary };
				this.deps.showToast?.(res.summary);
				await this.deps.onSkillsChanged?.(res.summary);
			} else {
				this.banner = { kind: "error", text: res.error ?? res.summary };
			}
			this.deps.onRequestRender();
		} catch (err) {
			if (!this.endBusy(ctrl)) return;
			const msg = err instanceof Error ? err.message : String(err);
			if (msg !== "Cancelled") this.banner = { kind: "error", text: msg };
			this.deps.onRequestRender();
		}
	}

	private async runRemove(names: string[]): Promise<void> {
		if (this.busyLabel || names.length === 0) return;
		this.confirmRemove = undefined;
		const label = names.length === 1 ? `Removing ${names[0]}…` : `Removing ${names.length} skills…`;
		const ctrl = this.beginBusy(label);
		this.banner = undefined;
		try {
			const res = await this.client.removeSkills({
				names,
				scope: this.scope,
				projectCwd: this.deps.getProjectCwd(),
				signal: ctrl.signal,
			});
			if (!this.endBusy(ctrl)) return;
			for (const name of names) this.checkStatuses.delete(name);
			this.refreshLockfile();
			if (res.ok) {
				this.needsReloadHint = true;
				this.banner = { kind: "success", text: res.summary };
				this.deps.showToast?.(res.summary);
				await this.deps.onSkillsChanged?.(res.summary);
			} else {
				this.banner = { kind: "error", text: res.error ?? res.summary };
			}
			this.deps.onRequestRender();
		} catch (err) {
			if (!this.endBusy(ctrl)) return;
			const msg = err instanceof Error ? err.message : String(err);
			if (msg !== "Cancelled") this.banner = { kind: "error", text: msg };
			this.deps.onRequestRender();
		}
	}

	handleInput(data: string): void {
		if (!this.openState || isKittyKeyRelease(data)) return;

		if (this.busyLabel) {
			if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
				this.cancelBusy();
				this.banner = { kind: "info", text: "Cancelled" };
				this.deps.onRequestRender();
			}
			return;
		}

		if (this.confirmRemove) {
			const ch = extractPrintableInput(data);
			if (ch === "y" || ch === "Y" || matchesKey(data, "enter")) {
				void this.runRemove(this.confirmRemove.names);
				return;
			}
			if (ch === "n" || ch === "N" || matchesKey(data, "escape")) {
				this.confirmRemove = undefined;
				this.deps.onRequestRender();
				return;
			}
			return;
		}

		if (matchesKey(data, "ctrl+t")) {
			this.toggleScope();
			return;
		}

		if (this.focusArea === "input") {
			this.handleInputBarKey(data);
		} else if (this.addMode === "idle") {
			this.handleLockfileTreeKey(data);
		} else {
			this.handleSearchTreeKey(data);
		}
	}

	private handleInputBarKey(data: string): void {
		if (matchesKey(data, "escape")) {
			if (this.input.value.trim() || this.addMode !== "idle") {
				this.clearSearchState();
				this.focusArea = "tree";
				this.refreshLockfile();
				this.banner = undefined;
				this.deps.onRequestRender();
			} else {
				this.close();
			}
			return;
		}
		if (matchesKey(data, "enter")) {
			void this.submitAddInput();
			return;
		}
		if (matchesKey(data, "down") || matchesKey(data, "tab")) {
			this.focusArea = "tree";
			if (this.addMode === "idle") this.refreshLockfile();
			this.deps.onRequestRender();
			return;
		}
		if (handleTextFieldKey(this.input, data)) {
			if (!this.input.value.trim() && this.addMode !== "idle") {
				this.addMode = "idle";
				this.activeRepoSource = "";
				this.searchResults = [];
				this.repoSkills = [];
				this.refreshLockfile();
			}
			this.deps.onRequestRender();
		}
	}

	private handleSearchTreeKey(data: string): void {
		const ch = extractPrintableInput(data);
		const rows = this.buildAddTreeRows();
		const count = rows.length;

		if (matchesKey(data, "escape")) {
			this.clearSearchState();
			this.focusArea = "tree";
			this.refreshLockfile();
			this.banner = undefined;
			this.deps.onRequestRender();
			return;
		}
		if (ch === "/") {
			this.focusArea = "input";
			this.deps.onRequestRender();
			return;
		}
		if (ch === "q") {
			this.close();
			return;
		}
		if (ch === "t") {
			this.toggleScope();
			return;
		}
		if (ch === "R" && this.deps.onReloadSession) {
			this.close();
			this.deps.onReloadSession();
			return;
		}
		if (ch === "j" || matchesKey(data, "down")) {
			if (count > 0) this.addCursor = clampIndex(this.addCursor + 1, count);
			this.deps.onRequestRender();
			return;
		}
		if (ch === "k" || matchesKey(data, "up")) {
			if (this.addCursor === 0) this.focusArea = "input";
			else if (count > 0) this.addCursor = clampIndex(this.addCursor - 1, count);
			this.deps.onRequestRender();
			return;
		}
		if (ch === "g") {
			this.addCursor = 0;
			this.deps.onRequestRender();
			return;
		}
		if (ch === "G" && count > 0) {
			this.addCursor = count - 1;
			this.deps.onRequestRender();
			return;
		}

		const cur = count > 0 ? rows[clampIndex(this.addCursor, count)] : undefined;
		if (!cur) return;

		if (matchesKey(data, "tab")) {
			if (this.collapsedAddRepos.has(cur.source)) {
				this.collapsedAddRepos.delete(cur.source);
			} else {
				this.collapsedAddRepos.add(cur.source);
				const parentIdx = rows.findIndex((r) => r.kind === "repo" && r.source === cur.source);
				if (parentIdx >= 0) this.addCursor = parentIdx;
			}
			this.deps.onRequestRender();
			return;
		}
		if (matchesKey(data, "shift+tab") || ch === "C") {
			const allRepos = rows.filter((r): r is Extract<AddTreeRow, { kind: "repo" }> => r.kind === "repo").map((r) => r.source);
			const anyExpanded = allRepos.some((src) => !this.collapsedAddRepos.has(src));
			if (anyExpanded) {
				for (const src of allRepos) this.collapsedAddRepos.add(src);
			} else {
				this.collapsedAddRepos.clear();
			}
			this.addCursor = clampIndex(this.addCursor, this.buildAddTreeRows().length);
			this.deps.onRequestRender();
			return;
		}


		if (matchesKey(data, "enter")) {
			void this.runInstallFromAdd();
		}
	}

	private handleLockfileTreeKey(data: string): void {
		const ch = extractPrintableInput(data);
		const rows = this.buildLockTreeRows();

		if (matchesKey(data, "escape") || ch === "q") {
			this.close();
			return;
		}
		if (ch === "/" || ch === "a") {
			this.focusArea = "input";
			this.deps.onRequestRender();
			return;
		}
		if (ch === "t") {
			this.toggleScope();
			return;
		}
		if (ch === "R" && this.deps.onReloadSession) {
			this.close();
			this.deps.onReloadSession();
			return;
		}
		if (ch === "j" || matchesKey(data, "down")) {
			if (rows.length > 0) this.lockCursor = clampIndex(this.lockCursor + 1, rows.length);
			this.deps.onRequestRender();
			return;
		}
		if (ch === "k" || matchesKey(data, "up")) {
			if (rows.length === 0 || this.lockCursor === 0) this.focusArea = "input";
			else this.lockCursor = clampIndex(this.lockCursor - 1, rows.length);
			this.deps.onRequestRender();
			return;
		}
		if (ch === "g") {
			this.lockCursor = 0;
			this.deps.onRequestRender();
			return;
		}
		if (ch === "G" && rows.length > 0) {
			this.lockCursor = rows.length - 1;
			this.deps.onRequestRender();
			return;
		}
		if (ch === "c") {
			void this.runCheck();
			return;
		}
		if (ch === "r") {
			void this.runRestore();
			return;
		}
		if (ch === "U") {
			void this.runUpdate();
			return;
		}
		if ((matchesKey(data, "shift+tab") || ch === "C") && rows.length > 0) {
			const allRepos = rows.filter((r): r is Extract<LockTreeRow, { kind: "repo" }> => r.kind === "repo").map((r) => r.source);
			const anyExpanded = allRepos.some((src) => !this.collapsedLockRepos.has(src));
			if (anyExpanded) {
				for (const src of allRepos) this.collapsedLockRepos.add(src);
			} else {
				this.collapsedLockRepos.clear();
			}
			this.lockCursor = clampIndex(this.lockCursor, this.buildLockTreeRows().length);
			this.deps.onRequestRender();
			return;
		}

		const cur = rows[clampIndex(this.lockCursor, rows.length)];
		if (!cur) return;

		if (matchesKey(data, "tab") || ((ch === " " || matchesKey(data, "space") || matchesKey(data, "enter")) && cur.kind === "repo")) {
			if (this.collapsedLockRepos.has(cur.source)) {
				this.collapsedLockRepos.delete(cur.source);
			} else {
				this.collapsedLockRepos.add(cur.source);
				const parentIdx = rows.findIndex((r) => r.kind === "repo" && r.source === cur.source);
				if (parentIdx >= 0) this.lockCursor = parentIdx;
			}
			this.deps.onRequestRender();
			return;
		}
		if (ch === "u") {
			if (cur.kind === "repo") {
				const lockedNames = cur.skills.filter((s) => s.locked).map((s) => s.name);
				if (lockedNames.length === 0) {
					this.banner = { kind: "info", text: `${cur.source} has no locked skills to update` };
					this.deps.onRequestRender();
					return;
				}
				void this.runUpdate(lockedNames);
				return;
			}
			if (!cur.row.locked) {
				this.banner = { kind: "info", text: `${cur.row.name} is unlocked (local) — cannot update via lockfile` };
				this.deps.onRequestRender();
				return;
			}
			void this.runUpdate([cur.row.name]);
			return;
		}
		if (ch === "d" || ch === "x") {
			if (cur.kind === "repo") {
				const names = cur.skills.map((s) => s.name);
				if (names.length > 0) {
					this.confirmRemove = {
						label: `all ${names.length} skill${names.length === 1 ? "" : "s"} in "${cur.source}"`,
						names,
					};
				}
			} else {
				this.confirmRemove = { label: `"${cur.row.name}"`, names: [cur.row.name] };
			}
			this.deps.onRequestRender();
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
		if (!this.openState) return { handled: false, render: false };
		const b = this.lastBounds;
		const inside = event.x >= b.x && event.x < b.x + b.w && event.y >= b.y && event.y < b.y + b.h;
		if (!inside) {
			if (event.type === "click" && event.button === "left" && !this.busyLabel) {
				this.close();
				return { handled: true, render: true };
			}
			return { handled: true, render: false };
		}
		if (event.type === "wheel") {
			const delta = (event.wheelDelta ?? 0) > 0 ? 1 : -1;
			this.focusArea = "tree";
			if (this.addMode !== "idle") {
				const count = this.buildAddTreeRows().length;
				if (count > 0) this.addCursor = clampIndex(this.addCursor + delta, count);
			} else {
				const count = this.buildLockTreeRows().length;
				if (count > 0) this.lockCursor = clampIndex(this.lockCursor + delta, count);
			}
			return { handled: true, render: true };
		}
		if (event.type === "click" && event.button === "left") {
			const hit = this.hits.hitTest(event.x, event.y);
			if (!hit) return { handled: true, render: false };
			if (hit.type === "toggle_scope") {
				this.toggleScope();
				return { handled: true, render: true };
			}
			if (hit.type === "focus_input") {
				this.focusArea = "input";
				return { handled: true, render: true };
			}
			if (hit.type === "clear_search" && !this.busyLabel) {
				this.clearSearchState();
				this.focusArea = "tree";
				this.refreshLockfile();
				this.banner = undefined;
				return { handled: true, render: true };
			}
			if (hit.type === "install_repo_btn") {
				void this.executeAdd(hit.source);
				return { handled: true, render: true };
			}
			if (hit.type === "select_add_row") {
				this.focusArea = "tree";
				const rows = this.buildAddTreeRows();
				const row = rows[hit.index];
				if (row) {
					if (this.addCursor === hit.index && row.kind === "repo") {
						if (this.collapsedAddRepos.has(row.source)) this.collapsedAddRepos.delete(row.source);
						else this.collapsedAddRepos.add(row.source);
					} else {
						this.addCursor = hit.index;
					}
				}
				return { handled: true, render: true };
			}
			if (hit.type === "select_lock_row") {
				this.focusArea = "tree";
				const rows = this.buildLockTreeRows();
				const row = rows[hit.index];
				if (row && this.lockCursor === hit.index && row.kind === "repo") {
					if (this.collapsedLockRepos.has(row.source)) this.collapsedLockRepos.delete(row.source);
					else this.collapsedLockRepos.add(row.source);
				} else {
					this.lockCursor = hit.index;
				}
				return { handled: true, render: true };
			}
			if (hit.type === "action") {
				if (hit.action === "check") void this.runCheck();
				else if (hit.action === "update_all") void this.runUpdate();
				else if (hit.action === "restore") void this.runRestore();
				else if (hit.action === "reload" && this.deps.onReloadSession) {
					this.close();
					this.deps.onReloadSession();
				} else if (hit.action === "confirm_yes" && this.confirmRemove) {
					void this.runRemove(this.confirmRemove.names);
				} else if (hit.action === "confirm_no") {
					this.confirmRemove = undefined;
				}
				return { handled: true, render: true };
			}
		}
		return { handled: true, render: false };
	}

	composite(screen: string[], totalWidth: number, totalHeight: number, cursorVisible: boolean): void {
		if (!this.openState) return;
		this.hits.clear();

		const modalW = Math.min(Math.max(58, Math.floor(totalWidth * 0.8)), Math.min(108, totalWidth - 2));
		const modalH = Math.min(Math.max(14, Math.floor(totalHeight * 0.82)), Math.min(32, totalHeight - 2));
		const startX = Math.max(0, Math.floor((totalWidth - modalW) / 2));
		const startY = Math.max(0, Math.floor((totalHeight - modalH) / 2));
		this.lastBounds = { x: startX, y: startY, w: modalW, h: modalH };

		const innerW = modalW - 2;
		const innerH = modalH - 2;
		const body: string[] = [];
		const snap = this.lockSnapshot;
		const lockCount = snap?.entries.length ?? 0;
		const scopeLabel = this.scope === "user" ? "User (~)" : "Project";
		const scopeRight = `${paint("Scope:", PALETTE.inkMuted)} ${paint(scopeLabel, PALETTE.ink, PALETTE.bold)} `;
		const scopeRightW = visibleWidth(scopeRight);

		const inputRowY = startY + 1 + body.length;
		const inputActive = this.focusArea === "input" && !this.busyLabel;
		const slashGlyph = paint(inputActive ? "/ " : "/ ", inputActive ? PALETTE.focus : PALETTE.inkMuted, inputActive ? PALETTE.bold : "");
		const fieldBudget = Math.max(14, innerW - 3 - scopeRightW);
		const renderedField = truncateToWidth(
			renderInputText(
				this.input.value,
				"search skills.sh or paste owner/repo…",
				inputActive,
				cursorVisible,
			),
			fieldBudget,
		);
		body.push(fillRow(` ${slashGlyph}${renderedField}`, scopeRight, innerW));
		this.hits.add(startX + 1, inputRowY, Math.max(1, innerW - scopeRightW), 1, { type: "focus_input" });
		this.hits.add(startX + 1 + Math.max(0, innerW - scopeRightW), inputRowY, scopeRightW, 1, { type: "toggle_scope" });

		body.push(paint("─".repeat(innerW), PALETTE.border));

		const footerRows = this.confirmRemove ? 2 : this.banner || this.busyLabel ? 2 : 1;
		const installedBySource = this.getInstalledBySourceForScope();
		const isSearchView = this.addMode !== "idle";

		if (isSearchView) {
			const rows = this.buildAddTreeRows();
			const repoCount = rows.filter((r) => r.kind === "repo").length;
			const leftSub =
				this.addMode === "repo"
					? ` ${paint("Repository:", PALETTE.inkMuted)} ${paint(this.activeRepoSource, PALETTE.ink, PALETTE.bold)} ${paint(`(${this.repoSkills.length})`, PALETTE.inkMuted)}`
					: ` ${paint("Search results", PALETTE.ink, PALETTE.bold)} ${paint(`(${repoCount} repo${repoCount === 1 ? "" : "s"})`, PALETTE.inkMuted)}`;
			body.push(truncateToWidth(leftSub, innerW));

			const detailRows = 2;
			const listBudget = Math.max(3, innerH - body.length - detailRows - footerRows);

			if (rows.length === 0) {
				body.push("");
				body.push(truncateToWidth(paint(this.busyLabel ? " Waiting for skills CLI…" : " No skills matched. Press Esc to return to lockfile.", PALETTE.inkMuted), innerW));
				while (body.length < innerH - detailRows - footerRows) body.push("");
			} else {
				this.addCursor = clampIndex(this.addCursor, rows.length);
				this.addScroll = ensureScrollVisible(this.addCursor, this.addScroll, listBudget, rows.length);
				for (let i = 0; i < listBudget; i++) {
					const idx = this.addScroll + i;
					const row = rows[idx];
					if (!row) {
						body.push("");
						continue;
					}
					const rowY = startY + 1 + body.length;
					const isSel = this.focusArea === "tree" && idx === this.addCursor;

					if (row.kind === "repo") {
						const caret = row.collapsed ? "▸" : "▾";
						const countTxt = row.loadedFullRepo ? `(${row.skillCount})` : `(${row.skillCount}+)`;
						const installChipPlain = "[+ repo]";
						const statusParts: string[] = [];
						if (row.installedCount > 0) statusParts.push(`${row.installedCount}/${row.skillCount} installed`);
						else if (row.topInstalls) statusParts.push(row.topInstalls);
						statusParts.push(installChipPlain);
						const rightPlain = `${statusParts.join(" · ")} `;

						if (isSel) {
							body.push(paintSelectedRow(fillRow(` ${caret} ${row.source} ${countTxt}`, rightPlain, innerW)));
						} else {
							const left = ` ${paint(caret, PALETTE.inkMuted)} ${paint(row.source, PALETTE.ink, PALETTE.bold)} ${paint(countTxt, PALETTE.inkMuted)}`;
							const rightMeta = statusParts.slice(0, -1).join(" · ");
							const rightStyled = rightMeta
								? `${paint(rightMeta, PALETTE.inkMuted)} ${paint("·", PALETTE.border)} ${paint(installChipPlain, PALETTE.focus)} `
								: `${paint(installChipPlain, PALETTE.focus)} `;
							body.push(fillRow(left, rightStyled, innerW));
						}
						this.hits.add(startX + 1, rowY, Math.max(1, innerW - installChipPlain.length - 2), 1, { type: "select_add_row", index: idx });
						this.hits.add(startX + 1 + Math.max(0, innerW - installChipPlain.length - 1), rowY, installChipPlain.length + 1, 1, { type: "install_repo_btn", source: row.source });
					} else {
						const branch = row.isLastInRepo ? "└─" : "├─";
						const already = this.isInstalledFromSource(installedBySource, row.source, row.name);
						const rightPlain = [already ? "installed" : "", row.installs ? row.installs : ""].filter(Boolean).join(" · ") + (already || row.installs ? " " : "");
						if (isSel) {
							body.push(paintSelectedRow(fillRow(`   ${branch} ${row.name}`, rightPlain, innerW)));
						} else {
							const left = `   ${paint(branch, PALETTE.border)} ${paint(row.name, PALETTE.ink)}`;
							const rightStyled = rightPlain ? paint(rightPlain, already ? PALETTE.success : PALETTE.inkMuted) : "";
							body.push(fillRow(left, rightStyled, innerW));
						}
						this.hits.add(startX + 1, rowY, innerW, 1, { type: "select_add_row", index: idx });
					}
				}
			}

			body.push(paint("─".repeat(innerW), PALETTE.border));
			const cur = rows[this.addCursor];
			let detailLine = "";
			if (cur?.kind === "repo") {
				const repoMeta = `${cur.skillCount}${cur.loadedFullRepo ? "" : "+"} skill${cur.skillCount === 1 ? "" : "s"}${cur.installedCount > 0 ? ` · ${cur.installedCount} installed` : ""}`;
				detailLine = ` ${paint(cur.source, PALETTE.ink, PALETTE.bold)} ${paint("·", PALETTE.border)} ${paint(repoMeta, PALETTE.inkMuted)}`;
			} else if (cur?.kind === "skill") {
				detailLine = ` ${paint(cur.spec, PALETTE.ink)} ${paint(cur.description || cur.url || "", PALETTE.inkMuted)}`;
			}
			body.push(truncateToWidth(detailLine, innerW));
		} else {
			const lockPathDisplay = snap ? (this.scope === "user" ? "~/skills-lock.json" : snap.lockfilePath) : "skills-lock.json";
			const missingCount = snap ? snap.entries.filter((e) => !e.installed).length : 0;
			const metaRight =
				missingCount > 0
					? paint(`${missingCount} missing · r restore `, PALETTE.accent)
					: this.focusArea === "input"
						? paint(`${lockCount} locked · ↓ manage `, PALETTE.inkMuted)
						: paint(`${lockCount} locked `, PALETTE.inkMuted);
			body.push(fillRow(` ${paint("Lockfile", PALETTE.ink, PALETTE.bold)} ${paint(lockPathDisplay, PALETTE.inkMuted)}`, metaRight, innerW));

			const rows = this.buildLockTreeRows();
			const curLock = this.focusArea === "tree" ? rows[clampIndex(this.lockCursor, rows.length)] : undefined;
			const detailRows = curLock ? 2 : 1;
			const listBudget = Math.max(3, innerH - body.length - detailRows - footerRows);

			if (rows.length === 0) {
				body.push("");
				body.push(
					truncateToWidth(
						paint(
							snap?.error
								? ` Lockfile error: ${snap.error}`
								: ` No skills in ${this.scope === "user" ? "User (~)" : "Project"} lockfile yet. Type a keyword or owner/repo above and press Enter.`,
							PALETTE.inkMuted,
						),
						innerW,
					),
				);
				while (body.length < innerH - detailRows - footerRows) body.push("");
			} else {
				this.lockCursor = clampIndex(this.lockCursor, rows.length);
				this.lockScroll = ensureScrollVisible(this.lockCursor, this.lockScroll, listBudget, rows.length);
				for (let i = 0; i < listBudget; i++) {
					const idx = this.lockScroll + i;
					const row = rows[idx];
					if (!row) {
						body.push("");
						continue;
					}
					const rowY = startY + 1 + body.length;
					const isSel = this.focusArea === "tree" && idx === this.lockCursor;

					if (row.kind === "repo") {
						const caret = row.collapsed ? "▸" : "▾";
						const statusSummary =
							row.updateCount > 0
								? `${row.updateCount} update${row.updateCount === 1 ? "" : "s"} `
								: row.missingCount > 0
									? `${row.missingCount} missing `
									: `${row.installedCount}/${row.skillCount} `;
						if (isSel) {
							body.push(paintSelectedRow(fillRow(` ${caret} ${row.source} (${row.skillCount})`, statusSummary, innerW)));
						} else {
							const left = ` ${paint(caret, PALETTE.inkMuted)} ${paint(row.source, PALETTE.ink, PALETTE.bold)} ${paint(`(${row.skillCount})`, PALETTE.inkMuted)}`;
							const rightColor = row.updateCount > 0 || row.missingCount > 0 ? PALETTE.accent : PALETTE.inkMuted;
							body.push(fillRow(left, paint(statusSummary, rightColor), innerW));
						}
						this.hits.add(startX + 1, rowY, innerW, 1, { type: "select_lock_row", index: idx });
					} else {
						const branch = row.isLastInRepo ? "└─" : "├─";
						const item = row.row;
						const statusGlyph = !item.installed ? "○" : item.checkStatus === "update_available" ? "↑" : "";
						const statusPartPlain = statusGlyph ? `${statusGlyph} ` : "";
						const statusLabel = !item.installed
							? "missing"
							: item.checkStatus === "update_available"
								? "update"
								: item.checkStatus === "up_to_date"
									? "up to date"
									: item.locked
										? item.commit
											? item.commit.slice(0, 7)
											: "locked"
										: "local";
						const rightPlain = `${statusLabel} `;
						if (isSel) {
							body.push(paintSelectedRow(fillRow(`   ${branch} ${statusPartPlain}${item.name}`, rightPlain, innerW)));
						} else {
							const statusPartStyled = !statusGlyph
								? ""
								: !item.installed
									? `${paint(statusGlyph, PALETTE.accent)} `
									: `${paint(statusGlyph, PALETTE.focus, PALETTE.bold)} `;
							const rightColor = !item.installed || item.checkStatus === "update_available" ? PALETTE.accent : PALETTE.inkMuted;
							body.push(fillRow(`   ${paint(branch, PALETTE.border)} ${statusPartStyled}${paint(item.name, PALETTE.ink)}`, paint(rightPlain, rightColor), innerW));
						}
						this.hits.add(startX + 1, rowY, innerW, 1, { type: "select_lock_row", index: idx });
					}
				}
			}

			body.push(paint("─".repeat(innerW), PALETTE.border));
			if (curLock) {
				const detail =
					curLock.kind === "repo"
						? ` ${paint(curLock.source, PALETTE.ink, PALETTE.bold)} ${paint("·", PALETTE.border)} ${paint(`${curLock.installedCount}/${curLock.skillCount} installed`, PALETTE.inkMuted)}`
						: ` ${paint(curLock.row.name, PALETTE.ink, PALETTE.bold)} ${paint("·", PALETTE.border)} ${paint(curLock.row.source, PALETTE.inkMuted)}${curLock.row.commit ? paint(` @ ${curLock.row.commit.slice(0, 10)}`, PALETTE.inkMuted) : ""}`;
				body.push(truncateToWidth(detail, innerW));
			}
		}

		if (this.confirmRemove) {
			const confirmY = startY + 1 + body.length;
			const promptTxt = ` ${paint(`Remove ${this.confirmRemove.label} from ${scopeLabel}?`, PALETTE.danger, PALETTE.bold)}`;
			const yesBtn = "[y] Remove";
			const noBtn = "[n] Cancel";
			const rightBtns = `${paint(yesBtn, PALETTE.danger, PALETTE.bold)}  ${paint(noBtn, PALETTE.inkMuted)} `;
			body.push(fillRow(promptTxt, rightBtns, innerW));
			const rightW = visibleWidth(rightBtns);
			this.hits.add(startX + 1 + Math.max(0, innerW - rightW), confirmY, yesBtn.length, 1, { type: "action", action: "confirm_yes" });
			this.hits.add(startX + 1 + Math.max(0, innerW - noBtn.length - 1), confirmY, noBtn.length, 1, { type: "action", action: "confirm_no" });
		} else if (this.busyLabel) {
			const spin = SPINNER_FRAMES[this.spinnerFrame] ?? "⠋";
			body.push(fillRow(` ${paint(spin, PALETTE.focus)} ${paint(this.busyLabel, PALETTE.ink)}`, paint("Esc cancel ", PALETTE.inkMuted), innerW));
		} else if (this.banner) {
			const color = this.banner.kind === "error" ? PALETTE.danger : this.banner.kind === "success" ? PALETTE.success : PALETTE.inkMuted;
			const right = this.needsReloadHint && this.deps.onReloadSession ? paint("R reload Pi ", PALETTE.focus) : "";
			const bannerY = startY + 1 + body.length;
			body.push(fillRow(` ${paint(this.banner.text, color)}`, right, innerW));
			if (right) {
				const rw = visibleWidth(right);
				this.hits.add(startX + 1 + Math.max(0, innerW - rw), bannerY, rw, 1, { type: "action", action: "reload" });
			}
		}

		const footerText =
			this.focusArea === "input"
				? "Enter search/inspect · ↓ lockfile · ^T scope · Esc clear/close"
				: isSearchView
					? "j/k move · Tab fold · Enter install · ^T scope · / edit · Esc lockfile"
					: "j/k move · Tab fold · c check · u update · U all · r restore · x remove · t scope · / search";
		body.push(truncateToWidth(` ${paint(footerText, PALETTE.inkMuted)}`, innerW));

		const title = "Skills Manager";
		const rightLbl = "· npx skills";
		const box = renderBoxPane({
			title,
			rightLabel: rightLbl,
			width: modalW,
			height: modalH,
			focused: true,
			lines: body.map((line) => padRight(truncateToWidth(line, innerW), innerW)),
		});

		for (let i = 0; i < box.length; i++) {
			const y = startY + i;
			if (y >= 0 && y < screen.length) {
				screen[y] = compositeTuiLine(screen[y]!, box[i]!, startX, modalW, totalWidth);
			}
		}
	}
}
