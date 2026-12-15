import { execFileSync } from "node:child_process";

// Keep existing test suite deterministic regardless of host terminal (e.g. running tests from Windows Terminal).
if (process.env.LAZYPI_WT_COMPAT === undefined && process.env.LAZYPI_GLYPHS === undefined) {
	delete process.env.WT_SESSION;
	delete process.env.WT_PROFILE_ID;
}
import { existsSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

function findPiRoot() {
	try {
		const bin = execFileSync("which", ["pi"], { encoding: "utf8" }).trim();
		const realBin = realpathSync(bin);
		const prefix = dirname(dirname(realBin));
		const candidates = [
			join(prefix, "lib", "node_modules", "pi-monorepo"),
			join(prefix, "lib", "node_modules", "@earendil-works", "pi-coding-agent"),
			dirname(realBin),
			prefix,
		];
		for (const candidate of candidates) {
			if (existsSync(join(candidate, "node_modules", "@earendil-works", "pi-tui"))) {
				return candidate;
			}
		}
	} catch {
		// ignore
	}
	return null;
}

const piRoot = findPiRoot();

if (piRoot) {
	const map = new Map([
		["@earendil-works/pi-tui", join(piRoot, "node_modules", "@earendil-works", "pi-tui", "dist", "index.js")],
		["@earendil-works/pi-coding-agent", join(piRoot, "dist", "index.js")],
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
