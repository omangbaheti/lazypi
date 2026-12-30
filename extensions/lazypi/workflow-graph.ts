import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { PALETTE, paint, sanitizeTerminalLine, stripForcedBg } from "./ansi.ts";
import { getGlyphs } from "./terminal.ts";
import { fitCell } from "./ui-kit.ts";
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

const cleanText = (text: string): string => stripForcedBg(sanitizeTerminalLine(text));

const DIR_UP = 1;
const DIR_DOWN = 2;
const DIR_LEFT = 4;
const DIR_RIGHT = 8;
const BOX_H = 3;
const WIRE_BAND_H = 2;
const LANE_GAP = 2;

const MASK_CHARS: Record<number, string> = {
	[DIR_UP]: "│",
	[DIR_DOWN]: "│",
	[DIR_UP | DIR_DOWN]: "│",
	[DIR_LEFT]: "─",
	[DIR_RIGHT]: "─",
	[DIR_LEFT | DIR_RIGHT]: "─",
	[DIR_DOWN | DIR_RIGHT]: "╭",
	[DIR_DOWN | DIR_LEFT]: "╮",
	[DIR_UP | DIR_RIGHT]: "╰",
	[DIR_UP | DIR_LEFT]: "╯",
	[DIR_UP | DIR_DOWN | DIR_RIGHT]: "├",
	[DIR_UP | DIR_DOWN | DIR_LEFT]: "┤",
	[DIR_LEFT | DIR_RIGHT | DIR_DOWN]: "┬",
	[DIR_LEFT | DIR_RIGHT | DIR_UP]: "┴",
	[DIR_UP | DIR_DOWN | DIR_LEFT | DIR_RIGHT]: "┼",
};

function statusMeta(status?: WorkflowNodeStatus): { glyph: string; color: string } {
	const g = getGlyphs();
	const table: Record<string, { glyph: string; color: string }> = {
		completed: { glyph: g.check, color: PALETTE.success },
		failed: { glyph: g.cross, color: PALETTE.danger },
		running: { glyph: g.play, color: PALETTE.accent },
		skipped: { glyph: "-", color: PALETTE.inkMuted },
		cancelled: { glyph: "x", color: PALETTE.danger },
		pending: { glyph: g.diamond, color: PALETTE.inkMuted },
	};
	return (status && table[status]) || { glyph: g.diamond, color: PALETTE.info };
}

function makeBox(
	n: WorkflowNodeDef,
	nodeStates: Record<string, WorkflowNodeState> | undefined,
	layer: number,
	lane: number,
	x: number,
	y: number,
	width: number,
	height: number,
): GraphNodeBox {
	return {
		id: n.id,
		name: n.name,
		role: n.role,
		preset: n.preset,
		command: typeof n.metadata?.command === "string" ? n.metadata.command : undefined,
		status: nodeStates?.[n.id]?.status,
		dependsOn: [...n.dependsOn],
		retryTargetNodeId: n.retryTargetNodeId,
		maxLoopRounds: n.maxLoopRounds,
		layer,
		lane,
		x,
		y,
		width,
		height,
		centerX: x + Math.floor(width / 2),
	};
}

