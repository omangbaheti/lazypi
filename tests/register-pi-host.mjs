import { execFileSync } from "node:child_process";

// Keep existing test suite deterministic regardless of host terminal (e.g. Windows Terminal or Herdr).
if (process.env.LAZYPI_WT_COMPAT === undefined && process.env.LAZYPI_GLYPHS === undefined) {
	delete process.env.WT_SESSION;
	delete process.env.WT_PROFILE_ID;
}
if (process.env.LAZYPI_KEEP_HERDR_ENV === undefined) {
	delete process.env.HERDR_ENV;
	delete process.env.HERDR_PANE_ID;
	delete process.env.HERDR_TAB_ID;
	delete process.env.HERDR_WORKSPACE_ID;
	delete process.env.HERDR_SOCKET_PATH;
	delete process.env.HERDR_CONFIG_PATH;
	delete process.env.HERDR_BIN_PATH;
	if (process.env.TERM_PROGRAM === "herdr") {
		delete process.env.TERM_PROGRAM;
	}
}
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

function findPiRoot() {
	const candidates = [];

	// 1. Managed Pi install (~/.pi/agent/install/releases/<current-version>)
	try {
		const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
		const installRoot = join(agentDir, "install");
		const currentFile = join(installRoot, "current-version");
		if (existsSync(currentFile)) {
			const ver = readFileSync(currentFile, "utf8").trim();
			if (ver) {
				candidates.push(join(installRoot, "releases", ver));
				candidates.push(
					join(installRoot, "releases", ver, "node_modules", "@earendil-works", "pi-coding-agent"),
				);
			}
		}
	} catch {
		// ignore
	}

	// 2. PATH lookup (POSIX `which pi` / Windows `where pi`)
	try {
		const lookupCmd = process.platform === "win32" ? "where" : "which";
		const out = execFileSync(lookupCmd, ["pi"], { encoding: "utf8", windowsHide: true }).trim();
		const bin = out.split(/\r?\n/)[0]?.trim();
		if (bin && existsSync(bin)) {
			const realBin = realpathSync(bin);
			let cur = dirname(realBin);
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
		// ignore
	}

	for (const candidate of candidates) {
		if (
			existsSync(join(candidate, "node_modules", "@earendil-works", "pi-tui")) &&
			(existsSync(join(candidate, "dist", "index.js")) ||
				existsSync(
					join(candidate, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"),
				))
		) {
			return candidate;
		}
	}
	return null;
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
