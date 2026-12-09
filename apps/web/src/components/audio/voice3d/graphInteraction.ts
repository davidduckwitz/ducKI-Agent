import type { VoiceBackdropColorMode, VoiceBackdropSpeed } from "../../../hooks/useVoiceSettings";
import type { VoiceMemoryGraph } from "../voiceMemoryGraph";
import type { ProjectedNode } from "./memoryBackdrop";
import { matchQueryToNodes } from "./wikiFocus";

/** Free-spin multipliers for the backdrop speed setting. */
export const SPEED_FACTOR: Record<VoiceBackdropSpeed, number> = { pause: 0, slow: 0.4, normal: 1, fast: 2.8 };

export const ZOOM_MIN = 0.45;
export const ZOOM_MAX = 2.4;
export const PITCH_MIN = -0.55;
export const PITCH_MAX = 0.95;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Folder path of a node: "folder:a/b" -> "a/b", "a/b/note.md" -> "a/b", root notes -> "". */
export function folderOf(id: string): string {
  if (id.startsWith("folder:")) return id.slice(7);
  const normalized = id.replace(/\\/g, "/");
  const slash = normalized.lastIndexOf("/");
  return slash < 0 ? "" : normalized.slice(0, slash);
}

/** Top-level folder, used for the "by folder" colouring. */
export function topFolderOf(id: string): string {
  return folderOf(id).split("/")[0] ?? "";
}

/** Direct neighbours of a node (any link direction), without the node itself. */
export function neighborsOf(graph: Pick<VoiceMemoryGraph, "edges" | "incident">, index: number): number[] {
  const out = new Set<number>();
  for (const edgeIndex of graph.incident[index] ?? []) {
    const edge = graph.edges[edgeIndex];
    if (!edge) continue;
    const other = edge.source === index ? edge.target : edge.source;
    if (other !== index) out.add(other);
  }
  return [...out];
}

/** Notes (not folders) inside a folder node's path, sub-folders included. */
export function notesInFolder(graph: Pick<VoiceMemoryGraph, "nodes">, folderIndex: number): number[] {
  const folder = graph.nodes[folderIndex];
  if (!folder || folder.kind !== "folder") return [];
  const path = folderOf(folder.id).toLowerCase();
  const out: number[] = [];
  graph.nodes.forEach((node, index) => {
    if (node.kind === "folder") return;
    const own = folderOf(node.id).toLowerCase();
    if (own === path || own.startsWith(`${path}/`)) out.push(index);
  });
  return out;
}

export interface PickTarget { index: number; via: "node" | "label" }

/**
 * Node under a screen point: the label boxes win (they are big and readable), then the
 * nearest node within `radius` css px, front nodes preferred over ones behind the centre.
 */
export function pickNode(
  projected: ProjectedNode[],
  x: number,
  y: number,
  options: { radius?: number; labels?: Array<{ index: number; rect: { left: number; top: number; right: number; bottom: number } }> } = {},
): PickTarget | null {
  for (const label of options.labels ?? []) {
    const r = label.rect;
    if (x >= r.left - 4 && x <= r.right + 4 && y >= r.top - 3 && y <= r.bottom + 3) return { index: label.index, via: "label" };
  }
  const radius = options.radius ?? 16;
  let best: ProjectedNode | null = null;
  let bestScore = Infinity;
  for (const point of projected) {
    if (point.depth > 0.9) continue;
    const distance = Math.hypot(point.x - x, point.y - y);
    if (distance > radius) continue;
    // Depth breaks near-ties: a front node a few px further away still wins.
    const score = distance + point.depth * 8;
    if (score < bestScore) { bestScore = score; best = point; }
  }
  return best ? { index: best.index, via: "node" } : null;
}

export interface GraphFilter {
  status?: string;
  tag?: string;
}

/** Indices passing the filter, or null when no filter is active (= everything visible). */
export function filterNodes(graph: Pick<VoiceMemoryGraph, "nodes" | "rootIndex">, filter: GraphFilter): Set<number> | null {
  const status = filter.status?.trim();
  const tag = filter.tag?.trim().toLowerCase();
  if (!status && !tag) return null;
  const out = new Set<number>();
  graph.nodes.forEach((node, index) => {
    if (index === graph.rootIndex) { out.add(index); return; }
    if (node.kind === "folder") return;
    if (status && node.status !== status) return;
    if (tag && !node.tags.some((t) => t.toLowerCase() === tag)) return;
    out.add(index);
  });
  return out;
}