export function computeGraphLayers(nodes: readonly WorkflowNodeDef[]): WorkflowNodeDef[][] {
	if (nodes.length === 0) return [];
	const def: WorkflowDefinition = { id: "_layout", name: "_layout", topology: "custom", nodes: [...nodes] };
	const dag = validateWorkflowDag(def);
	const byId = new Map(nodes.map((n) => [n.id, n]));
	const order = dag.valid ? dag.topologicalOrder : nodes.map((n) => n.id);
	const depthById = new Map<string, number>();
	const layers: WorkflowNodeDef[][] = [];
	for (const id of order) {
		const n = byId.get(id);
		if (!n) continue;
		const d = n.dependsOn.reduce((m, dep) => Math.max(m, (depthById.get(dep) ?? -1) + 1), 0);
		depthById.set(id, d);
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
	let curLayer = -1;
	let curLane = 0;
	for (let l = 0; l < layers.length; l++) {
		const idx = layers[l]!.findIndex((n) => n.id === currentNodeId);
		if (idx >= 0) {
			curLayer = l;
			curLane = idx;
			break;
		}
	}
	if (curLayer < 0) return layers[0]![0]?.id;
	const layer = layers[curLayer]!;
	if (direction === "left") return curLane > 0 ? layer[curLane - 1]!.id : currentNodeId;
	if (direction === "right") return curLane < layer.length - 1 ? layer[curLane + 1]!.id : currentNodeId;
	if (direction === "up" && curLayer === 0) return undefined;
	if (direction === "down" && curLayer >= layers.length - 1) return currentNodeId;
	const targetLayer = layers[direction === "up" ? curLayer - 1 : curLayer + 1]!;
	const ratio = layer.length > 1 ? curLane / (layer.length - 1) : 0.5;
	return targetLayer[Math.round(ratio * Math.max(0, targetLayer.length - 1))]!.id;
}

interface GridCell {
	ch: string;
	style: string;
	wireMask?: number;
}

class CharGrid {
	readonly width: number;
	readonly height: number;
	readonly cells: GridCell[][];
	constructor(width: number, height: number) {
		this.width = width;
		this.height = height;
		this.cells = Array.from({ length: height }, () =>
			Array.from({ length: width }, () => ({ ch: " ", style: "" })),
		);
	}
	set(x: number, y: number, ch: string, style: string): void {
		if (y >= 0 && y < this.height && x >= 0 && x < this.width) this.cells[y]![x] = { ch, style };
	}
	wire(x: number, y: number, dirBit: number, style: string): void {
		if (y < 0 || y >= this.height || x < 0 || x >= this.width) return;
		const nextMask = (this.cells[y]![x]!.wireMask ?? 0) | dirBit;
		this.cells[y]![x] = { ch: MASK_CHARS[nextMask] ?? " ", style, wireMask: nextMask };
	}
	hline(x0: number, x1: number, y: number, style: string): void {
		for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x++) this.wire(x, y, DIR_LEFT | DIR_RIGHT, style);
	}
	vline(x: number, y0: number, y1: number, style: string): void {
		for (let y = Math.min(y0, y1); y <= Math.max(y0, y1); y++) this.wire(x, y, DIR_UP | DIR_DOWN, style);
	}
	text(x: number, y: number, raw: string, maxLen: number, style: string): void {
		if (y < 0 || y >= this.height || maxLen <= 0) return;
		const safe = truncateToWidth(cleanText(raw), maxLen, "…").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
		let cx = x;
		for (const ch of Array.from(safe)) {
			const w = visibleWidth(ch);
			if (w <= 0) continue;
			if (cx + w > x + maxLen || cx >= this.width) break;
			this.set(cx, y, ch, style);
			cx += w;
		}
	}
	sliceRows(scrollY: number, height: number): string[] {
		const lines: string[] = [];
		for (let y = scrollY; y < Math.min(this.height, scrollY + height); y++) {
			let out = "";
			let activeStyle = "";
			for (const cell of this.cells[y]!) {
				if (cell.style !== activeStyle) {
					if (activeStyle) out += PALETTE.reset;
					if (cell.style) out += cell.style;
					activeStyle = cell.style;
				}
				out += cell.ch;
			}
			if (activeStyle) out += PALETTE.reset;
			lines.push(fitCell(cleanText(out), this.width));
		}
		return lines;
	}
}

