#!/usr/bin/env node
import { LazyPiDaemonServer } from "../extensions/lazypi/daemon-server.ts";

function parseArgs(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--socket" && argv[i + 1]) out.socketPath = argv[++i];
		else if (arg === "--dir" && argv[i + 1]) out.daemonDir = argv[++i];
		else if (arg === "--tcp-host" && argv[i + 1]) out.tcpHost = argv[++i];
		else if (arg === "--tcp-port" && argv[i + 1]) out.tcpPort = Number.parseInt(argv[++i], 10);
		else if (arg === "--token" && argv[i + 1]) out.authToken = argv[++i];
		else if (arg === "--cwd" && argv[i + 1]) out.cwd = argv[++i];
	}
	return out;
}

const opts = parseArgs(process.argv.slice(2));
const server = new LazyPiDaemonServer({
	...opts,
	authToken: opts.authToken ?? process.env.LAZYPI_DAEMON_TOKEN,
});

const shutdown = async () => {
	await server.stop();
	process.exit(0);
};

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

const meta = await server.start();
if (process.argv.includes("--print-meta")) {
	process.stdout.write(JSON.stringify(meta) + "\n");
}
