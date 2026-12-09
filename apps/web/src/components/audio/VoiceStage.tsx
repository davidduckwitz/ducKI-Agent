import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { useUiStore } from "../../lib/uiStore";
import { useVoiceSettings } from "../../hooks/useVoiceSettings";
import { buildVoiceMemoryGraph, relaxVoiceMemoryLayout, type VoiceMemoryGraph } from "./voiceMemoryGraph";
import { VoiceAudioFeatures, type VoiceOrbStatus } from "./voice3d/audioFeatures";
import type { VoiceStageHandle } from "./voice3d/webglStage";
import { filterNodes, searchNodes, SPEED_FACTOR, type GraphFilter } from "./voice3d/graphInteraction";
import { useWikiFocusRequest } from "./useWikiFocusRequest";
import { GraphInfoCard } from "./GraphInfoCard";

/** "loading" while three.js is fetched; "2d" without WebGL2 or after a lost GPU context. */
export type VoiceStageMode = "loading" | "webgl" | "2d";

/** Everything the graph controls and the info card need to read or steer the backdrop. */
export interface VoiceGraphUi {
  graph: VoiceMemoryGraph | null;
  hovered: number | null;
  selected: number | null;
  select(index: number | null): void;
  filter: GraphFilter;
  setFilter(filter: GraphFilter): void;
  search: string;
  setSearch(query: string): void;
  searchHits: number[];
  flyTo(index: number | null): void;
  zoomBy(factor: number): void;
  resetView(): void;
  strikeNeighbors(index: number): void;
  /** Opens a note in the file preview modal. */
  openNote(index: number): void;
  /** Sends a question about a note/folder to the agent. */
  askAgent(index: number): void;
}

interface VoiceStageContextValue {
  mode: VoiceStageMode;
  status: VoiceOrbStatus;
  features: VoiceAudioFeatures;
  setOrbAnchor: (element: HTMLElement | null) => void;
  graphUi: VoiceGraphUi;
}

const VoiceStageContext = createContext<VoiceStageContextValue | null>(null);
export const useVoiceStage = () => useContext(VoiceStageContext);

function supportsWebGL2(): boolean {
  try {
    return Boolean(document.createElement("canvas").getContext("webgl2"));
  } catch {
    return false;
  }
}

/** The pointer is over free backdrop (a pure layout wrapper), not over a panel, chip or button. */
function isBackdropTarget(target: EventTarget | null, root: HTMLElement): boolean {
  if (!(target instanceof Element)) return false;
  return target === root || target.hasAttribute("data-stage-bg");
}

/** A scroll container between the target and the stage that can still scroll: the wheel belongs to it. */
function hasScrollableAncestor(target: Element, root: HTMLElement, deltaY: number): boolean {
  for (let element: Element | null = target; element && element !== root; element = element.parentElement) {
    const style = getComputedStyle(element);
    if (!/(auto|scroll)/.test(style.overflowY) || element.scrollHeight <= element.clientHeight + 1) continue;
    if (deltaY < 0 ? element.scrollTop > 0 : element.scrollTop + element.clientHeight < element.scrollHeight - 1) return true;
  }
  return false;
}

/** Wiki note path in the shared workspace (what the file preview opens). */
function sharedNotePath(sourcePath: string | undefined, id: string): string {
  const base = (sourcePath ?? "llm-wiki").replace(/\\/g, "/").replace(/\/+$/, "");
  return base ? `${base}/${id}` : id;
}

/**
 * Hosts the voice tab's visuals: a full-size WebGL canvas behind `children` showing the
 * LLM wiki as a rotating 3D network, into which the VoiceOrb is drawn wherever its anchor
 * sits. three.js is loaded only when this tab opens. Without WebGL2 the orb falls back to
 * its own canvas-2D renderer and the backdrop stays a plain dark surface.
 *
 * The graph can be explored with the pointer wherever the backdrop is free (elements
 * marked `data-stage-bg`): drag turns it, the wheel / a pinch zooms, hovering shows an
 * info card, a click opens the note, a double click flies to it.
 */