function renderCompactGraph(
	layers: WorkflowNodeDef[][],
	safeW: number,
	safeH: number,
	options: WorkflowGraphOptions,
	xOffset: number,
	yOffset: number,
): WorkflowGraphRenderResult {
	const lines: string[] = [];
	const hitBoxes: GraphHitBox[] = [];
	const boxes: GraphNodeBox[] = [];
	for (let l = 0; l < layers.length && lines.length < safeH; l++) {
		const rowNodes = layers[l]!;
		const rowY = yOffset + lines.length;
		let curX = 0;
		const parts = rowNodes.map((n, lane) => {
			const { glyph, color } = statusMeta(options.nodeStates?.[n.id]?.status);
			const id = cleanText(n.id);
			const w = Math.max(4, id.length + 4);
			hitBoxes.push({ nodeId: n.id, x: xOffset + curX, y: rowY, width: Math.min(w, Math.max(0, safeW - curX)), height: 1 });
			boxes.push(makeBox(n, options.nodeStates, l, lane, curX, lines.length, w, 1));
			curX += w + 1;
			const label = `[${glyph} ${id}]`;
			return n.id === options.selectedNodeId ? paint(label, PALETTE.accent, PALETTE.bold) : paint(label, color);
		});
		lines.push(fitCell(parts.join(" "), safeW));
	}
	return { lines, hitBoxes, boxes, totalHeight: lines.length, scrollY: 0 };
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
	if (safeW < 26 || safeH < 4) return renderCompactGraph(layers, safeW, safeH, options, xOffset, yOffset);

	const loopEdges = nodes
		.filter((n) => Boolean(n.retryTargetNodeId))
		.map((n) => ({ fromId: n.id, toId: n.retryTargetNodeId!, rounds: n.maxLoopRounds ?? 2 }));
	const loopGutterW = loopEdges.length > 0 ? Math.min(14, Math.max(6, Math.floor(safeW * 0.16))) : 0;
	const usableW = Math.max(18, safeW - loopGutterW - 2);
	const canvasCenterX = 1 + Math.floor(usableW / 2);

	const boxes: GraphNodeBox[] = [];
	const boxById = new Map<string, GraphNodeBox>();
	let curY = 0;
	for (let l = 0; l < layers.length; l++) {
		const rowNodes = layers[l]!;
		const count = rowNodes.length;
		let boxW = Math.max(11, Math.min(23, Math.floor((usableW - Math.max(0, count - 1) * LANE_GAP) / count)));
		if (boxW % 2 === 0 && boxW > 11) boxW -= 1;
		const startX = Math.max(1, canvasCenterX - Math.floor((count * boxW + Math.max(0, count - 1) * LANE_GAP) / 2));
		for (let lane = 0; lane < count; lane++) {
			const x = startX + lane * (boxW + LANE_GAP);
			if (x + 4 > safeW) continue;
			const box = makeBox(rowNodes[lane]!, options.nodeStates, l, lane, x, curY, Math.min(boxW, Math.max(6, safeW - loopGutterW - x)), BOX_H);
			boxes.push(box);
			boxById.set(box.id, box);
		}
		curY += BOX_H + (l < layers.length - 1 ? WIRE_BAND_H : 0);
	}

	const totalH = Math.max(1, curY);
	const grid = new CharGrid(safeW, totalH);
	const hasOutgoing = new Set<string>();
	for (const to of boxes) {
		for (const depId of to.dependsOn) {
			const from = boxById.get(depId);
			if (!from) continue;
			hasOutgoing.add(from.id);
			const st = from.id === options.selectedNodeId || to.id === options.selectedNodeId ? PALETTE.accent : PALETTE.border;
			const busY = from.y + BOX_H;
			const arrowY = to.y - 1;
			if (to.layer > from.layer) {
				const railX = Math.max(0, Math.min(safeW - 1, to.centerX));
				if (from.centerX === railX) {
					grid.wire(from.centerX, busY, DIR_UP | DIR_DOWN, st);
				} else {
					grid.wire(from.centerX, busY, DIR_UP | (railX > from.centerX ? DIR_RIGHT : DIR_LEFT), st);
					grid.hline(Math.min(from.centerX, railX) + 1, Math.max(from.centerX, railX) - 1, busY, st);
					grid.wire(railX, busY, DIR_DOWN | (from.centerX < railX ? DIR_LEFT : DIR_RIGHT), st);
				}
				if (to.layer > from.layer + 1) {
					for (let y = busY + 1; y < arrowY; y++) {
						const c = grid.cells[y]![railX]!;
						if (c.ch === " " || c.wireMask !== undefined) grid.wire(railX, y, DIR_UP | DIR_DOWN, st);
					}
				}
				grid.set(to.centerX, arrowY, "▼", st);
			}
		}
	}

	const railByTarget = new Map<string, number>();
	let nextRailIdx = 0;
	const maxBoxRight = boxes.reduce((m, b) => Math.max(m, b.x + b.width), 0);
	for (const loop of loopEdges) {
		const from = boxById.get(loop.fromId);
		const to = boxById.get(loop.toId);
		if (!from || !to) continue;
		const lStyle = from.id === options.selectedNodeId || to.id === options.selectedNodeId ? PALETTE.accent + PALETTE.bold : PALETTE.accent;
		let railIdx = railByTarget.get(loop.toId);
		if (railIdx === undefined) railByTarget.set(loop.toId, (railIdx = nextRailIdx++));
		const railX = Math.min(safeW - 5, maxBoxRight + 2 + railIdx * 5);
		const fromY = from.y + 1;
		const toY = to.y + 1;
		if (railX <= from.x + from.width || railX >= safeW) continue;
		grid.hline(from.x + from.width, railX - 1, fromY, lStyle);
		grid.wire(railX, fromY, DIR_LEFT | (fromY > toY ? DIR_UP : DIR_DOWN), lStyle);
		grid.vline(railX, Math.min(fromY, toY) + 1, Math.max(fromY, toY) - 1, lStyle);
		grid.wire(railX, toY, DIR_LEFT | (fromY > toY ? DIR_DOWN : DIR_UP), lStyle);
		grid.hline(to.x + to.width + 1, railX - 1, toY, lStyle);
		if (to.x + to.width < railX) grid.set(to.x + to.width, toY, "◄", lStyle);
		const label = `↺${loop.rounds}x`;
		if (railX + 2 + label.length <= safeW) grid.text(railX + 2, fromY, label, safeW - (railX + 2), lStyle);
	}

	for (const box of boxes) {
		const sel = box.id === options.selectedNodeId;
		const { glyph, color } = statusMeta(box.status);
		const borderStyle = sel
			? options.focused !== false ? PALETTE.accent + PALETTE.bold : PALETTE.accent
			: box.status === "running" ? PALETTE.accent + PALETTE.bold
			: box.status === "completed" ? PALETTE.success
			: box.status === "failed" ? PALETTE.danger
			: PALETTE.border;
		const [tl, tr, bl, br, h, v, tee] = sel ? ["┏", "┓", "┗", "┛", "━", "┃", "┳"] : ["╭", "╮", "╰", "╯", "─", "│", "┬"];
		const x0 = box.x;
		const x1 = box.x + box.width - 1;
		const innerW = Math.max(1, box.width - 2);
		grid.set(x0, box.y, tl, borderStyle);
		grid.set(x1, box.y, tr, borderStyle);
		grid.set(x0, box.y + 1, v, borderStyle);
		grid.set(x1, box.y + 1, v, borderStyle);
		grid.set(x0, box.y + 2, bl, borderStyle);
		grid.set(x1, box.y + 2, br, borderStyle);
		for (let x = x0 + 1; x < x1; x++) {
			grid.set(x, box.y, h, borderStyle);
			grid.set(x, box.y + 1, " ", "");
			grid.set(x, box.y + 2, h, borderStyle);
		}
		if (hasOutgoing.has(box.id)) grid.set(box.centerX, box.y + 2, tee, borderStyle);
		grid.text(x0 + 1, box.y, ` ${glyph} ${cleanText(box.id)} `, innerW, sel ? PALETTE.accent + PALETTE.bold : color + PALETTE.bold);
		const [sub, subStyle] = box.command
			? [`$ ${cleanText(box.command)}`, PALETTE.accent]
			: box.preset
				? [`@${cleanText(box.preset)}`, PALETTE.magenta + PALETTE.bold]
				: [cleanText(box.name && box.name !== box.id ? box.name : "session default"), PALETTE.inkMuted];
		grid.text(x0 + 2, box.y + 1, sub, Math.max(1, innerW - 2), subStyle);
	}

	const selBox = options.selectedNodeId ? boxById.get(options.selectedNodeId) : undefined;
	const scrollY = totalH > safeH && selBox ? Math.max(0, Math.min(totalH - safeH, selBox.y - Math.floor((safeH - BOX_H) / 2))) : 0;
	const hitBoxes: GraphHitBox[] = [];
	for (const box of boxes) {
		const visTop = Math.max(box.y, scrollY);
		const visBot = Math.min(box.y + box.height, scrollY + safeH);
		if (visBot > visTop) hitBoxes.push({ nodeId: box.id, x: xOffset + box.x, y: yOffset + (visTop - scrollY), width: box.width, height: visBot - visTop });
	}
	return { lines: grid.sliceRows(scrollY, safeH), hitBoxes, boxes, totalHeight: totalH, scrollY };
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
	return renderWorkflowGraph(nodes, { ...options, nodeStates: run.nodes });
}