/** All tags of the graph, most used first, for the filter menu. */
export function collectTags(graph: Pick<VoiceMemoryGraph, "nodes"> | null): Array<{ tag: string; count: number }> {
  if (!graph) return [];
  const counts = new Map<string, number>();
  for (const node of graph.nodes) for (const tag of node.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  return [...counts].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

/** Notes for the graph search box: best title/path/tag matches, folders last. */
export function searchNodes(graph: Pick<VoiceMemoryGraph, "nodes"> | null, query: string, limit = 6): number[] {
  if (!graph || !query.trim()) return [];
  const exact = query.trim().toLowerCase();
  const direct: number[] = [];
  graph.nodes.forEach((node, index) => {
    if (node.title.toLowerCase().includes(exact) || node.id.toLowerCase().includes(exact)) direct.push(index);
  });
  // Notes before folders, title hits before path-only hits, title prefix first, shorter first.
  const rank = (index: number) => {
    const node = graph.nodes[index]!, title = node.title.toLowerCase();
    return (node.kind === "folder" ? 4 : 0) + (title.startsWith(exact) ? 0 : title.includes(exact) ? 1 : 2);
  };
  direct.sort((a, b) => rank(a) - rank(b) || graph.nodes[a]!.title.length - graph.nodes[b]!.title.length);
  const fuzzy = matchQueryToNodes(graph, query, limit);
  return [...new Set([...direct, ...fuzzy])].slice(0, limit);
}

const STATUS_COLOR: Record<string, string> = {
  approved: "#34d399",
  candidate: "#fbbf24",
  rejected: "#f87171",
  error: "#f87171",
  folder: "#a78bfa",
};
export const ROOT_COLOR = "#fcd34d";
const NOTE_COLOR = "#60a5fa";
const FOLDER_PALETTE = ["#60a5fa", "#f472b6", "#34d399", "#fbbf24", "#a78bfa", "#22d3ee", "#fb923c", "#a3e635", "#e879f9", "#f87171"];

function hashString(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/** Hex colour mix, t = 0 -> a, 1 -> b. */
function mixHex(a: string, b: string, t: number): string {
  const pa = parseInt(a.slice(1), 16), pb = parseInt(b.slice(1), 16);
  const channel = (shift: number) => Math.round(((pa >> shift) & 255) * (1 - t) + ((pb >> shift) & 255) * t);
  return `#${((channel(16) << 16) | (channel(8) << 8) | channel(0)).toString(16).padStart(6, "0")}`;
}

/** Days since the note changed, or null without a date. */
export function ageInDays(updatedAt: string | undefined, now = Date.now()): number | null {
  if (!updatedAt) return null;
  const ts = Date.parse(updatedAt);
  return Number.isFinite(ts) ? Math.max(0, (now - ts) / 86_400_000) : null;
}

/** Node colour for the chosen colouring; the root keeps its gold in every mode. */
export function nodeColor(graph: Pick<VoiceMemoryGraph, "nodes" | "rootIndex">, index: number, mode: VoiceBackdropColorMode, now = Date.now()): string {
  const node = graph.nodes[index]!;
  if (index === graph.rootIndex) return ROOT_COLOR;
  if (mode === "folder") {
    const top = topFolderOf(node.id);
    return top ? FOLDER_PALETTE[hashString(top.toLowerCase()) % FOLDER_PALETTE.length]! : "#e2e8f0";
  }
  if (mode === "age") {
    if (node.kind === "folder") return "#64748b";
    const days = ageInDays(node.updatedAt, now);
    if (days === null) return "#64748b";
    // Fresh = bright cyan, a week = blue, a quarter year and older = dim slate violet.
    if (days <= 7) return mixHex("#67e8f9", "#3b82f6", days / 7);
    return mixHex("#3b82f6", "#475569", Math.min(1, (days - 7) / 83));
  }
  return STATUS_COLOR[node.kind === "folder" ? "folder" : node.status] ?? NOTE_COLOR;
}

/** Legend rows for the current colouring (shown in the control bar). */
export function colorLegend(graph: Pick<VoiceMemoryGraph, "nodes"> | null, mode: VoiceBackdropColorMode): Array<{ color: string; label: string }> {
  if (mode === "status") {
    return [
      { color: STATUS_COLOR.approved!, label: "freigegeben" },
      { color: STATUS_COLOR.candidate!, label: "Kandidat" },
      { color: STATUS_COLOR.rejected!, label: "abgelehnt" },
      { color: STATUS_COLOR.folder!, label: "Ordner" },
    ];
  }
  if (mode === "age") {
    return [
      { color: "#67e8f9", label: "heute" },
      { color: "#3b82f6", label: "1 Woche" },
      { color: "#475569", label: "≥ 3 Monate" },
    ];
  }
  const folders = new Map<string, number>();
  for (const node of graph?.nodes ?? []) {
    const top = topFolderOf(node.id);
    if (top) folders.set(top, (folders.get(top) ?? 0) + 1);
  }
  return [...folders].sort((a, b) => b[1] - a[1]).slice(0, 6)
    .map(([folder]) => ({ color: FOLDER_PALETTE[hashString(folder.toLowerCase()) % FOLDER_PALETTE.length]!, label: folder }));
}

/** German relative age for the info card. */
export function formatAge(updatedAt: string | undefined, now = Date.now()): string | null {
  const days = ageInDays(updatedAt, now);
  if (days === null) return null;
  if (days < 1 / 24) return "gerade eben";
  if (days < 1) return `vor ${Math.round(days * 24)} Std.`;
  if (days < 2) return "gestern";
  if (days < 30) return `vor ${Math.round(days)} Tagen`;
  if (days < 365) return `vor ${Math.round(days / 30)} Mon.`;
  return `vor ${Math.round(days / 365)} J.`;
}

/**
 * Drag/zoom/inertia state of the user's view on the graph. Pure numbers so it can be
 * unit tested; the backdrop reads `yawOffset`, `pitch`, `zoom` each frame.
 */
export class OrbitControl {
  /** Extra yaw on top of the free spin, radians. */
  yawVelocity = 0;
  pitch = 0;
  zoom = 1;
  zoomTarget = 1;
  /** ms timestamp of the last user input - the agent's wiki focus waits while recent. */
  lastInput = -Infinity;
  dragging = false;

  /** Pointer moved by (dx, dy) css px during a drag. Returns the yaw step to apply now. */
  drag(dx: number, dy: number, dtMs: number, now: number, viewHeight: number): number {
    const perPixel = (Math.PI * 1.2) / Math.max(300, viewHeight);
    const yaw = dx * perPixel;
    this.pitch = clamp(this.pitch + dy * perPixel * 0.7, PITCH_MIN, PITCH_MAX);
    // Velocity for the release fling, smoothed over the last few moves.
    const instant = dtMs > 0 ? yaw / (dtMs / 1000) : 0;
    this.yawVelocity = this.yawVelocity * 0.6 + instant * 0.4;
    this.lastInput = now;
    return yaw;
  }

  /** Wheel/pinch zoom by a factor (> 1 zooms in). */
  zoomBy(factor: number, now: number): void {
    this.zoomTarget = clamp(this.zoomTarget * factor, ZOOM_MIN, ZOOM_MAX);
    this.lastInput = now;
  }

  setZoom(value: number, now: number): void {
    this.zoomTarget = clamp(value, ZOOM_MIN, ZOOM_MAX);
    this.lastInput = now;
  }

  reset(now: number): void {
    this.pitch = 0;
    this.zoomTarget = 1;
    this.yawVelocity = 0;
    this.lastInput = now - 60_000;
  }

  /** Advances inertia and zoom easing; returns the yaw to add this frame. */
  step(dtSeconds: number, reduced: boolean): number {
    this.zoom = reduced ? this.zoomTarget : this.zoom + (this.zoomTarget - this.zoom) * (1 - Math.exp(-dtSeconds * 10));
    if (this.dragging || reduced) {
      if (reduced) this.yawVelocity = 0;
      return 0;
    }
    const yaw = this.yawVelocity * dtSeconds;
    this.yawVelocity *= Math.exp(-dtSeconds * 2.6);
    if (Math.abs(this.yawVelocity) < 0.002) this.yawVelocity = 0;
    return yaw;
  }

  /** The user touched the view within `ms`. */
  recentlyUsed(now: number, ms = 6000): boolean {
    return this.dragging || now - this.lastInput < ms;
  }
}
