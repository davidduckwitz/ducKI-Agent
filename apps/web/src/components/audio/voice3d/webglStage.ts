import * as THREE from "three";
import type { VoiceBackdropColorMode, VoiceBackdropLabels } from "../../../hooks/useVoiceSettings";
import type { VoiceMemoryGraph } from "../voiceMemoryGraph";
import type { VoiceAudioFeatures } from "./audioFeatures";
import { LabelOverlay } from "./labelOverlay";
import { MemoryBackdrop, type ProjectedNode } from "./memoryBackdrop";
import { AudioTexture, OrbLayer } from "./orbLayer";
import { SynapseScheduler } from "./synapseBolts";
import { resolveWikiFocus, type WikiFocusRequest } from "./wikiFocus";
import { neighborsOf, notesInFolder, pickNode } from "./graphInteraction";

/** What the user is pointing at / has picked in the graph (indices into the current graph). */
export interface GraphInteractionState {
  hovered: number | null;
  selected: number | null;
  /** Filter / search result: everything else is dimmed. null = no filter. */
  visible: Set<number> | null;
  /** Extra labelled nodes, e.g. search hits. */
  highlight: number[];
}

export interface VoiceStageHandle {
  setGraph(graph: VoiceMemoryGraph | null): void;
  /** Turn to / light up what the agent is looking up in the wiki; null resumes the free spin. */
  setWikiFocus(request: WikiFocusRequest | null): void;
  setLabelMode(mode: VoiceBackdropLabels): void;
  setOrbAnchor(element: HTMLElement | null): void;
  setColorMode(mode: VoiceBackdropColorMode): void;
  /** Free-spin multiplier, 0 pauses. */
  setSpeed(factor: number): void;
  /** Node under a point (css px relative to the canvas), labels included. */
  pick(x: number, y: number): number | null;
  dragStart(): void;
  drag(dx: number, dy: number, dtMs: number): void;
  dragEnd(): void;
  zoomBy(factor: number): void;
  /** Current zoom target, for the control bar. */
  readonly zoom: number;
  flyTo(index: number | null): void;
  resetView(): void;
  setInteraction(state: GraphInteractionState): void;
  /** Bolts from a note out to all of its linked notes. */
  strikeNeighbors(index: number): void;
  /** Element kept glued (via transform) to the screen position of `index` each frame; hidden off-screen. */
  setInfoAnchor(element: HTMLElement | null, index: number | null): void;
  dispose(): void;
}

interface QualityTier { maxPixelRatio: number; particles: number }
/** Stepped down - never back up, to avoid oscillating - when frames run long. */
const QUALITY: QualityTier[] = [
  { maxPixelRatio: 2, particles: 36000 },
  { maxPixelRatio: 1.5, particles: 20000 },
  { maxPixelRatio: 1, particles: 11000 },
];
const MAX_DISCHARGES = 56;

/**
 * One WebGL canvas for the whole voice tab: the wiki backdrop fills it, the orb is
 * drawn into the on-screen rect of its DOM anchor via viewport + scissor. A single
 * context avoids per-page context limits (iOS) and keeps both layers in one frame.
 */
