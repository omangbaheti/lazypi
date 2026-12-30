import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

if (process.env.LAZYPI_WT_COMPAT === undefined && process.env.LAZYPI_GLYPHS === undefined) {
	for (const k of [
		"WT_SESSION",
		"WT_PROFILE_ID",
		"KITTY_WINDOW_ID",
		"ALACRITTY_WINDOW_ID",
		"ALACRITTY_SOCKET",
		"ALACRITTY_LOG",
		"WEZTERM_EXECUTABLE",
		"GHOSTTY_RESOURCES_DIR",
		"ITERM_SESSION_ID",
		"SSH_CONNECTION",
		"SSH_CLIENT",
		"SSH_TTY",
		"TMUX",
	]) {
		delete process.env[k];
	}
}
if (process.env.LAZYPI_KEEP_HERDR_ENV === undefined) {
	for (const k of [
		"HERDR_ENV",
		"HERDR_PANE_ID",
		"HERDR_TAB_ID",
		"HERDR_WORKSPACE_ID",
		"HERDR_SOCKET_PATH",
		"HERDR_CONFIG_PATH",
		"HERDR_BIN_PATH",
		"PI_SUBAGENT_ID",
		"PI_SUBAGENT_DEPTH",
		"PI_SUBAGENT_NAME",
		"LAZYPI_DISABLE",
	]) {
		delete process.env[k];
	}
	if (process.env.TERM_PROGRAM === "herdr") delete process.env.TERM_PROGRAM;
}

function findPiRoot() {
	const candidates = [];
	try {
		const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
		const currentFile = join(agentDir, "install", "current-version");
		if (existsSync(currentFile)) {
			const ver = readFileSync(currentFile, "utf8").trim();
			if (ver) {
				const rel = join(agentDir, "install", "releases", ver);
				candidates.push(rel, join(rel, "node_modules", "@earendil-works", "pi-coding-agent"));
			}
		}
	} catch {
	}
	try {
		const out = execFileSync(process.platform === "win32" ? "where" : "which", ["pi"], {
			encoding: "utf8",
			windowsHide: true,
		}).trim();
		const bin = out.split(/\r?\n/)[0]?.trim();
		if (bin && existsSync(bin)) {
			let cur = dirname(realpathSync(bin));
			for (let i = 0; i < 4; i++) {
				candidates.push(
					cur,
					join(cur, "lib", "node_modules", "pi-monorepo"),
					join(cur, "lib", "node_modules", "@earendil-works", "pi-coding-agent"),
				);
				const parent = dirname(cur);
				if (parent === cur) break;
				cur = parent;
			}
		}
	} catch {
	}
	return (
		candidates.find(
			(c) =>
				existsSync(join(c, "node_modules", "@earendil-works", "pi-tui")) &&
				(existsSync(join(c, "dist", "index.js")) ||
					existsSync(join(c, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"))),
		) ?? null
	);
}

const piRoot = findPiRoot();
if (piRoot) {
	const codingAgentDist = existsSync(join(piRoot, "dist", "index.js"))
		? join(piRoot, "dist", "index.js")
		: join(piRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
	const map = new Map([
		["@earendil-works/pi-tui", join(piRoot, "node_modules", "@earendil-works", "pi-tui", "dist", "index.js")],
		["@earendil-works/pi-coding-agent", codingAgentDist],
		["@earendil-works/pi-ai", join(piRoot, "node_modules", "@earendil-works", "pi-ai", "dist", "index.js")],
		["@earendil-works/pi-agent-core", join(piRoot, "node_modules", "@earendil-works", "pi-agent-core", "dist", "index.js")],
		["typebox", join(piRoot, "node_modules", "typebox", "build", "index.mjs")],
	]);
	registerHooks({
		resolve(specifier, context, nextResolve) {
			const target = map.get(specifier);
			if (target && existsSync(target)) {
				return { url: pathToFileURL(target).href, shortCircuit: true };
			}
			return nextResolve(specifier, context);
		},
	});
}
