import * as THREE from "three";
import type { VoiceMemoryGraph } from "../voiceMemoryGraph";
import type { SynapseScheduler } from "./synapseBolts";
import type { VoiceBackdropColorMode } from "../../../hooks/useVoiceSettings";
import { angleDelta, facingAngle, type ResolvedWikiFocus } from "./wikiFocus";
import { clamp, nodeColor, OrbitControl, PITCH_MAX, PITCH_MIN } from "./graphInteraction";
const CURVE_SEGMENTS = 12;
const BOLT_SEGMENTS = 14;
const FOV = 45;
/** One full clockwise turn (seen from above) every ~2.5 minutes. */
const SPIN_SPEED = (Math.PI * 2) / 150;
/**
 * A focused note is turned to the front but ~35° to the right of the centre: dead centre it
 * would sit right behind the orb (the graph centre is anchored on it) and be hidden.
 */
const FOCUS_SIDE_OFFSET = 0.6;
/** Default downward look onto the network (radians about x). */
const BASE_TILT = 0.48;

const DEPTH_GLSL = /* glsl */ `
  varying float vFade;
  // Notes behind the graph centre fade into the dark instead of competing with the front.
  float depthFade(float viewDepth, float distance) { return clamp(1.25 - (viewDepth - distance + 0.4) * 0.45, 0.18, 1.0); }
`;

const NODE_VERTEX = /* glsl */ `
  ${DEPTH_GLSL}
  uniform float uPixelsPerUnit, uDistance, uTime;
  attribute vec3 aColor;
  attribute float aSize, aFlash, aPhase, aDim;
  varying vec3 vColor;
  varying float vFlash;
  varying float vDim;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    float breathe = 1.0 + sin(uTime * 0.9 + aPhase) * 0.06;
    // Emphasised nodes (aDim > 1) grow a little, dimmed ones shrink.
    gl_PointSize = aSize * breathe * (1.0 + aFlash * 0.9) * mix(0.7, 1.0, min(aDim, 1.0)) * (1.0 + max(aDim - 1.0, 0.0) * 0.6) * uPixelsPerUnit / -mv.z;
    vFade = depthFade(-mv.z, uDistance);
    vColor = aColor;
    vFlash = aFlash;
    vDim = aDim;
  }
`;

const NODE_FRAGMENT = /* glsl */ `
  uniform float uDim;
  varying vec3 vColor;
  varying float vFade;
  varying float vFlash;
  varying float vDim;
  void main() {
    float r = length(gl_PointCoord * 2.0 - 1.0);
    if (r > 1.0) discard;
    float core = smoothstep(0.32, 0.12, r);
    float glow = exp(-r * r * 7.0) * 0.55;
    vec3 color = mix(vColor, vec3(1.0), core * 0.55 + vFlash * 0.5);
    float fade = max(vFade, step(1.01, vDim) * 0.85);
    gl_FragColor = vec4(color, (core + glow) * fade * uDim * min(vDim, 1.4) * (0.75 + vFlash * 0.6));
  }
`;

const EDGE_VERTEX = /* glsl */ `
  ${DEPTH_GLSL}
  uniform float uDistance;
  attribute float aT, aDirect, aDim;
  varying float vT, vDirect, vDim;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    vFade = depthFade(-mv.z, uDistance);
    vT = aT;
    vDirect = aDirect;
    vDim = aDim;
  }
`;

const EDGE_FRAGMENT = /* glsl */ `
  uniform float uDim, uEnergy;
  varying float vFade;
  varying float vT, vDirect, vDim;
  void main() {
    vec3 color = mix(vec3(0.51, 0.55, 0.97), vec3(0.49, 0.83, 0.99), vT);
    // vDim > 1: a link of the hovered/selected note - brighter and tinted amber.
    float hot = clamp(vDim - 1.0, 0.0, 1.0);
    color = mix(color, vec3(0.99, 0.83, 0.45), hot * 0.7);
    float alpha = mix(0.24, 0.42, vDirect) * (1.0 + uEnergy * 0.6) * (1.0 + hot * 1.6);
    gl_FragColor = vec4(color, alpha * max(vFade, hot * 0.8) * uDim * min(vDim, 1.0 + hot));
  }
`;