export function createWebGLStage(options: {
  canvas: HTMLCanvasElement;
  labelLayer: HTMLElement;
  features: VoiceAudioFeatures;
  onContextLost: () => void;
}): VoiceStageHandle {
  const { canvas, labelLayer, features } = options;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: "high-performance" });
  renderer.setClearColor(0x000000, 0);
  renderer.autoClear = false;

  const coarse = matchMedia("(pointer: coarse)").matches || (navigator.hardwareConcurrency ?? 8) <= 4;
  let tier = coarse ? 1 : 0;
  const audio = new AudioTexture();
  const orb = new OrbLayer(audio);
  const backdrop = new MemoryBackdrop(MAX_DISCHARGES);
  const labels = new LabelOverlay(labelLayer);
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  let scheduler: SynapseScheduler | null = null;
  let orbAnchor: HTMLElement | null = null;
  let width = 0, height = 0;
  let focusRequest: WikiFocusRequest | null = null;
  /** Bolts to fire at focused notes: all hits once when a result arrives, then the top one periodically. */
  let strikeBurst = false;
  let lastStrike = 0;
  let interaction: GraphInteractionState = { hovered: null, selected: null, visible: null, highlight: [] };
  let infoAnchor: HTMLElement | null = null;
  let infoIndex: number | null = null;
  /** [target, from] pairs still to fire for "Verknüpfte zeigen". */
  let pendingNeighborStrikes: Array<[number, number]> = [];
  const applyInteraction = () => {
    const graph = backdrop.memoryGraph;
    if (!graph) return;
    const valid = (index: number | null) => (index !== null && index < graph.nodes.length ? index : null);
    const center = valid(interaction.hovered) ?? valid(interaction.selected);
    let members: Set<number> | null = null;
    if (center !== null) {
      const node = graph.nodes[center]!;
      members = new Set([center, ...(node.kind === "folder" ? notesInFolder(graph, center) : []), ...neighborsOf(graph, center)]);
    }
    backdrop.setEmphasis({ visible: interaction.visible, center, members });
  };
  const applyFocus = () => {
    const resolved = resolveWikiFocus(backdrop.memoryGraph, focusRequest);
    backdrop.setFocus(resolved);
    strikeBurst = resolved?.phase === "found";
  };

  const applyQuality = () => {
    renderer.setPixelRatio(Math.min(devicePixelRatio || 1, QUALITY[tier]!.maxPixelRatio));
    orb.setParticleCount(QUALITY[tier]!.particles);
  };
  const resize = () => {
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    renderer.setSize(width, height, false);
    backdrop.resize(width, height);
  };
  applyQuality();
  resize();
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);

  const onLost = (event: Event) => { event.preventDefault(); options.onContextLost(); };
  canvas.addEventListener("webglcontextlost", onLost);

  let frame = 0, previous = 0, slowFrames = 0;
  const projected: ProjectedNode[] = [];
  const render = (now: number) => {
    frame = requestAnimationFrame(render);
    if (document.hidden || width === 0 || height === 0) return;
    const reduced = motion.matches;
    const elapsed = now - previous;
    if (reduced && elapsed < 33) return;
    previous = now;

    if (elapsed > 0 && elapsed < 250) {
      // The reduced-motion 30 fps cap must not count as a slow frame.
      slowFrames = elapsed > (reduced ? 50 : 26) ? slowFrames + 1 : Math.max(0, slowFrames - 2);
      if (slowFrames > 90 && tier < QUALITY.length - 1) { tier += 1; slowFrames = 0; applyQuality(); }
    }

    features.update(now);
    audio.update(features);
    const seconds = now * 0.001;
    const dt = Math.min(0.1, elapsed / 1000);
    scheduler?.update(now, dt, {
      speaking: features.status === "speaking",
      thinking: features.status === "thinking",
      energy: features.outputEnergy,
      onset: features.outputOnset,
      reducedMotion: reduced,
    });
    const canvasRect = canvas.getBoundingClientRect();
    let orbRect: { x: number; y: number; width: number; height: number } | null = null;
    if (orbAnchor?.isConnected) {
      const rect = orbAnchor.getBoundingClientRect();
      const x = rect.left - canvasRect.left, y = rect.top - canvasRect.top, size = rect.width;
      if (size > 0 && y + size > 0 && y < height) orbRect = { x, y, width: size, height: size };
    }
    if (orbRect) backdrop.focusOn(orbRect.x + orbRect.width / 2, orbRect.y + orbRect.height / 2);
    const focused = backdrop.focusedIndices;
    if (scheduler && pendingNeighborStrikes.length) {
      // Staggered a little so "Verknüpfte zeigen" reads as a burst, not one flash.
      for (const [target, from] of pendingNeighborStrikes.splice(0, reduced ? 12 : 3)) scheduler.strike(target, now, from);
    }
    if (scheduler && focused.length) {
      if (strikeBurst) {
        strikeBurst = false;
        lastStrike = now;
        for (const index of focused.slice(0, reduced ? 1 : 6)) scheduler.strike(index, now);
      } else if (!reduced && now - lastStrike > (focusRequest?.phase === "searching" ? 650 : 1100)) {
        lastStrike = now;
        scheduler.strike(focused[0]!, now);
      }
    }
    backdrop.update(seconds, reduced, features.outputEnergy, scheduler, now, height * renderer.getPixelRatio());

    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, width, height);
    renderer.clear();
    renderer.render(backdrop.scene, backdrop.camera);

    if (orbRect) {
      const { x, y, width: size } = orbRect;
      orb.update(features, seconds, reduced, size, renderer.getPixelRatio());
      renderer.setViewport(x, height - y - size, size, size);
      renderer.setScissor(x, height - y - size, size, size);
      renderer.setScissorTest(true);
      renderer.render(orb.scene, orb.camera);
      renderer.setScissorTest(false);
    }
    canvas.dataset.outputMeasured = String(features.measuredOutput);
    canvas.dataset.quality = String(tier);
    canvas.dataset.discharges = String(scheduler?.discharges.length ?? 0);

    const highlight = [interaction.hovered, interaction.selected, ...interaction.highlight]
      .filter((index): index is number => index !== null && index < (backdrop.memoryGraph?.nodes.length ?? 0));
    labels.update(now, backdrop.memoryGraph, backdrop.project(width, height, projected), { width, height, avoid: orbRect, pinned: focused, highlight: [...new Set(highlight)] });
    if (infoAnchor) {
      const point = infoIndex !== null ? projected[infoIndex] : undefined;
      if (point && point.depth < 0.9 && point.x > 0 && point.y > 0 && point.x < width && point.y < height) {
        infoAnchor.style.visibility = "visible";
        infoAnchor.style.transform = `translate3d(${point.x.toFixed(1)}px, ${point.y.toFixed(1)}px, 0)`;
        infoAnchor.dataset.side = point.x > width * 0.62 ? "left" : "right";
      } else {
        infoAnchor.style.visibility = "hidden";
      }
    }
  };
  frame = requestAnimationFrame(render);

  return {
    setGraph(graph) {
      backdrop.setGraph(graph);
      scheduler = graph ? new SynapseScheduler(graph, Math.random, MAX_DISCHARGES) : null;
      labels.clear();
      pendingNeighborStrikes = [];
      applyFocus();
      applyInteraction();
    },
    setWikiFocus(request) {
      focusRequest = request;
      applyFocus();
    },
    setLabelMode(mode) { labels.setMode(mode); },
    setOrbAnchor(element) { orbAnchor = element; },
    setColorMode(mode) { backdrop.setColorMode(mode); },
    setSpeed(factor) { backdrop.speedFactor = factor; },
    pick(x, y) {
      return pickNode(projected, x, y, { radius: 18, labels: labels.hitRects() })?.index ?? null;
    },
    dragStart() { backdrop.orbit.dragging = true; backdrop.orbit.yawVelocity = 0; backdrop.orbit.lastInput = performance.now(); },
    drag(dx, dy, dtMs) {
      backdrop.addYaw(backdrop.orbit.drag(dx, dy, dtMs, performance.now(), height));
    },
    dragEnd() { backdrop.orbit.dragging = false; backdrop.orbit.lastInput = performance.now(); },
    zoomBy(factor) { backdrop.orbit.zoomBy(factor, performance.now()); },
    get zoom() { return backdrop.orbit.zoomTarget; },
    flyTo(index) { backdrop.flyTo(index); },
    resetView() { backdrop.resetView(); },
    setInteraction(state) {
      interaction = state;
      applyInteraction();
    },
    strikeNeighbors(index) {
      const graph = backdrop.memoryGraph;
      if (!graph || index >= graph.nodes.length) return;
      const node = graph.nodes[index]!;
      const targets = [...new Set([...(node.kind === "folder" ? notesInFolder(graph, index) : []), ...neighborsOf(graph, index)])];
      pendingNeighborStrikes = targets.slice(0, 40).map((target): [number, number] => [target, index]);
    },
    setInfoAnchor(element, index) {
      infoAnchor = element;
      infoIndex = index;
      if (element && index === null) element.style.visibility = "hidden";
    },
    dispose() {
      cancelAnimationFrame(frame);
      observer.disconnect();
      canvas.removeEventListener("webglcontextlost", onLost);
      labels.clear();
      orb.dispose();
      backdrop.dispose();
      audio.dispose();
      renderer.dispose();
    },
  };
}
