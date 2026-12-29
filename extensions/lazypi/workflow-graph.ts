import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { PALETTE, padRight, paint, sanitizeTerminalLine, stripForcedBg } from "./ansi.ts";
import { getGlyphs } from "./terminal.ts";
import {
	validateWorkflowDag,
	type WorkflowDefinition,
	type WorkflowNodeDef,
	type WorkflowNodeState,
	type WorkflowNodeStatus,
	type WorkflowRunState,
} from "./workflows.ts";

export interface GraphNodeBox {
	id: string;
	name: string;
	role?: string;
	preset?: string;
	command?: string;
	status?: WorkflowNodeStatus;
	dependsOn: string[];
	retryTargetNodeId?: string;
	maxLoopRounds?: number;
	layer: number;
	lane: number;
	/** Local coordinates inside the full (unscrolled) canvas */
	x: number;
	y: number;
	width: number;
	height: number;
	centerX: number;
}

export interface GraphHitBox {
	nodeId: string;
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface WorkflowGraphRenderResult {
	lines: string[];
	hitBoxes: GraphHitBox[];
	boxes: GraphNodeBox[];
	totalHeight: number;
	scrollY: number;
}

export interface WorkflowGraphOptions {
	width: number;
	height: number;
	selectedNodeId?: string;
	focused?: boolean;
	xOffset?: number;
	yOffset?: number;
	nodeStates?: Record<string, WorkflowNodeState>;
}

function cleanText(text: string): string {
	return stripForcedBg(sanitizeTerminalLine(text));
}

function statusMeta(status?: WorkflowNodeStatus): { glyph: string; color: string } {
	const g = getGlyphs();
	switch (status) {
		case "completed":
			return { glyph: g.check, color: PALETTE.success };
		case "failed":
			return { glyph: g.cross, color: PALETTE.danger };
		case "running":
			return { glyph: g.play, color: PALETTE.accent };
		case "skipped":
			return { glyph: "-", color: PALETTE.inkMuted };
		case "cancelled":
			return { glyph: "x", color: PALETTE.danger };
		case "pending":
			return { glyph: g.diamond, color: PALETTE.inkMuted };
		default:
			return { glyph: g.diamond, color: PALETTE.info };
	}
}

export function computeGraphLayers(nodes: readonly WorkflowNodeDef[]): WorkflowNodeDef[][] {
	if (nodes.length === 0) return [];
	const def: WorkflowDefinition = {
		id: "_layout",
		name: "_layout",
		topology: "custom",
		nodes: [...nodes],
	};
	const dag = validateWorkflowDag(def);
	const byId = new Map<string, WorkflowNodeDef>();
	for (const n of nodes) byId.set(n.id, n);

	const order = dag.valid ? dag.topologicalOrder : nodes.map((n) => n.id);
	const depthById = new Map<string, number>();
	for (const id of order) {
		const n = byId.get(id);
		if (!n) continue;
		let depth = 0;
		for (const dep of n.dependsOn) {
			const depDepth = depthById.get(dep);
			if (depDepth !== undefined) depth = Math.max(depth, depDepth + 1);
		}
		depthById.set(id, depth);
	}

	const layers: WorkflowNodeDef[][] = [];
	for (const id of order) {
		const n = byId.get(id);
		if (!n) continue;
		const d = depthById.get(id) ?? 0;
		while (layers.length <= d) layers.push([]);
		layers[d]!.push(n);
	}
	return layers;
}

export function navigateGraphSpatially(
	nodes: readonly WorkflowNodeDef[],
	currentNodeId: string | undefined,
	direction: "up" | "down" | "left" | "right",
): string | undefined {
	const layers = computeGraphLayers(nodes);
	if (layers.length === 0) return undefined;
	let curLayer = 0;
	let curLane = 0;
	let found = false;
	for (let l = 0; l < layers.length; l++) {
		const idx = layers[l]!.findIndex((n) => n.id === currentNodeId);
		if (idx >= 0) {
			curLayer = l;
			curLane = idx;
			found = true;
			break;
		}
	}
	if (!found) return layers[0]![0]?.id;

	if (direction === "left") {
		const layer = layers[curLayer]!;
		if (curLane > 0) return layer[curLane - 1]!.id;
		return currentNodeId;
	}
	if (direction === "right") {
		const layer = layers[curLayer]!;
		if (curLane < layer.length - 1) return layer[curLane + 1]!.id;
		return currentNodeId;
	}
	if (direction === "up") {
		if (curLayer === 0) return undefined;
		const prevLayer = layers[curLayer - 1]!;
		const ratio = layers[curLayer]!.length > 1 ? curLane / (layers[curLayer]!.length - 1) : 0.5;
		const targetLane = Math.round(ratio * Math.max(0, prevLayer.length - 1));
		return prevLayer[targetLane]!.id;
	}
	if (curLayer >= layers.length - 1) return currentNodeId;
	const nextLayer = layers[curLayer + 1]!;
	const ratio = layers[curLayer]!.length > 1 ? curLane / (layers[curLayer]!.length - 1) : 0.5;
	const targetLane = Math.round(ratio * Math.max(0, nextLayer.length - 1));
	return nextLayer[targetLane]!.id;
}

const DIR_UP = 1;
const DIR_DOWN = 2;
const DIR_LEFT = 4;
const DIR_RIGHT = 8;

function maskToBoxChar(mask: number): string {
	switch (mask) {
		case DIR_UP | DIR_DOWN:
		case DIR_UP:
		case DIR_DOWN:
			return "│";
		case DIR_LEFT | DIR_RIGHT:
		case DIR_LEFT:
		case DIR_RIGHT:
			return "─";
		case DIR_DOWN | DIR_RIGHT:
			return "╭";
		case DIR_DOWN | DIR_LEFT:
			return "╮";
		case DIR_UP | DIR_RIGHT:
			return "╰";
		case DIR_UP | DIR_LEFT:
			return "╯";
		case DIR_UP | DIR_DOWN | DIR_RIGHT:
			return "├";
		case DIR_UP | DIR_DOWN | DIR_LEFT:
			return "┤";
		case DIR_LEFT | DIR_RIGHT | DIR_DOWN:
			return "┬";
		case DIR_LEFT | DIR_RIGHT | DIR_UP:
			return "┴";
		case DIR_UP | DIR_DOWN | DIR_LEFT | DIR_RIGHT:
			return "┼";
		default:
			return " ";
	}
}

interface GridCell {
	ch: string;
	style: string;
	wireMask?: number;
}

export function renderWorkflowGraph(
	nodes: readonly WorkflowNodeDef[],
	options: WorkflowGraphOptions,
): WorkflowGraphRenderResult {
	const safeW = Math.max(0, Math.floor(options.width));
	const safeH = Math.max(0, Math.floor(options.height));
	const xOffset = options.xOffset ?? 0;
	const yOffset = options.yOffset ?? 0;

	if (safeW === 0 || safeH === 0 || nodes.length === 0) {
		return { lines: [], hitBoxes: [], boxes: [], totalHeight: 0, scrollY: 0 };
	}

	const layers = computeGraphLayers(nodes);

	if (safeW < 26 || safeH < 4) {
		const lines: string[] = [];
		const hitBoxes: GraphHitBox[] = [];
		const boxes: GraphNodeBox[] = [];
		for (let l = 0; l < layers.length && lines.length < safeH; l++) {
			const rowNodes = layers[l]!;
			const parts = rowNodes.map((n) => {
				const st = options.nodeStates?.[n.id]?.status;
				const { glyph, color } = statusMeta(st);
				const isSel = n.id === options.selectedNodeId;
				const label = "[" + glyph + " " + cleanText(n.id) + "]";
				return isSel ? paint(label, PALETTE.accent, PALETTE.bold) : paint(label, color);
			});
			const rowY = yOffset + lines.length;
			let curX = 0;
			for (let lane = 0; lane < rowNodes.length; lane++) {
				const n = rowNodes[lane]!;
				const w = Math.max(4, cleanText(n.id).length + 4);
				hitBoxes.push({ nodeId: n.id, x: xOffset + curX, y: rowY, width: Math.min(w, Math.max(0, safeW - curX)), height: 1 });
				boxes.push({
					id: n.id,
					name: n.name,
					role: n.role,
					preset: n.preset,
					command: typeof n.metadata?.command === "string" ? n.metadata.command : undefined,
					status: options.nodeStates?.[n.id]?.status,
					dependsOn: [...n.dependsOn],
					retryTargetNodeId: n.retryTargetNodeId,
					maxLoopRounds: n.maxLoopRounds,
					layer: l,
					lane,
					x: curX,
					y: lines.length,
					width: w,
					height: 1,
					centerX: curX + Math.floor(w / 2),
				});
				curX += w + 1;
			}
			lines.push(padRight(truncateToWidth(parts.join(" "), safeW, ""), safeW));
		}
		return { lines, hitBoxes, boxes, totalHeight: lines.length, scrollY: 0 };
	}

	const loopEdges = nodes
		.filter((n) => Boolean(n.retryTargetNodeId))
		.map((n) => ({
			fromId: n.id,
			toId: n.retryTargetNodeId!,
			rounds: n.maxLoopRounds ?? 2,
		}));
	const loopGutterW = loopEdges.length > 0 ? Math.min(14, Math.max(6, Math.floor(safeW * 0.16))) : 0;
	const usableW = Math.max(18, safeW - loopGutterW - 2);
	const canvasCenterX = 1 + Math.floor(usableW / 2);

	const BOX_H = 3;
	const WIRE_BAND_H = 2;
	const LANE_GAP = 2;

	const boxes: GraphNodeBox[] = [];
	const boxById = new Map<string, GraphNodeBox>();
	let curY = 0;

	for (let l = 0; l < layers.length; l++) {
		const rowNodes = layers[l]!;
		const count = rowNodes.length;
		const maxPerBox = Math.floor((usableW - Math.max(0, count - 1) * LANE_GAP) / count);
		let boxW = Math.max(11, Math.min(23, maxPerBox));
		// Prefer odd widths so centerX aligns symmetrically with canvasCenterX
		if (boxW % 2 === 0 && boxW > 11) boxW -= 1;
		const totalRowW = count * boxW + Math.max(0, count - 1) * LANE_GAP;
		const startX = Math.max(1, canvasCenterX - Math.floor(totalRowW / 2));

		for (let lane = 0; lane < count; lane++) {
			const n = rowNodes[lane]!;
			const x = startX + lane * (boxW + LANE_GAP);
			if (x + 4 > safeW) continue;
			const clampedW = Math.min(boxW, Math.max(6, safeW - loopGutterW - x));
			const box: GraphNodeBox = {
				id: n.id,
				name: n.name,
				role: n.role,
				preset: n.preset,
				command: typeof n.metadata?.command === "string" ? n.metadata.command : undefined,
				status: options.nodeStates?.[n.id]?.status,
				dependsOn: [...n.dependsOn],
				retryTargetNodeId: n.retryTargetNodeId,
				maxLoopRounds: n.maxLoopRounds,
				layer: l,
				lane,
				x,
				y: curY,
				width: clampedW,
				height: BOX_H,
				centerX: x + Math.floor(clampedW / 2),
			};
			boxes.push(box);
			boxById.set(box.id, box);
		}

		curY += BOX_H + (l < layers.length - 1 ? WIRE_BAND_H : 0);
	}

	const totalH = Math.max(1, curY);
	const grid: GridCell[][] = Array.from({ length: totalH }, () =>
		Array.from({ length: safeW }, () => ({ ch: " ", style: "" })),
	);

	const setCell = (x: number, y: number, ch: string, style: string) => {
		if (y < 0 || y >= totalH || x < 0 || x >= safeW) return;
		grid[y]![x] = { ch, style };
	};

	const addWire = (x: number, y: number, dirBit: number, style: string) => {
		if (y < 0 || y >= totalH || x < 0 || x >= safeW) return;
		const cell = grid[y]![x]!;
		const nextMask = (cell.wireMask ?? 0) | dirBit;
		grid[y]![x] = { ch: maskToBoxChar(nextMask), style, wireMask: nextMask };
	};

	const writeText = (x: number, y: number, text: string, maxLen: number, style: string) => {
		if (y < 0 || y >= totalH || maxLen <= 0) return;
		const safe = truncateToWidth(cleanText(text), maxLen, "…").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
		let cx = x;
		for (const ch of Array.from(safe)) {
			const w = visibleWidth(ch);
			if (w <= 0) continue;
			if (cx + w > x + maxLen || cx >= safeW) break;
			setCell(cx, y, ch, style);
			cx += w;
		}
	};

	const hasOutgoing = new Set<string>();
	const edgeList: Array<{ from: GraphNodeBox; to: GraphNodeBox }> = [];
	for (const box of boxes) {
		for (const depId of box.dependsOn) {
			const from = boxById.get(depId);
			if (from) {
				hasOutgoing.add(from.id);
				edgeList.push({ from, to: box });
			}
		}
	}

	const wireStyle = PALETTE.border;
	const activeWireStyle = PALETTE.accent;

	for (const { from, to } of edgeList) {
		const isHighlighted = from.id === options.selectedNodeId || to.id === options.selectedNodeId;
		const st = isHighlighted ? activeWireStyle : wireStyle;
		const busY = from.y + BOX_H;
		const arrowY = to.y - 1;

		if (to.layer === from.layer + 1) {
			if (from.centerX === to.centerX) {
				addWire(from.centerX, busY, DIR_UP | DIR_DOWN, st);
				setCell(to.centerX, arrowY, "▼", st);
			} else {
				const minX = Math.min(from.centerX, to.centerX);
				const maxX = Math.max(from.centerX, to.centerX);
				addWire(from.centerX, busY, DIR_UP | (to.centerX > from.centerX ? DIR_RIGHT : DIR_LEFT), st);
				for (let x = minX + 1; x < maxX; x++) {
					addWire(x, busY, DIR_LEFT | DIR_RIGHT, st);
				}
				addWire(to.centerX, busY, DIR_DOWN | (from.centerX < to.centerX ? DIR_LEFT : DIR_RIGHT), st);
				setCell(to.centerX, arrowY, "▼", st);
			}
		} else if (to.layer > from.layer + 1) {
			const railX = Math.max(0, Math.min(safeW - 1, to.centerX));
			addWire(from.centerX, busY, DIR_UP | (railX > from.centerX ? DIR_RIGHT : railX < from.centerX ? DIR_LEFT : DIR_DOWN), st);
			if (railX !== from.centerX) {
				const minX = Math.min(from.centerX, railX);
				const maxX = Math.max(from.centerX, railX);
				for (let x = minX + 1; x < maxX; x++) {
					addWire(x, busY, DIR_LEFT | DIR_RIGHT, st);
				}
				addWire(railX, busY, DIR_DOWN | (from.centerX < railX ? DIR_LEFT : DIR_RIGHT), st);
			}
			for (let y = busY + 1; y < arrowY; y++) {
				const c = grid[y]![railX]!;
				if (c.ch === " " || c.wireMask !== undefined) {
					addWire(railX, y, DIR_UP | DIR_DOWN, st);
				}
			}
			setCell(to.centerX, arrowY, "▼", st);
		}
	}

	// Group loopback rails by target so multiple loops back to the same ancestor share one clean rail
	const railByTarget = new Map<string, number>();
	let nextRailIdx = 0;
	const maxBoxRight = boxes.reduce((m, b) => Math.max(m, b.x + b.width), 0);

	for (const loop of loopEdges) {
		const from = boxById.get(loop.fromId);
		const to = boxById.get(loop.toId);
		if (!from || !to) continue;
		const isSel = from.id === options.selectedNodeId || to.id === options.selectedNodeId;
		const lStyle = isSel ? PALETTE.accent + PALETTE.bold : PALETTE.accent;

		let railIdx = railByTarget.get(loop.toId);
		if (railIdx === undefined) {
			railIdx = nextRailIdx++;
			railByTarget.set(loop.toId, railIdx);
		}
		const railX = Math.min(safeW - 5, maxBoxRight + 2 + railIdx * 5);
		const fromY = from.y + 1;
		const toY = to.y + 1;
		if (railX > from.x + from.width && railX < safeW) {
			for (let x = from.x + from.width; x < railX; x++) {
				addWire(x, fromY, DIR_LEFT | DIR_RIGHT, lStyle);
			}
			addWire(railX, fromY, DIR_LEFT | (fromY > toY ? DIR_UP : DIR_DOWN), lStyle);
			const topY = Math.min(fromY, toY);
			const botY = Math.max(fromY, toY);
			for (let y = topY + 1; y < botY; y++) {
				addWire(railX, y, DIR_UP | DIR_DOWN, lStyle);
			}
			addWire(railX, toY, DIR_LEFT | (fromY > toY ? DIR_DOWN : DIR_UP), lStyle);
			for (let x = to.x + to.width + 1; x < railX; x++) {
				addWire(x, toY, DIR_LEFT | DIR_RIGHT, lStyle);
			}
			if (to.x + to.width < railX) {
				setCell(to.x + to.width, toY, "◄", lStyle);
			}
			const label = "↺" + loop.rounds + "x";
			if (railX + 2 + label.length <= safeW) {
				writeText(railX + 2, fromY, label, safeW - (railX + 2), lStyle);
			}
		}
	}

	for (const box of boxes) {
		const isSelected = box.id === options.selectedNodeId;
		const { glyph, color } = statusMeta(box.status);
		const borderStyle = isSelected
			? options.focused !== false
				? PALETTE.accent + PALETTE.bold
				: PALETTE.accent
			: box.status === "running"
				? PALETTE.accent + PALETTE.bold
				: box.status === "completed"
					? PALETTE.success
					: box.status === "failed"
						? PALETTE.danger
						: PALETTE.border;

		const innerW = Math.max(1, box.width - 2);
		const x0 = box.x;
		const x1 = box.x + box.width - 1;
		const y0 = box.y;
		const y1 = box.y + 1;
		const y2 = box.y + 2;

		setCell(x0, y0, isSelected ? "┏" : "╭", borderStyle);
		setCell(x1, y0, isSelected ? "┓" : "╮", borderStyle);
		for (let x = x0 + 1; x < x1; x++) {
			setCell(x, y0, isSelected ? "━" : "─", borderStyle);
		}
		const titleRaw = " " + glyph + " " + cleanText(box.id) + " ";
		const titleFit = truncateToWidth(titleRaw, innerW, "…");
		const titleStyle = isSelected ? PALETTE.accent + PALETTE.bold : color + PALETTE.bold;
		writeText(x0 + 1, y0, titleFit, innerW, titleStyle);

		setCell(x0, y1, isSelected ? "┃" : "│", borderStyle);
		setCell(x1, y1, isSelected ? "┃" : "│", borderStyle);
		for (let x = x0 + 1; x < x1; x++) setCell(x, y1, " ", "");

		let subText = "";
		let subStyle = PALETTE.inkMuted;
		if (box.command) {
			subText = "$ " + cleanText(box.command);
			subStyle = PALETTE.accent;
		} else if (box.preset) {
			subText = "@" + cleanText(box.preset);
			subStyle = PALETTE.magenta + PALETTE.bold;
		} else {
			subText = cleanText(box.name && box.name !== box.id ? box.name : "session default");
			subStyle = PALETTE.inkMuted;
		}
		const padInner = Math.max(1, innerW - 2);
		writeText(x0 + 2, y1, subText, padInner, subStyle);

		setCell(x0, y2, isSelected ? "┗" : "╰", borderStyle);
		setCell(x1, y2, isSelected ? "┛" : "╯", borderStyle);
		for (let x = x0 + 1; x < x1; x++) {
			setCell(x, y2, isSelected ? "━" : "─", borderStyle);
		}
		if (hasOutgoing.has(box.id)) {
			setCell(box.centerX, y2, isSelected ? "┳" : "┬", borderStyle);
		}
	}

	let scrollY = 0;
	if (totalH > safeH) {
		const selBox = options.selectedNodeId ? boxById.get(options.selectedNodeId) : undefined;
		if (selBox) {
			const idealTop = selBox.y - Math.floor((safeH - BOX_H) / 2);
			scrollY = Math.max(0, Math.min(totalH - safeH, idealTop));
		}
	}

	const lines: string[] = [];
	const endY = Math.min(totalH, scrollY + safeH);
	for (let y = scrollY; y < endY; y++) {
		const row = grid[y]!;
		let out = "";
		let activeStyle = "";
		for (let x = 0; x < safeW; x++) {
			const cell = row[x]!;
			if (cell.style !== activeStyle) {
				if (activeStyle) out += PALETTE.reset;
				if (cell.style) out += cell.style;
				activeStyle = cell.style;
			}
			out += cell.ch;
		}
		if (activeStyle) out += PALETTE.reset;
		lines.push(padRight(truncateToWidth(cleanText(out), safeW, ""), safeW));
	}

	const hitBoxes: GraphHitBox[] = [];
	for (const box of boxes) {
		const visTop = Math.max(box.y, scrollY);
		const visBot = Math.min(box.y + box.height, scrollY + safeH);
		if (visBot > visTop) {
			hitBoxes.push({
				nodeId: box.id,
				x: xOffset + box.x,
				y: yOffset + (visTop - scrollY),
				width: box.width,
				height: visBot - visTop,
			});
		}
	}

	return { lines, hitBoxes, boxes, totalHeight: totalH, scrollY };
}

export function renderRunGraph(
	run: WorkflowRunState,
	options: Omit<WorkflowGraphOptions, "nodeStates">,
): WorkflowGraphRenderResult {
	const nodes: WorkflowNodeDef[] = run.nodeOrder
		.map((id) => run.nodes[id])
		.filter((n): n is WorkflowNodeState => Boolean(n))
		.map((n) => ({
			id: n.id,
			name: n.name,
			role: n.role,
			preset: n.preset,
			dependsOn: [...n.dependsOn],
			metadata: n.metadata,
		}));
	return renderWorkflowGraph(nodes, {
		...options,
		nodeStates: run.nodes,
	});
}
