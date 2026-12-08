import { describe, expect, it } from "vitest";
import { angleDelta, facingAngle, matchQueryToNodes, resolveNodeIds, resolveWikiFocus } from "./wikiFocus";
import { SynapseScheduler } from "./synapseBolts";
import { pickLabelNodes } from "./labelOverlay";
import { wikiFocusFromCall } from "../useWikiFocusRequest";
import type { VoiceMemoryGraph } from "../voiceMemoryGraph";

const node = (id: string, title: string, extra: Partial<VoiceMemoryGraph["nodes"][number]> = {}) => ({
  id, title, status: "approved", tags: [] as string[], degree: 1, x: 0, y: 0, z: 0, hop: 1, phase: 0, ...extra,
});
const graph = {
  nodes: [
    node("index.md", "index"),
    node("howto/build-ablauf.md", "build-ablauf", { tags: ["release"] }),
    node("netzwerk/tailscale.md", "tailscale"),
    node("howto", "howto", { kind: "folder" as const }),
  ],
} as unknown as VoiceMemoryGraph;

describe("resolveNodeIds", () => {
  it("matches exact paths, chunk suffixes, backslashes and bare stems", () => {
    expect(resolveNodeIds(graph, ["netzwerk\\tailscale.md#chunk-2", "build-ablauf", "missing.md"])).toEqual([2, 1]);
  });
});

describe("matchQueryToNodes", () => {
  it("ranks notes by token overlap with title, path and tags", () => {
    expect(matchQueryToNodes(graph, "Wie läuft der Release-Build?")[0]).toBe(1);
    expect(matchQueryToNodes(graph, "tailscale zugriff")).toEqual([2]);
    expect(matchQueryToNodes(graph, "und die")).toEqual([]);
  });
});

describe("resolveWikiFocus", () => {
  it("prefers reported ids and falls back to the query", () => {
    expect(resolveWikiFocus(graph, { phase: "found", ids: ["netzwerk/tailscale.md"], query: "build" })).toEqual({ phase: "found", indices: [2] });
    expect(resolveWikiFocus(graph, { phase: "searching", ids: ["nope.md"], query: "build" })?.indices[0]).toBe(1);
    expect(resolveWikiFocus(graph, { phase: "searching", query: "xyz" })).toBeNull();
    expect(resolveWikiFocus(null, { phase: "searching", query: "build" })).toBeNull();
  });
});

describe("facingAngle", () => {
  it("rotates a node onto the +z axis toward the camera", () => {
    for (const [x, z] of [[1, 0], [-0.5, 0.5], [0.3, -1], [0, -1]] as const) {
      const theta = facingAngle(x, z);
      const rx = x * Math.cos(theta) + z * Math.sin(theta);
      const rz = -x * Math.sin(theta) + z * Math.cos(theta);
      expect(Math.abs(rx)).toBeLessThan(1e-9);
      expect(rz).toBeGreaterThan(0);
    }
  });
  it("angleDelta takes the short way round", () => {
    expect(angleDelta(3, -3)).toBeCloseTo(2 * Math.PI - 6);
    expect(angleDelta(0, Math.PI / 2)).toBeCloseTo(Math.PI / 2);
  });
});

describe("SynapseScheduler.strike", () => {
  it("fires a bolt that ends at the target node", () => {
    const g = { edges: [{ source: 0, target: 1, direct: true }], incident: [[0], [0], []], rootIndex: 0 };
    const scheduler = new SynapseScheduler(g, () => 0.5, 10);
    scheduler.strike(1, 1000);
    expect(scheduler.discharges[0]).toMatchObject({ from: 0, to: 1, kind: "bolt" });
    scheduler.strike(2, 1000); // unlinked: just glows
    expect(scheduler.flash[2]).toBe(1);
  });
});

describe("pickLabelNodes pinned", () => {
  it("labels pinned nodes even when labels are switched off", () => {
    const projected = graph.nodes.map((_, index) => ({ index, x: 100 + index * 200, y: 300, depth: 0.3 }));
    expect(pickLabelNodes(projected, graph, { mode: "none", width: 1200, height: 800, avoid: null, pinned: [2] })).toEqual([2]);
  });
});

describe("wikiFocusFromCall", () => {
  const base = { id: "1", toolName: "wiki", timestamp: new Date().toISOString() };
  it("searches by query while running and uses matchedFiles when done", () => {
    expect(wikiFocusFromCall({ ...base, status: "executing", input: { action: "search", query: "build" } })).toEqual({ phase: "searching", query: "build", ids: [] });
    expect(wikiFocusFromCall({ ...base, status: "completed", input: { query: "build" }, result: { success: true, data: { matchedFiles: ["a.md", "b.md"] } } }))
      .toEqual({ phase: "found", ids: ["a.md", "b.md"], query: "build" });
  });
  it("ignores failures and other tools", () => {
    expect(wikiFocusFromCall({ ...base, status: "failed", input: { query: "x" } })).toBeNull();
    expect(wikiFocusFromCall({ ...base, toolName: "shell", status: "executing", input: { query: "x" } })).toBeNull();
  });
});
