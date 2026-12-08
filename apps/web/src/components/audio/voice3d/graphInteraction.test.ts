import { describe, expect, it } from "vitest";
import {
  ageInDays, collectTags, colorLegend, filterNodes, folderOf, formatAge, neighborsOf, nodeColor,
  notesInFolder, OrbitControl, pickNode, searchNodes, ZOOM_MAX, ZOOM_MIN,
} from "./graphInteraction";
import type { VoiceMemoryGraph } from "../voiceMemoryGraph";

const node = (id: string, title: string, extra: Partial<VoiceMemoryGraph["nodes"][number]> = {}) => ({
  id, title, status: "approved", tags: [] as string[], degree: 1, x: 0, y: 0, z: 0, hop: 1, phase: 0, ...extra,
});
const graph = {
  nodes: [
    node("index.md", "index"),
    node("howto/build-ablauf.md", "build-ablauf", { tags: ["release", "build"], status: "candidate" }),
    node("howto/deep/tailscale.md", "tailscale", { tags: ["netz"] }),
    node("folder:howto", "howto", { kind: "folder" as const }),
    node("notes.md", "notes", { tags: ["release"] }),
  ],
  edges: [
    { source: 0, target: 1, direct: true },
    { source: 1, target: 2, direct: false },
    { source: 3, target: 1, direct: false },
  ],
  incident: [[0], [0, 1, 2], [1], [2], []],
  rootIndex: 0,
} as unknown as VoiceMemoryGraph;

describe("graph helpers", () => {
  it("folderOf handles notes, folders and root notes", () => {
    expect(folderOf("a/b/c.md")).toBe("a/b");
    expect(folderOf("folder:a/b")).toBe("a/b");
    expect(folderOf("c.md")).toBe("");
  });
  it("neighborsOf follows links both ways", () => {
    expect(neighborsOf(graph, 1).sort()).toEqual([0, 2, 3]);
    expect(neighborsOf(graph, 4)).toEqual([]);
  });
  it("notesInFolder includes sub-folders, only for folder nodes", () => {
    expect(notesInFolder(graph, 3)).toEqual([1, 2]);
    expect(notesInFolder(graph, 1)).toEqual([]);
  });
  it("filterNodes by status and tag keeps the root, null without filter", () => {
    expect(filterNodes(graph, {})).toBeNull();
    expect([...filterNodes(graph, { status: "candidate" })!]).toEqual([0, 1]);
    expect([...filterNodes(graph, { tag: "Release" })!]).toEqual([0, 1, 4]);
  });
  it("collectTags counts and sorts", () => {
    expect(collectTags(graph)[0]).toEqual({ tag: "release", count: 2 });
  });
  it("searchNodes prefers substring title hits, notes before folders", () => {
    expect(searchNodes(graph, "ablauf")[0]).toBe(1);
    expect(searchNodes(graph, "how")).toEqual([2, 1, 3]); // path hits, shorter first; folder last
    expect(searchNodes(graph, "tailscale")).toEqual([2]);
    expect(searchNodes(graph, "")).toEqual([]);
  });
});

describe("pickNode", () => {
  const projected = [
    { index: 0, x: 100, y: 100, depth: 0 },
    { index: 1, x: 110, y: 100, depth: -0.3 },
    { index: 2, x: 300, y: 300, depth: 1.2 },
  ];
  it("prefers the front node among near ties and ignores far-back ones", () => {
    expect(pickNode(projected, 104, 100)?.index).toBe(1);
    expect(pickNode(projected, 300, 300)).toBeNull();
    expect(pickNode(projected, 200, 200)).toBeNull();
  });
  it("label boxes win over nodes", () => {
    expect(pickNode(projected, 104, 100, { labels: [{ index: 2, rect: { left: 90, top: 95, right: 130, bottom: 110 } }] }))
      .toEqual({ index: 2, via: "label" });
  });
});

describe("colours", () => {
  const now = Date.parse("2026-12-08T12:00:00Z");
  it("keeps gold root in every mode and differs by mode", () => {
    for (const mode of ["status", "folder", "age"] as const) expect(nodeColor(graph, 0, mode, now)).toBe("#fcd34d");
    expect(nodeColor(graph, 1, "status")).toBe("#fbbf24");
    expect(nodeColor(graph, 1, "folder")).toBe(nodeColor(graph, 2, "folder"));
  });
  it("age colour fades from fresh to old", () => {
    const g = { ...graph, nodes: [graph.nodes[0]!, node("a.md", "a", { updatedAt: "2026-12-08T11:00:00Z" }), node("b.md", "b", { updatedAt: "2026-01-01T00:00:00Z" })] } as unknown as VoiceMemoryGraph;
    expect(nodeColor(g, 1, "age", now)).not.toBe(nodeColor(g, 2, "age", now));
    expect(nodeColor(g, 2, "age", now)).toBe("#475569");
    expect(ageInDays(undefined)).toBeNull();
    expect(formatAge("2026-12-06T12:00:00Z", now)).toBe("vor 2 Tagen");
  });
  it("folder legend lists top folders", () => {
    expect(colorLegend(graph, "folder").map((entry) => entry.label)).toEqual(["howto"]);
    expect(colorLegend(graph, "status")).toHaveLength(4);
  });
});

describe("OrbitControl", () => {
  it("drag turns, pitches within limits and flings after release", () => {
    const orbit = new OrbitControl();
    orbit.dragging = true;
    const yaw = orbit.drag(100, 2000, 16, 1000, 800);
    expect(yaw).toBeGreaterThan(0);
    expect(orbit.pitch).toBeLessThanOrEqual(0.95);
    expect(orbit.step(0.016, false)).toBe(0); // no fling while held
    orbit.dragging = false;
    const fling = orbit.step(0.016, false);
    expect(fling).toBeGreaterThan(0);
    for (let i = 0; i < 400; i++) orbit.step(0.016, false);
    expect(orbit.yawVelocity).toBe(0);
  });
  it("zoom is clamped and eased; reduced motion snaps and drops inertia", () => {
    const orbit = new OrbitControl();
    orbit.zoomBy(100, 0);
    expect(orbit.zoomTarget).toBe(ZOOM_MAX);
    orbit.zoomBy(0.0001, 0);
    expect(orbit.zoomTarget).toBe(ZOOM_MIN);
    orbit.yawVelocity = 3;
    expect(orbit.step(0.016, true)).toBe(0);
    expect(orbit.zoom).toBe(ZOOM_MIN);
  });
  it("recentlyUsed / reset", () => {
    const orbit = new OrbitControl();
    orbit.zoomBy(1.2, 1000);
    expect(orbit.recentlyUsed(3000)).toBe(true);
    expect(orbit.recentlyUsed(8000)).toBe(false);
    orbit.reset(9000);
    expect(orbit.zoomTarget).toBe(1);
    expect(orbit.recentlyUsed(9000)).toBe(false);
  });
});