export function VoiceStage({ children }: { children: ReactNode }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const labelLayerRef = useRef<HTMLDivElement>(null);
  const infoAnchorRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<VoiceStageHandle | null>(null);
  const orbAnchorRef = useRef<HTMLElement | null>(null);
  const [status, setStatus] = useState<VoiceOrbStatus>("idle");
  const [features] = useState(() => new VoiceAudioFeatures(setStatus));
  const [mode, setMode] = useState<VoiceStageMode>(() => (supportsWebGL2() ? "loading" : "2d"));
  /** Bumped whenever a new WebGL stage exists, so every setting is pushed into it again. */
  const [stageVersion, setStageVersion] = useState(0);
  const labelMode = useVoiceSettings((state) => state.voiceBackdropLabels);
  const speed = useVoiceSettings((state) => state.voiceBackdropSpeed);
  const colorMode = useVoiceSettings((state) => state.voiceBackdropColor);
  const previews = labelMode === "titles-notes";

  const graphQuery = useQuery({
    queryKey: ["wiki", "graph", { previews }],
    queryFn: () => api.wiki.graph({ previews }),
    refetchInterval: 30000,
    retry: false,
    enabled: mode !== "2d",
  });
  const wikiStatus = useQuery({ queryKey: ["wiki", "status"], queryFn: () => api.wiki.status(), staleTime: 60000, enabled: mode === "webgl" });
  // Relaxing is the expensive part; the 30 s refetch only rebuilds when the graph changed.
  const graphSignature = useMemo(() => {
    const data = graphQuery.data;
    if (!data) return "";
    return JSON.stringify([data.nodes.map((node) => [node.id, node.status, node.preview ?? "", node.updatedAt ?? ""]), data.edges.map((edge) => [edge.source, edge.target, edge.resolved])]);
  }, [graphQuery.data]);
  const graph = useMemo(() => {
    const built = buildVoiceMemoryGraph(graphQuery.data);
    return built ? relaxVoiceMemoryLayout(built) : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graphSignature]);

  useEffect(() => () => features.dispose(), [features]);

  useEffect(() => {
    if (mode === "2d") return;
    let cancelled = false;
    void import("./voice3d/webglStage").then(({ createWebGLStage }) => {
      const canvas = canvasRef.current, labelLayer = labelLayerRef.current;
      if (cancelled || !canvas || !labelLayer) return;
      try {
        handleRef.current = createWebGLStage({ canvas, labelLayer, features, onContextLost: () => setMode("2d") });
      } catch (error) {
        console.warn("[VoiceStage] WebGL unavailable, using 2D orb", error);
        setMode("2d");
        return;
      }
      handleRef.current.setOrbAnchor(orbAnchorRef.current);
      setMode("webgl");
      setStageVersion((version) => version + 1);
    }).catch((error) => {
      console.warn("[VoiceStage] could not load 3D renderer", error);
      if (!cancelled) setMode("2d");
    });
    return () => {
      cancelled = true;
      handleRef.current?.dispose();
      handleRef.current = null;
    };
    // Only (re)created when entering a WebGL-capable mode, not on the loading->webgl step.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode === "2d", features]);

  useEffect(() => { if (mode === "webgl") handleRef.current?.setGraph(graph); }, [graph, mode, stageVersion]);
  useEffect(() => { if (mode === "webgl") handleRef.current?.setLabelMode(labelMode); }, [labelMode, mode, stageVersion]);
  useEffect(() => { if (mode === "webgl") handleRef.current?.setColorMode(colorMode); }, [colorMode, mode, graph, stageVersion]);
  useEffect(() => { if (mode === "webgl") handleRef.current?.setSpeed(SPEED_FACTOR[speed] ?? 1); }, [speed, mode, stageVersion]);
  // The agent's wiki lookups steer the backdrop: turn to the note being searched/read.
  const wikiFocus = useWikiFocusRequest();
  useEffect(() => { if (mode === "webgl") handleRef.current?.setWikiFocus(wikiFocus); }, [wikiFocus, mode, stageVersion]);

  // --- Pointer exploration -------------------------------------------------------------
  const [hovered, setHovered] = useState<number | null>(null);
  // The selection is kept by note id so it survives the 30 s graph refetch.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<GraphFilter>({});
  const [search, setSearch] = useState("");
  const selected = useMemo(() => {
    if (!graph || !selectedId) return null;
    const index = graph.nodes.findIndex((node) => node.id === selectedId);
    return index >= 0 ? index : null;
  }, [graph, selectedId]);
  const searchHits = useMemo(() => searchNodes(graph, search), [graph, search]);
  const visible = useMemo(() => {
    if (!graph) return null;
    if (search.trim()) return new Set([graph.rootIndex, ...searchHits]);
    return filterNodes(graph, filter);
  }, [graph, search, searchHits, filter]);

  useEffect(() => {
    if (mode !== "webgl") return;
    handleRef.current?.setInteraction({ hovered, selected, visible, highlight: searchHits.slice(0, 4) });
  }, [mode, graph, hovered, selected, visible, searchHits, stageVersion]);

  // A graph change invalidates the hovered index (indices are per graph).
  useEffect(() => { setHovered(null); }, [graph]);

  const select = useCallback((index: number | null) => {
    setSelectedId(index === null ? null : graph?.nodes[index]?.id ?? null);
    if (index === null) handleRef.current?.flyTo(null);
  }, [graph]);

  const openNote = useCallback((index: number) => {
    const node = graph?.nodes[index];
    if (!node || node.kind === "folder") return;
    useUiStore.getState().openFilePreview(sharedNotePath(wikiStatus.data?.config.sourcePath, node.id), node.title);
  }, [graph, wikiStatus.data]);

  const askAgent = useCallback((index: number) => {
    const node = graph?.nodes[index];
    if (!node) return;
    const text = node.kind === "folder"
      ? `Was enthält der Wiki-Ordner „${node.title}“? Gib mir einen kurzen Überblick über die wichtigsten Notizen darin.`
      : `Was steht in meiner Wiki-Notiz „${node.title}“ (${node.id})? Fasse das Wichtigste kurz zusammen.`;
    window.dispatchEvent(new CustomEvent("ducki:compose", { detail: { text, send: true } }));
  }, [graph]);

  const graphUi = useMemo<VoiceGraphUi>(() => ({
    graph, hovered, selected, select, filter, setFilter, search, setSearch, searchHits,
    flyTo: (index) => handleRef.current?.flyTo(index),
    zoomBy: (factor) => handleRef.current?.zoomBy(factor),
    resetView: () => handleRef.current?.resetView(),
    strikeNeighbors: (index) => handleRef.current?.strikeNeighbors(index),
    openNote, askAgent,
  }), [graph, hovered, selected, select, filter, search, searchHits, openNote, askAgent]);

  // Pointer gesture state lives in refs: it changes every move and must not re-render.
  const gesture = useRef<{
    pointers: Map<number, { x: number; y: number }>;
    start: { x: number; y: number; t: number } | null;
    last: { x: number; y: number; t: number } | null;
    moved: boolean;
    pinch: number | null;
    clickTimer: ReturnType<typeof setTimeout> | null;
    lastClick: { index: number | null; t: number } | null;
    cursorTarget: HTMLElement | null;
  }>({ pointers: new Map(), start: null, last: null, moved: false, pinch: null, clickTimer: null, lastClick: null, cursorTarget: null });

  const localPoint = (event: { clientX: number; clientY: number }) => {
    const rect = rootRef.current!.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };
  const setCursor = (target: EventTarget | null, cursor: string) => {
    const g = gesture.current;
    if (g.cursorTarget && g.cursorTarget !== target) g.cursorTarget.style.cursor = "";
    g.cursorTarget = target instanceof HTMLElement ? target : null;
    if (g.cursorTarget) g.cursorTarget.style.cursor = cursor;
  };

  const handleClick = (index: number | null) => {
    const g = gesture.current;
    const now = performance.now();
    if (g.lastClick && now - g.lastClick.t < 320 && g.lastClick.index === index) {
      // Double click: fly to the note, or reset the view on empty space.
      if (g.clickTimer) clearTimeout(g.clickTimer);
      g.clickTimer = null;
      g.lastClick = null;
      if (index === null) handleRef.current?.resetView();
      else { select(index); handleRef.current?.flyTo(index); }
      return;
    }
    g.lastClick = { index, t: now };
    if (g.clickTimer) clearTimeout(g.clickTimer);
    // Waits out a possible second click, so a double click doesn't also open the preview.
    g.clickTimer = setTimeout(() => {
      g.clickTimer = null;
      if (index === null) { select(null); return; }
      select(index);
      if (graph?.nodes[index]?.kind !== "folder") openNote(index);
    }, 260);
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (mode !== "webgl" || !graph) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const g = gesture.current;
    if (!g.pointers.size && !isBackdropTarget(event.target, event.currentTarget)) return;
    const point = localPoint(event);
    g.pointers.set(event.pointerId, point);
    if (g.pointers.size === 1) {
      g.start = g.last = { ...point, t: performance.now() };
      g.moved = false;
      g.pinch = null;
    } else if (g.pointers.size === 2) {
      const [a, b] = [...g.pointers.values()];
      g.pinch = Math.hypot(a!.x - b!.x, a!.y - b!.y);
      g.moved = true;
    }
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (mode !== "webgl" || !graph) return;
    const g = gesture.current;
    const handle = handleRef.current;
    if (!handle) return;
    const point = localPoint(event);
    if (g.pointers.has(event.pointerId)) {
      g.pointers.set(event.pointerId, point);
      if (g.pointers.size >= 2 && g.pinch) {
        const [a, b] = [...g.pointers.values()];
        const distance = Math.hypot(a!.x - b!.x, a!.y - b!.y);
        if (distance > 0) handle.zoomBy(distance / g.pinch);
        g.pinch = distance;
        return;
      }
      if (!g.start || !g.last) return;
      if (!g.moved && Math.hypot(point.x - g.start.x, point.y - g.start.y) > 5) {
        g.moved = true;
        handle.dragStart();
        event.currentTarget.setPointerCapture(event.pointerId);
        setHovered(null);
        setCursor(event.currentTarget, "grabbing");
      }
      if (g.moved) {
        const now = performance.now();
        handle.drag(point.x - g.last.x, point.y - g.last.y, now - g.last.t);
        g.last = { ...point, t: now };
      }
      return;
    }
    if (event.pointerType !== "mouse") return;
    if (!isBackdropTarget(event.target, event.currentTarget)) {
      if (hovered !== null) setHovered(null);
      if (g.cursorTarget) setCursor(null, "");
      return;
    }
    const index = handle.pick(point.x, point.y);
    if (index !== hovered) setHovered(index);
    setCursor(event.target, index !== null ? "pointer" : "grab");
  };

  const endPointer = (event: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const g = gesture.current;
    if (!g.pointers.has(event.pointerId)) return;
    g.pointers.delete(event.pointerId);
    if (g.pointers.size > 0) return;
    const handle = handleRef.current;
    if (g.moved) {
      handle?.dragEnd();
      if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
      setCursor(null, "");
    } else if (!cancelled && handle) {
      const point = localPoint(event);
      handleClick(handle.pick(point.x, point.y));
    }
    g.start = g.last = null;
    g.moved = false;
    g.pinch = null;
  };

  // Wheel zoom needs a non-passive listener to stop the page from scrolling.
  useEffect(() => {
    const root = rootRef.current;
    if (!root || mode !== "webgl") return;
    const onWheel = (event: WheelEvent) => {
      if (!isBackdropTarget(event.target, root) || hasScrollableAncestor(event.target as Element, root, event.deltaY)) return;
      event.preventDefault();
      const pixels = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
      handleRef.current?.zoomBy(Math.exp(-pixels * 0.0015));
    };
    root.addEventListener("wheel", onWheel, { passive: false });
    return () => root.removeEventListener("wheel", onWheel);
  }, [mode]);

  // Escape closes the card and clears search/filter highlighting.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || useUiStore.getState().filePreview) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, [contenteditable=true]")) return;
      if (selectedId) setSelectedId(null);
    };
    // Capture phase: runs before the preview modal's own Escape handler closes it, so the
    // Escape that closes the modal doesn't also drop the selection.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [selectedId]);

  useEffect(() => () => { const timer = gesture.current.clickTimer; if (timer) clearTimeout(timer); }, []);

  // The info card follows hovered (preview) or selected (interactive) note.
  const cardIndex = hovered ?? selected;
  useEffect(() => {
    if (mode === "webgl") handleRef.current?.setInfoAnchor(infoAnchorRef.current, cardIndex);
  }, [mode, cardIndex, graph, stageVersion]);

  const setOrbAnchor = useCallback((element: HTMLElement | null) => {
    orbAnchorRef.current = element;
    handleRef.current?.setOrbAnchor(element);
  }, []);
  const value = useMemo<VoiceStageContextValue>(() => ({ mode, status, features, setOrbAnchor, graphUi }), [mode, status, features, setOrbAnchor, graphUi]);

  return (
    <VoiceStageContext.Provider value={value}>
      <div
        ref={rootRef}
        className="relative h-full min-h-0 overflow-hidden bg-[#020306] touch-pan-y"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(event) => endPointer(event, false)}
        onPointerCancel={(event) => endPointer(event, true)}
        onPointerLeave={() => { if (hovered !== null && !gesture.current.pointers.size) setHovered(null); }}
      >
        {mode !== "2d" && (
          <>
            <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden="true" />
            <div ref={labelLayerRef} className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true" />
          </>
        )}
        {/* Soft vignette keeps the controls readable over the brightest part of the network. */}
        <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_center,transparent_35%,rgba(2,3,6,0.7)_100%)]" aria-hidden="true" />
        <div data-stage-bg className="relative h-full min-h-0">{children}</div>
        {mode === "webgl" && (
          <div ref={infoAnchorRef} className="group pointer-events-none absolute left-0 top-0 z-30" style={{ visibility: "hidden" }}>
            {cardIndex !== null && graph?.nodes[cardIndex] && (
              <GraphInfoCard index={cardIndex} interactive={hovered === null && selected !== null} ui={graphUi} />
            )}
          </div>
        )}
      </div>
    </VoiceStageContext.Provider>
  );
}
