import type { VoiceMemoryGraph } from "../voiceMemoryGraph";

/**
 * What the agent is doing in the wiki right now, as the voice backdrop should show it:
 * "searching" turns toward the best local guess and pulses it, "found" turns to the
 * top hit and lights up every hit.
 */
export interface WikiFocusRequest {
  phase: "searching" | "found";
  /** Source-file ids (e.g. "howto/build.md") the tool reported, best first. */
  ids?: string[];
  /** Free-text query, matched against note titles while no ids are known. */
  query?: string;
}

export interface ResolvedWikiFocus {
  phase: "searching" | "found";
  /** Node indices, best first; the first one is turned to face the camera. */
  indices: number[];
}

function normalizeId(id: string): string {
  return id.replace(/\\/g, "/").replace(/#chunk-\d+$/, "").replace(/^\.?\//, "").toLowerCase();
}

function stem(id: string): string {
  const base = normalizeId(id).split("/").pop() ?? "";
  return base.replace(/\.[a-z0-9]+$/, "");
}

const STOP_WORDS = new Set(["der", "die", "das", "und", "oder", "the", "and", "for", "mit", "von", "zum", "zur", "ein", "eine", "wie", "was", "ist", "md"]);

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token));
}

/** Indices of graph nodes for reported source files (exact path, then file stem). */
export function resolveNodeIds(graph: Pick<VoiceMemoryGraph, "nodes">, ids: string[]): number[] {
  const byId = new Map<string, number>();
  const byStem = new Map<string, number>();
  graph.nodes.forEach((node, index) => {
    byId.set(normalizeId(node.id), index);
    const s = stem(node.id);
    if (s && !byStem.has(s)) byStem.set(s, index);
  });
  const out: number[] = [];
  for (const id of ids) {
    const index = byId.get(normalizeId(id)) ?? byStem.get(stem(id));
    if (index !== undefined && !out.includes(index)) out.push(index);
  }
  return out;
}

/**
 * Best local guesses for a query before the tool answers: token overlap with title,
 * path and tags. Folders score lower than notes so the turn lands on content.
 */
export function matchQueryToNodes(graph: Pick<VoiceMemoryGraph, "nodes">, query: string, limit = 5): number[] {
  const queryTokens = tokenize(query);
  if (queryTokens.length === 0) return [];
  const scored: Array<{ index: number; score: number }> = [];
  graph.nodes.forEach((node, index) => {
    const haystack = new Set([...tokenize(node.title), ...tokenize(node.id), ...node.tags.flatMap(tokenize)]);
    let score = 0;
    for (const token of queryTokens) {
      if (haystack.has(token)) score += 2;
      else if ([...haystack].some((word) => word.startsWith(token) || token.startsWith(word))) score += 1;
    }
    if (score === 0) return;
    if (node.kind === "folder") score -= 0.5;
    scored.push({ index, score: score / queryTokens.length });
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, limit).map((entry) => entry.index);
}

export function resolveWikiFocus(graph: Pick<VoiceMemoryGraph, "nodes"> | null, request: WikiFocusRequest | null): ResolvedWikiFocus | null {
  if (!graph || !request) return null;
  let indices = request.ids?.length ? resolveNodeIds(graph, request.ids) : [];
  if (indices.length === 0 && request.query) indices = matchQueryToNodes(graph, request.query);
  if (indices.length === 0) return null;
  return { phase: request.phase, indices: indices.slice(0, 10) };
}

/**
 * Spin angle (rotation about y) that brings a node at (x, z) to the front, i.e. onto the
 * +z axis facing the camera: x·cosθ + z·sinθ = 0 with the rotated z positive.
 */
export function facingAngle(x: number, z: number): number {
  return Math.atan2(-x, z);
}

/** Shortest signed difference from `from` to `to`, in (-π, π]. */
export function angleDelta(from: number, to: number): number {
  const twoPi = Math.PI * 2;
  let delta = (to - from) % twoPi;
  if (delta > Math.PI) delta -= twoPi;
  if (delta <= -Math.PI) delta += twoPi;
  return delta;
}