const BOLT_VERTEX = /* glsl */ `
  ${DEPTH_GLSL}
  uniform float uPixelsPerUnit, uDistance;
  attribute float aAlpha, aSize;
  varying float vAlpha;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = aSize * uPixelsPerUnit / -mv.z;
    vFade = depthFade(-mv.z, uDistance);
    vAlpha = aAlpha;
  }
`;

const BOLT_LINE_FRAGMENT = /* glsl */ `
  uniform vec3 uColor;
  varying float vAlpha;
  varying float vFade;
  void main() { gl_FragColor = vec4(uColor, vAlpha * (0.45 + vFade * 0.55)); }
`;

const BOLT_GLOW_FRAGMENT = /* glsl */ `
  uniform vec3 uColor;
  varying float vAlpha;
  varying float vFade;
  void main() {
    float r = length(gl_PointCoord * 2.0 - 1.0);
    if (r > 1.0) discard;
    float glow = exp(-r * r * 5.0);
    gl_FragColor = vec4(mix(uColor, vec3(1.0), glow * 0.5), glow * vAlpha * (0.45 + vFade * 0.55));
  }
`;

/** Deterministic hash so a bolt's zigzag only changes when its flicker frame does. */
function hash(a: number, b: number, c: number): number {
  const s = Math.sin(a * 12.9898 + b * 78.233 + c * 37.719) * 43758.5453;
  return (s - Math.floor(s)) * 2 - 1;
}

export interface ProjectedNode {
  index: number;
  x: number;
  y: number;
  /** View depth relative to the graph centre: < 0 is in front. */
  depth: number;
}

/**
 * The LLM wiki as a slowly turning 3D network behind the whole voice tab. Nodes are
 * glowing sprites coloured by review status, links are gently bowed curves, and the
 * discharges of a SynapseScheduler are drawn as flickering lightning (jagged core line
 * plus glow beads) racing along those curves.
 */
export class MemoryBackdrop {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(FOV, 1, 0.1, 60);
  private readonly tilt = new THREE.Group();
  private readonly spin = new THREE.Group();
  private readonly dust: THREE.Points;
  private readonly common = { uDim: { value: 1 }, uDistance: { value: 4 }, uPixelsPerUnit: { value: 500 }, uTime: { value: 0 }, uEnergy: { value: 0 } };
  private graph: VoiceMemoryGraph | null = null;
  private nodes: THREE.Points | null = null;
  private edges: THREE.LineSegments | null = null;
  private flashAttribute: THREE.BufferAttribute | null = null;
  /** Per edge: p0, control, p1 (9 floats) - shared by edge geometry and bolts. */
  private curves = new Float32Array(0);
  private readonly boltLines: THREE.LineSegments;
  private readonly boltGlow: THREE.Points;
  private readonly boltCapacity: number;
  private readonly tmp = new THREE.Vector3();
  /** Current spin angle - integrated per frame so the graph can be steered to a note and back. */
  private angle = 0;
  private lastSeconds: number | null = null;
  private focus: ResolvedWikiFocus | null = null;
  private focusGlow = new Float32Array(0);
  /** The user's drag/zoom/fling state; the stage feeds pointer input into it. */
  readonly orbit = new OrbitControl();
  /** Free-spin multiplier (speed setting), 0 = paused. */
  speedFactor = 1;
  private colorMode: VoiceBackdropColorMode = "status";
  private colorAttribute: THREE.BufferAttribute | null = null;
  private nodeDimAttribute: THREE.BufferAttribute | null = null;
  private edgeDimAttribute: THREE.BufferAttribute | null = null;
  /** Node the user asked to fly to (double click, search) - wins over the agent's focus. */
  private flyIndex: number | null = null;
  private baseDistance = 4;
  private emphasisGlow = new Float32Array(0);

  constructor(maxDischarges: number) {
    this.camera.position.set(0, 0, 4);
    this.tilt.rotation.x = BASE_TILT;
    this.tilt.add(this.spin);
    this.scene.add(this.tilt);
    this.dust = this.createDust();
    this.scene.add(this.dust);

    this.boltCapacity = maxDischarges;
    const lineVertices = maxDischarges * BOLT_SEGMENTS * 2;
    const lineGeometry = new THREE.BufferGeometry();
    lineGeometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(lineVertices * 3), 3).setUsage(THREE.DynamicDrawUsage));
    lineGeometry.setAttribute("aAlpha", new THREE.BufferAttribute(new Float32Array(lineVertices), 1).setUsage(THREE.DynamicDrawUsage));
    lineGeometry.setAttribute("aSize", new THREE.BufferAttribute(new Float32Array(lineVertices), 1));
    this.boltLines = new THREE.LineSegments(lineGeometry, this.material(BOLT_VERTEX, BOLT_LINE_FRAGMENT, { uColor: { value: new THREE.Color("#e0f2fe") } }));
    const glowPoints = maxDischarges * (BOLT_SEGMENTS + 2);
    const glowGeometry = new THREE.BufferGeometry();
    glowGeometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(glowPoints * 3), 3).setUsage(THREE.DynamicDrawUsage));
    glowGeometry.setAttribute("aAlpha", new THREE.BufferAttribute(new Float32Array(glowPoints), 1).setUsage(THREE.DynamicDrawUsage));
    glowGeometry.setAttribute("aSize", new THREE.BufferAttribute(new Float32Array(glowPoints), 1).setUsage(THREE.DynamicDrawUsage));
    this.boltGlow = new THREE.Points(glowGeometry, this.material(BOLT_VERTEX, BOLT_GLOW_FRAGMENT, { uColor: { value: new THREE.Color("#818cf8") } }));
    for (const object of [this.boltLines, this.boltGlow]) {
      object.frustumCulled = false;
      object.renderOrder = 3;
      this.spin.add(object);
    }
  }

  private material(vertexShader: string, fragmentShader: string, extra: Record<string, THREE.IUniform> = {}) {
    return new THREE.ShaderMaterial({
      uniforms: { ...this.common, ...extra },
      vertexShader, fragmentShader,
      transparent: true, depthTest: false, depthWrite: false, blending: THREE.AdditiveBlending,
    });
  }

  private createDust(): THREE.Points {
    const count = 900;
    const positions = new Float32Array(count * 3), alphas = new Float32Array(count), sizes = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const u = Math.random() * 2 - 1, phi = Math.random() * Math.PI * 2, radius = 2.2 + Math.random() * 6;
      const ring = Math.sqrt(1 - u * u);
      positions.set([Math.cos(phi) * ring * radius, u * radius, Math.sin(phi) * ring * radius], i * 3);
      alphas[i] = 0.08 + Math.random() * 0.22;
      sizes[i] = 0.012 + Math.random() * 0.025;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("aAlpha", new THREE.BufferAttribute(alphas, 1));
    geometry.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
    const dust = new THREE.Points(geometry, this.material(BOLT_VERTEX, BOLT_GLOW_FRAGMENT, { uColor: { value: new THREE.Color("#93c5fd") } }));
    dust.frustumCulled = false;
    dust.renderOrder = -1;
    return dust;
  }

  setGraph(graph: VoiceMemoryGraph | null): void {
    for (const object of [this.nodes, this.edges]) {
      if (!object) continue;
      this.spin.remove(object);
      object.geometry.dispose();
      (object.material as THREE.Material).dispose();
    }
    this.nodes = this.edges = this.flashAttribute = this.colorAttribute = this.nodeDimAttribute = this.edgeDimAttribute = null;
    this.graph = graph;
    // Node indices change with the graph - the stage re-resolves its focus afterwards.
    this.focus = null;
    this.flyIndex = null;
    this.focusGlow = new Float32Array(graph?.nodes.length ?? 0);
    this.emphasisGlow = new Float32Array(graph?.nodes.length ?? 0);
    if (!graph) return;

    const count = graph.nodes.length;
    const positions = new Float32Array(count * 3), colors = new Float32Array(count * 3);
    const sizes = new Float32Array(count), phases = new Float32Array(count);
    const color = new THREE.Color();
    const maxDegree = Math.max(1, ...graph.nodes.map((node) => node.degree));
    const now = Date.now();
    graph.nodes.forEach((node, i) => {
      positions.set([node.x, node.y, node.z], i * 3);
      const root = i === graph.rootIndex;
      color.set(nodeColor(graph, i, this.colorMode, now));
      colors.set([color.r, color.g, color.b], i * 3);
      sizes[i] = root ? 0.42 : 0.09 + 0.1 * Math.sqrt(node.degree / maxDegree);
      phases[i] = node.phase;
    });
    const nodeGeometry = new THREE.BufferGeometry();
    nodeGeometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    this.colorAttribute = new THREE.BufferAttribute(colors, 3);
    nodeGeometry.setAttribute("aColor", this.colorAttribute);
    this.nodeDimAttribute = new THREE.BufferAttribute(new Float32Array(count).fill(1), 1).setUsage(THREE.DynamicDrawUsage);
    nodeGeometry.setAttribute("aDim", this.nodeDimAttribute);
    nodeGeometry.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
    nodeGeometry.setAttribute("aPhase", new THREE.BufferAttribute(phases, 1));
    this.flashAttribute = new THREE.BufferAttribute(new Float32Array(count), 1).setUsage(THREE.DynamicDrawUsage);
    nodeGeometry.setAttribute("aFlash", this.flashAttribute);
    this.nodes = new THREE.Points(nodeGeometry, this.material(NODE_VERTEX, NODE_FRAGMENT));
    this.nodes.renderOrder = 2;

    // Each link bows outward from the graph centre - reads as organic dendrites
    // instead of a straight-line hairball.
    this.curves = new Float32Array(graph.edges.length * 9);
    const edgePositions = new Float32Array(graph.edges.length * CURVE_SEGMENTS * 2 * 3);
    const edgeT = new Float32Array(graph.edges.length * CURVE_SEGMENTS * 2);
    const edgeDirect = new Float32Array(graph.edges.length * CURVE_SEGMENTS * 2);
    const point = new THREE.Vector3();
    graph.edges.forEach((edge, e) => {
      const a = graph.nodes[edge.source]!, b = graph.nodes[edge.target]!;
      const mid = new THREE.Vector3((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
      const length = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
      const bow = mid.length() < 1e-3 ? new THREE.Vector3(0, 1, 0) : mid.clone().normalize();
      const control = mid.addScaledVector(bow, length * 0.18);
      this.curves.set([a.x, a.y, a.z, control.x, control.y, control.z, b.x, b.y, b.z], e * 9);
      for (let s = 0; s < CURVE_SEGMENTS; s++) {
        for (let k = 0; k < 2; k++) {
          const t = (s + k) / CURVE_SEGMENTS;
          const v = (e * CURVE_SEGMENTS + s) * 2 + k;
          this.curvePoint(e, t, point);
          edgePositions.set([point.x, point.y, point.z], v * 3);
          edgeT[v] = t;
          edgeDirect[v] = edge.direct ? 1 : 0;
        }
      }
    });
    const edgeGeometry = new THREE.BufferGeometry();
    edgeGeometry.setAttribute("position", new THREE.BufferAttribute(edgePositions, 3));
    edgeGeometry.setAttribute("aT", new THREE.BufferAttribute(edgeT, 1));
    edgeGeometry.setAttribute("aDirect", new THREE.BufferAttribute(edgeDirect, 1));
    this.edgeDimAttribute = new THREE.BufferAttribute(new Float32Array(edgeDirect.length).fill(1), 1).setUsage(THREE.DynamicDrawUsage);
    edgeGeometry.setAttribute("aDim", this.edgeDimAttribute);
    this.edges = new THREE.LineSegments(edgeGeometry, this.material(EDGE_VERTEX, EDGE_FRAGMENT));
    this.edges.renderOrder = 1;
    for (const object of [this.edges, this.nodes]) { object.frustumCulled = false; this.spin.add(object); }
  }

  private curvePoint(edge: number, t: number, out: THREE.Vector3): THREE.Vector3 {
    const c = this.curves, o = edge * 9, u = 1 - t;
    const w0 = u * u, w1 = 2 * u * t, w2 = t * t;
    return out.set(
      w0 * c[o]! + w1 * c[o + 3]! + w2 * c[o + 6]!,
      w0 * c[o + 1]! + w1 * c[o + 4]! + w2 * c[o + 7]!,
      w0 * c[o + 2]! + w1 * c[o + 5]! + w2 * c[o + 8]!,
    );
  }

  private viewWidth = 1;
  private viewHeight = 1;
  private centreX = 0.5;
  private centreY = 0.5;

  /**
   * Moves the graph centre (index.md) to a screen point, so the network grows out of
   * the orb instead of sitting behind the controls below it. Eased, so scrolling
   * doesn't make the whole network jump.
   */
  focusOn(x: number, y: number): void {
    const tx = THREE.MathUtils.clamp(x / this.viewWidth, 0.2, 0.8), ty = THREE.MathUtils.clamp(y / this.viewHeight, 0.2, 0.8);
    if (Math.abs(tx - this.centreX) < 1e-4 && Math.abs(ty - this.centreY) < 1e-4) return;
    this.centreX += (tx - this.centreX) * 0.15;
    this.centreY += (ty - this.centreY) * 0.15;
    this.camera.setViewOffset(this.viewWidth, this.viewHeight,
      (0.5 - this.centreX) * this.viewWidth, (0.5 - this.centreY) * this.viewHeight, this.viewWidth, this.viewHeight);
  }

  resize(width: number, height: number): void {
    this.viewWidth = Math.max(1, width);
    this.viewHeight = Math.max(1, height);
    this.camera.setViewOffset(this.viewWidth, this.viewHeight,
      (0.5 - this.centreX) * this.viewWidth, (0.5 - this.centreY) * this.viewHeight, this.viewWidth, this.viewHeight);
    this.camera.aspect = width / Math.max(1, height);
    const halfFov = THREE.MathUtils.degToRad(FOV / 2);
    // The ~1.2 radius graph deliberately overfills the narrower screen axis a little: it is
    // a backdrop spanning the whole tab, not a framed diagram (portrait phones zoom out).
    const distance = THREE.MathUtils.clamp(0.95 / (Math.tan(halfFov) * Math.min(1, this.camera.aspect)), 2.7, 6.5);
    this.baseDistance = distance;
    this.applyZoom();
    this.camera.updateProjectionMatrix();
  }

  /**
   * Steers the network to what the agent is looking up in the wiki: the first index turns
   * to face the camera, all indices glow (pulsing while still searching). null resumes the
   * free spin from wherever the graph currently stands.
   */
  setFocus(focus: ResolvedWikiFocus | null): void {
    const count = this.graph?.nodes.length ?? 0;
    this.focus = focus && focus.indices.some((index) => index < count)
      ? { phase: focus.phase, indices: focus.indices.filter((index) => index < count) }
      : null;
  }

  get focusedIndices(): number[] { return this.focus?.indices ?? []; }

  private applyZoom(): void {
    const distance = this.baseDistance / this.orbit.zoom;
    this.camera.position.z = distance;
    this.common.uDistance.value = distance;
  }

  /** Recolours the nodes (status / top folder / age) without rebuilding the graph. */
  setColorMode(mode: VoiceBackdropColorMode): void {
    this.colorMode = mode;
    const graph = this.graph, attribute = this.colorAttribute;
    if (!graph || !attribute) return;
    const color = new THREE.Color(), now = Date.now();
    graph.nodes.forEach((_, i) => {
      color.set(nodeColor(graph, i, mode, now));
      attribute.setXYZ(i, color.r, color.g, color.b);
    });
    attribute.needsUpdate = true;
  }

  /**
   * Dims what is not of interest: `visible` (filter / search / folder) keeps those nodes
   * lit and fades the rest; `center` + `members` (hover / selection) additionally lifts a
   * note and its neighbours and makes their links glow. null/empty restores everything.
   */
  setEmphasis(state: { visible: Set<number> | null; center: number | null; members: Set<number> | null }): void {
    const graph = this.graph, nodeDim = this.nodeDimAttribute, edgeDim = this.edgeDimAttribute;
    if (!graph || !nodeDim || !edgeDim) return;
    const nodeValues = nodeDim.array as Float32Array, edgeValues = edgeDim.array as Float32Array;
    const { visible, center, members } = state;
    this.emphasisGlow.fill(0);
    for (let i = 0; i < nodeValues.length; i++) {
      let dim = visible && !visible.has(i) ? 0.12 : 1;
      if (members) dim = members.has(i) ? 1.25 : Math.min(dim, 0.3);
      if (i === center) dim = 1.5;
      nodeValues[i] = dim;
    }
    if (center !== null && center < this.emphasisGlow.length) this.emphasisGlow[center] = 0.55;
    const perEdge = CURVE_SEGMENTS * 2;
    graph.edges.forEach((edge, e) => {
      let dim = Math.min(nodeValues[edge.source]!, nodeValues[edge.target]!, 1);
      if (center !== null && (edge.source === center || edge.target === center)) dim = 2;
      else if (members && members.has(edge.source) && members.has(edge.target)) dim = 1;
      edgeValues.fill(dim, e * perEdge, (e + 1) * perEdge);
    });
    nodeDim.needsUpdate = true;
    edgeDim.needsUpdate = true;
  }

  /** Drag step from the pointer: turns the graph immediately and cancels a fly-to. */
  addYaw(delta: number): void {
    this.angle += delta;
    this.flyIndex = null;
  }

  /** Turns a note to the front and zooms in on it (double click / search). */
  flyTo(index: number | null, zoom = 1.6): void {
    const count = this.graph?.nodes.length ?? 0;
    this.flyIndex = index !== null && index < count ? index : null;
    if (this.flyIndex !== null) this.orbit.setZoom(Math.max(this.orbit.zoomTarget, zoom), performance.now());
  }

  /** Back to the default view: no pitch, no zoom, free spin. */
  resetView(): void {
    this.flyIndex = null;
    this.orbit.reset(performance.now());
  }

  update(seconds: number, reduced: boolean, energy: number, scheduler: SynapseScheduler | null, now: number, heightDevicePx: number): void {
    const t = reduced ? seconds * 0.4 : seconds;
    const dt = this.lastSeconds === null ? 0 : THREE.MathUtils.clamp(seconds - this.lastSeconds, 0, 0.1);
    this.lastSeconds = seconds;
    const orbit = this.orbit;
    this.angle += orbit.step(dt, reduced);
    this.applyZoom();
    // Who steers: the user's fly-to first, then the agent's wiki lookup - but only once
    // the user has left the view alone for a moment - else the free spin.
    const steer = this.flyIndex ?? (this.focus && !orbit.recentlyUsed(now) ? this.focus.indices[0]! : null);
    const target = steer !== null ? this.graph?.nodes[steer] : undefined;
    if (target && !orbit.dragging) {
      const userFly = this.flyIndex !== null;
      // The user's own fly-to sits closer to the centre: zoomed in, the agent's wider offset
      // could push the note off screen.
      const goal = facingAngle(target.x, target.z) + (userFly ? FOCUS_SIDE_OFFSET * 0.5 : FOCUS_SIDE_OFFSET);
      const ease = reduced ? 1 : 1 - Math.exp(-dt * 2.4);
      // Reduced motion: jump straight to the note instead of animating the turn.
      this.angle += angleDelta(this.angle, goal) * ease;
      if (userFly) {
        // Also tilt so the note comes to the vertical middle (y' = 0 after the x-rotation).
        const goalPitch = clamp(Math.atan2(target.y, Math.hypot(target.x, target.z)) - BASE_TILT, PITCH_MIN, PITCH_MAX);
        orbit.pitch += (goalPitch - orbit.pitch) * ease;
      }
    } else if (!orbit.recentlyUsed(now, 2500)) {
      this.angle -= dt * SPIN_SPEED * this.speedFactor * (reduced ? 0.4 : 1);
    }
    this.spin.rotation.y = this.angle;
    this.tilt.rotation.x = BASE_TILT + orbit.pitch;
    this.tilt.rotation.z = Math.sin(t * 0.05) * 0.04;
    this.dust.rotation.y = -t * SPIN_SPEED * 0.35;
    this.common.uTime.value = t;
    this.common.uEnergy.value = energy;
    this.common.uPixelsPerUnit.value = heightDevicePx / (2 * Math.tan(THREE.MathUtils.degToRad(FOV / 2)));
    this.writeFocusGlow(seconds, reduced);
    if (this.flashAttribute) {
      const flash = this.flashAttribute.array as Float32Array;
      if (scheduler) flash.set(scheduler.flash.subarray(0, this.flashAttribute.count));
      else flash.fill(0);
      for (let i = 0; i < flash.length; i++) flash[i] = Math.max(flash[i]!, this.focusGlow[i] ?? 0, this.emphasisGlow[i] ?? 0);
      this.flashAttribute.needsUpdate = true;
    }
    this.writeDischarges(scheduler, now);
  }

  private writeFocusGlow(seconds: number, reduced: boolean): void {
    this.focusGlow.fill(0);
    if (!this.focus) return;
    const pulse = reduced ? 0.5 : 0.5 + 0.5 * Math.sin(seconds * (this.focus.phase === "searching" ? 6 : 2.2));
    this.focus.indices.forEach((index, rank) => {
      if (index >= this.focusGlow.length) return;
      this.focusGlow[index] = this.focus!.phase === "searching"
        ? (rank === 0 ? 0.35 + 0.45 * pulse : 0)
        : (rank === 0 ? 0.85 + 0.15 * pulse : 0.5 + 0.2 * pulse);
    });
  }

  private writeDischarges(scheduler: SynapseScheduler | null, now: number): void {
    const linePosition = this.boltLines.geometry.getAttribute("position") as THREE.BufferAttribute;
    const lineAlpha = this.boltLines.geometry.getAttribute("aAlpha") as THREE.BufferAttribute;
    const glowPosition = this.boltGlow.geometry.getAttribute("position") as THREE.BufferAttribute;
    const glowAlpha = this.boltGlow.geometry.getAttribute("aAlpha") as THREE.BufferAttribute;
    const glowSize = this.boltGlow.geometry.getAttribute("aSize") as THREE.BufferAttribute;
    (lineAlpha.array as Float32Array).fill(0);
    (glowAlpha.array as Float32Array).fill(0);
    const graph = this.graph;
    const path = Array.from({ length: BOLT_SEGMENTS + 1 }, () => new THREE.Vector3());
    const tangent = new THREE.Vector3(), normalA = new THREE.Vector3(), normalB = new THREE.Vector3();
    const discharges = graph && scheduler ? scheduler.discharges.slice(0, this.boltCapacity) : [];
    discharges.forEach((discharge, slot) => {
      const edge = graph!.edges[discharge.edge];
      if (!edge) return;
      const reversed = edge.source !== discharge.from;
      const age = now - discharge.born;
      const head = Math.min(1, age / discharge.travel);
      const fade = age <= discharge.travel ? 1 : Math.max(0, 1 - (age - discharge.travel) / (discharge.life - discharge.travel));
      const start = this.curvePoint(discharge.edge, reversed ? 1 : 0, new THREE.Vector3());
      const end = this.curvePoint(discharge.edge, reversed ? 0 : 1, new THREE.Vector3());
      const length = start.distanceTo(end);
      tangent.subVectors(end, start).normalize();
      normalA.set(0, 1, 0).cross(tangent);
      if (normalA.lengthSq() < 1e-4) normalA.set(1, 0, 0).cross(tangent);
      normalA.normalize();
      normalB.crossVectors(tangent, normalA);
      const flicker = Math.floor(now / 45);
      const bolt = discharge.kind === "bolt";
      for (let k = 0; k <= BOLT_SEGMENTS; k++) {
        const along = k / BOLT_SEGMENTS;
        this.curvePoint(discharge.edge, reversed ? 1 - along : along, path[k]!);
        if (bolt && k > 0 && k < BOLT_SEGMENTS) {
          const amplitude = length * 0.06 * Math.sin(Math.PI * along);
          path[k]!.addScaledVector(normalA, hash(discharge.seed, k, flicker) * amplitude)
            .addScaledVector(normalB, hash(discharge.seed + 17, k, flicker) * amplitude);
        }
      }
      const glowBase = slot * (BOLT_SEGMENTS + 2);
      if (bolt) {
        for (let k = 0; k < BOLT_SEGMENTS; k++) {
          const visible = (k + 1) / BOLT_SEGMENTS <= head + 1e-6 ? 1 : 0;
          const v = (slot * BOLT_SEGMENTS + k) * 2;
          linePosition.setXYZ(v, path[k]!.x, path[k]!.y, path[k]!.z);
          linePosition.setXYZ(v + 1, path[k + 1]!.x, path[k + 1]!.y, path[k + 1]!.z);
          lineAlpha.setX(v, visible * fade);
          lineAlpha.setX(v + 1, visible * fade);
        }
        for (let k = 0; k <= BOLT_SEGMENTS; k++) {
          const visible = k / BOLT_SEGMENTS <= head + 1e-6 ? 1 : 0;
          glowPosition.setXYZ(glowBase + k, path[k]!.x, path[k]!.y, path[k]!.z);
          glowAlpha.setX(glowBase + k, visible * fade * 0.35);
          glowSize.setX(glowBase + k, 0.09);
        }
      }
      // Bright spark at the travelling head (bolts) or a soft comet (thinking pulses).
      const headPoint = this.curvePoint(discharge.edge, reversed ? 1 - head : head, this.tmp);
      glowPosition.setXYZ(glowBase + BOLT_SEGMENTS + 1, headPoint.x, headPoint.y, headPoint.z);
      glowAlpha.setX(glowBase + BOLT_SEGMENTS + 1, bolt ? (head < 1 ? 1 : fade * 0.6) : 0.55 * Math.sin(Math.PI * head));
      glowSize.setX(glowBase + BOLT_SEGMENTS + 1, bolt ? 0.2 : 0.14);
    });
    for (const attribute of [linePosition, lineAlpha, glowPosition, glowAlpha, glowSize]) attribute.needsUpdate = true;
  }

  /** Screen positions (css px) of all nodes for the HTML label overlay. */
  project(width: number, height: number, out: ProjectedNode[]): ProjectedNode[] {
    out.length = 0;
    const graph = this.graph;
    if (!graph) return out;
    this.scene.updateMatrixWorld();
    const centre = this.tmp.set(0, 0, 0).applyMatrix4(this.spin.matrixWorld).applyMatrix4(this.camera.matrixWorldInverse).z;
    const world = new THREE.Vector3(), view = new THREE.Vector3();
    graph.nodes.forEach((node, index) => {
      world.set(node.x, node.y, node.z).applyMatrix4(this.spin.matrixWorld);
      // View space looks down -z: nearer than the centre means a larger z, i.e. depth < 0.
      const depth = centre - view.copy(world).applyMatrix4(this.camera.matrixWorldInverse).z;
      world.project(this.camera);
      out.push({ index, x: (world.x + 1) / 2 * width, y: (1 - world.y) / 2 * height, depth });
    });
    return out;
  }

  get memoryGraph(): VoiceMemoryGraph | null { return this.graph; }

  dispose(): void {
    this.setGraph(null);
    for (const object of [this.boltLines, this.boltGlow, this.dust]) {
      object.geometry.dispose();
      (object.material as THREE.Material).dispose();
    }
  }
}
