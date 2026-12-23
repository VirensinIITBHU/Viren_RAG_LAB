import {
  BufferAttribute, BufferGeometry, Color, DynamicDrawUsage, Group, LineBasicMaterial, LineSegments, PerspectiveCamera, Points, Raycaster, Scene,
  ShaderMaterial, Vector2, Vector3, WebGLRenderer,
} from "three";
import { sceneTargets, type SceneMode } from "@/lib/scene-state";

export interface ScenePoint { xyz: [number, number, number] }
export interface SceneColors { /** Points close to the viewer, far away, and near the bottom of the cloud. */ point: string; far: string; low: string; focus: string; mark: string; line: string }

const VERTEX = `
attribute float glow; attribute float focus; attribute float seed;
uniform float time, stir, reveal, scale, near, dimmed;
varying float vGlow, vFocus, vFade, vNear, vLow;
void main() {
  vec3 p = position * reveal;
  float t = time * 1.6 + seed * 6.283;
  p += stir * 0.045 * vec3(sin(t), cos(t * 1.13), sin(t * 0.87)) * (1.0 - glow);
  vec4 view = modelViewMatrix * vec4(p, 1.0);
  float depth = -view.z;
  vGlow = glow; vFocus = focus;
  vNear = 1.0 - smoothstep(near, near + 1.7, depth);
  vLow = smoothstep(0.25, -0.75, (modelMatrix * vec4(p, 0.0)).y);
  vFade = mix(clamp(1.0 - (depth - near) / 2.6, 0.18, 1.0), 1.0, max(glow, focus * 0.6)) * mix(1.0, 0.35, dimmed * (1.0 - max(glow, focus)));
  gl_PointSize = scale * (0.012 + 0.005 * seed + 0.005 * focus + 0.03 * glow) / depth;
  gl_Position = projectionMatrix * view;
  gl_Position.z -= glow * 0.02;
}`;
const FRAGMENT = `
uniform vec3 pointColor, farColor, lowColor, focusColor, markColor; uniform float opacity;
varying float vGlow, vFocus, vFade, vNear, vLow;
void main() {
  float r = length(gl_PointCoord - 0.5) * 2.0;
  float core = mix(1.0, 0.62, vGlow);
  float a = 1.0 - smoothstep(core - 0.18, core, r);
  a = max(a, vGlow * 0.28 * (1.0 - smoothstep(core, 1.0, r)));
  a *= vFade * mix(opacity, 1.0, vGlow);
  if (a < 0.01) discard;
  vec3 tint = mix(mix(farColor, lowColor, vLow), pointColor, vNear * (1.0 - 0.45 * vLow));
  gl_FragColor = vec4(mix(mix(tint, focusColor, vFocus), markColor, vGlow), a);
  #include <colorspace_fragment>
}`;

const FOV = 40;
const HALF_VIEW = Math.tan((FOV * Math.PI) / 360);

/**
 * The cloud of passages behind the app. Setters only change targets; the loop
 * eases towards them, so any change can interrupt any other. Draws at half rate
 * while it only drifts, and not at all when nothing moves.
 */
export class EmbeddingScene {
  onHover: ((index: number | null, x: number, y: number) => void) | null = null;
  onPick: ((index: number) => void) | null = null;

  private renderer: WebGLRenderer;
  private scene = new Scene();
  private camera = new PerspectiveCamera(FOV, 1, 0.05, 50);
  private world = new Group();
  private cloud = new Group();
  private geometry = new BufferGeometry();
  private uniforms = {
    time: { value: 0 }, stir: { value: 0 }, reveal: { value: 0 }, scale: { value: 1 }, near: { value: 2 }, dimmed: { value: 0 }, opacity: { value: 0 },
    pointColor: { value: new Color() }, farColor: { value: new Color() }, lowColor: { value: new Color() }, focusColor: { value: new Color() }, markColor: { value: new Color() },
  };
  private material = new ShaderMaterial({ uniforms: this.uniforms, vertexShader: VERTEX, fragmentShader: FRAGMENT, transparent: true, depthWrite: false });
  private dots = new Points(this.geometry, this.material);
  private lines = new LineSegments(new BufferGeometry(), new LineBasicMaterial({ transparent: true, opacity: 0, depthTest: false }));
  private points: ScenePoint[] = [];

  private mode: SceneMode = "quiet";
  private searching = false;
  private evidence: number[] = [];
  private focused: number[] = [];
  private highlighted: number | null = null;
  private glowTo = new Float32Array(0);
  private focusTo = new Float32Array(0);

  private distance = 3.4;
  private zoomed = 1;
  private shift = new Vector2(0, 0);
  private inset = 0; // how far the free area's centre is from the window's, in half-widths
  private pivot = new Vector3();
  private pivotTo = new Vector3();
  private reach = 0;
  private drawn = 0; // how far the evidence lines have grown
  private velocity = new Vector2();
  private spin = 0;
  private held = false; // once turned by hand, the map stops drifting

  private frame = 0;
  private last = 0;
  private skipped = false;
  private still: boolean;
  private raycaster = new Raycaster();
  private resizer: ResizeObserver;

  constructor(private canvas: HTMLCanvasElement) {
    this.renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: "low-power" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    this.still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.dots.frustumCulled = this.lines.frustumCulled = false;
    this.cloud.add(this.lines, this.dots);
    this.world.add(this.cloud);
    this.world.rotation.set(0.35, 0.5, 0);
    this.scene.add(this.world);
    this.resizer = new ResizeObserver(() => this.resize());
    this.resizer.observe(canvas);
    this.listen();
    this.resize();
  }

  /** Replaces the cloud. `bloom` makes the new one grow from its centre. */
  setPoints(points: ScenePoint[], bloom = true) {
    this.points = points;
    const n = points.length;
    this.geometry.dispose();
    this.geometry = new BufferGeometry();
    this.geometry.setAttribute("position", new BufferAttribute(new Float32Array(points.flatMap((p) => p.xyz)), 3));
    this.geometry.setAttribute("seed", new BufferAttribute(Float32Array.from({ length: n }, (_, i) => (i * 0.618034) % 1), 1));
    for (const name of ["glow", "focus"]) this.geometry.setAttribute(name, new BufferAttribute(new Float32Array(n), 1).setUsage(DynamicDrawUsage));
    this.dots.geometry = this.geometry;
    this.glowTo = new Float32Array(n);
    this.focusTo = new Float32Array(n);
    this.evidence = [];
    this.focused = [];
    this.highlighted = null;
    this.reach = 0;
    this.pivotTo.set(0, 0, 0);
    if (bloom) this.uniforms.reveal.value = this.still ? 1 : 0;
    this.retarget();
  }

  setMode(mode: SceneMode) {
    if (mode === this.mode) return;
    this.mode = mode;
    this.zoomed = 1;
    this.held = false;
    this.velocity.set(0, 0);
    this.canvas.style.touchAction = mode === "map" ? "none" : "";
    this.wake();
  }

  /** Space taken by the sidebar and panel, in pixels: the cloud centres on what is left. */
  setInset(left: number, right: number) {
    this.inset = (left - right) / Math.max(1, this.canvas.clientWidth);
    this.wake();
  }

  setSearching(searching: boolean) {
    this.searching = searching;
    this.wake();
  }

  /** The passages behind an answer. */
  setEvidence(indices: number[]) {
    this.evidence = indices;
    this.drawn = 0;
    this.retarget();
  }

  /** One passage, brighter than the rest of the evidence. */
  highlight(index: number | null) {
    this.highlighted = index;
    this.retarget();
  }

  /** One document: colours its passages and moves to them. */
  focus(indices: number[]) {
    this.focused = indices;
    this.pivotTo.set(0, 0, 0);
    for (const i of indices) this.pivotTo.add(new Vector3(...this.points[i].xyz).divideScalar(indices.length));
    this.reach = Math.max(0, ...indices.map((i) => new Vector3(...this.points[i].xyz).distanceTo(this.pivotTo)));
    if (indices.length) this.reach = Math.max(0.1, this.reach);
    this.zoomed = 1;
    this.retarget();
  }

  setColors(c: SceneColors) {
    this.uniforms.pointColor.value.set(c.point);
    this.uniforms.farColor.value.set(c.far);
    this.uniforms.lowColor.value.set(c.low);
    this.uniforms.focusColor.value.set(c.focus);
    this.uniforms.markColor.value.set(c.mark);
    this.lines.material.color.set(c.line);
    this.wake();
  }

  reset() {
    this.zoomed = 1;
    this.velocity.set(0, 0);
    this.world.rotation.set(0.35, 0.5, 0);
    this.wake();
  }

  rotate(x: number, y: number) {
    this.turn(x, y);
    this.wake();
  }

  zoom(factor: number) {
    this.zoomed = Math.max(0.35, Math.min(2.4, this.zoomed * factor));
    this.wake();
  }

  dispose() {
    cancelAnimationFrame(this.frame);
    this.frame = -1;
    this.resizer.disconnect();
    this.geometry.dispose();
    this.material.dispose();
    this.lines.geometry.dispose();
    this.lines.material.dispose();
    this.renderer.dispose();
  }

  private turn(x: number, y: number) {
    this.world.rotation.x = Math.max(-1.5, Math.min(1.5, this.world.rotation.x + x));
    this.world.rotation.y += y;
  }

  private retarget() {
    this.focusTo.fill(0);
    for (const i of this.focused) this.focusTo[i] = 1;
    this.glowTo.fill(0);
    const single = this.highlighted !== null;
    for (const i of this.evidence) this.glowTo[i] = single ? 0.55 : 0.8;
    if (this.highlighted !== null) this.glowTo[this.highlighted] = 1.25;
    this.wake();
  }

  private resize() {
    const { clientWidth: w, clientHeight: h } = this.canvas;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.uniforms.scale.value = (h * this.renderer.getPixelRatio()) / HALF_VIEW / 2;
    this.wake();
  }

  private wake() {
    if (this.frame) return;
    this.last = performance.now();
    this.frame = requestAnimationFrame(this.tick);
  }

  private tick = (now: number) => {
    this.frame = 0;
    const target = sceneTargets({ mode: this.mode, searching: this.searching, evidence: this.evidence.length, focused: this.reach });
    const dt = Math.min(0.05, (now - this.last) / 1000);
    let moving = false;
    /** Eases a value; everything arrives within about half a second. */
    const ease = (from: number, to: number, speed = 7) => {
      if (this.still || Math.abs(to - from) < 0.001) return to;
      moving = true;
      return from + (to - from) * (1 - Math.exp(-speed * dt));
    };
    const u = this.uniforms;

    u.opacity.value = ease(u.opacity.value, target.opacity);
    u.stir.value = ease(u.stir.value, this.still ? 0 : target.stir, 4);
    u.reveal.value = ease(u.reveal.value, 1, 3.2);
    u.dimmed.value = ease(u.dimmed.value, this.focused.length ? 1 : 0);
    this.distance = ease(this.distance, target.distance * this.zoomed, 5);
    this.shift.set(ease(this.shift.x, target.x + this.inset, 5), ease(this.shift.y, target.y, 5));
    this.pivot.set(ease(this.pivot.x, this.pivotTo.x, 5), ease(this.pivot.y, this.pivotTo.y, 5), ease(this.pivot.z, this.pivotTo.z, 5));
    for (const [name, to] of [["glow", this.glowTo], ["focus", this.focusTo]] as const) {
      const attribute = this.geometry.getAttribute(name) as BufferAttribute | undefined;
      if (!attribute) continue;
      const values = attribute.array as Float32Array;
      let changed = false;
      for (let i = 0; i < values.length; i++) {
        if (values[i] === to[i]) continue;
        values[i] = ease(values[i], to[i], 8);
        changed = true;
      }
      if (changed) attribute.needsUpdate = true;
    }
    this.growLines(ease);

    if (Math.abs(this.velocity.x) + Math.abs(this.velocity.y) > 0.0004) {
      moving = true;
      this.turn(this.velocity.x, this.velocity.y);
      this.velocity.multiplyScalar(0.92);
    }
    this.spin = ease(this.spin, this.still || this.held ? 0 : target.spin, 3);
    const drifting = this.spin > 0 && this.points.length > 0;

    // Half rate while only drifting: the motion is slow and sits behind text.
    this.skipped = drifting && !moving && !this.skipped;
    if (!this.skipped) {
      this.last = now;
      this.world.rotation.y += this.spin * dt;
      u.time.value += dt;
      const z = this.distance * Math.max(1, 0.9 / this.camera.aspect);
      this.camera.position.z = z;
      u.near.value = z - 0.8;
      this.world.position.set(this.shift.x * HALF_VIEW * z * this.camera.aspect, this.shift.y * HALF_VIEW * z, 0);
      this.cloud.position.copy(this.pivot).negate();
      this.renderer.render(this.scene, this.camera);
    }
    if (moving || drifting || u.stir.value > 0) this.frame = requestAnimationFrame(this.tick);
  };

  /** Lines from the centre of the evidence out to each passage. */
  private growLines(ease: (from: number, to: number, speed?: number) => number) {
    const shown = this.evidence.length > 1;
    this.lines.material.opacity = ease(this.lines.material.opacity, shown ? (this.mode === "map" ? 0.7 : 0.35) : 0);
    if (!shown || this.drawn === 1) return;
    this.drawn = ease(this.drawn, 1, 6);
    const hits = this.evidence.map((i) => new Vector3(...this.points[i].xyz));
    const centre = hits.reduce((sum, v) => sum.add(v), new Vector3()).divideScalar(hits.length);
    const ends = hits.flatMap((v) => [...centre.toArray(), ...centre.clone().lerp(v, this.drawn).toArray()]);
    this.lines.geometry.dispose();
    this.lines.geometry = new BufferGeometry();
    this.lines.geometry.setAttribute("position", new BufferAttribute(new Float32Array(ends), 3));
  }

  private hit(e: PointerEvent): number | null {
    if (!this.points.length) return null;
    const r = this.canvas.getBoundingClientRect();
    this.raycaster.setFromCamera(new Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), this.camera);
    this.raycaster.params.Points.threshold = 0.035;
    const weight = (i: number) => this.glowTo[i] * 4 + this.focusTo[i] * 2;
    const found = this.raycaster.intersectObject(this.dots)
      .sort((a, b) => weight(b.index!) - weight(a.index!) || (a.distanceToRay ?? 0) - (b.distanceToRay ?? 0))[0];
    return found?.index ?? null;
  }

  private listen() {
    let drag: { x: number; y: number; moved: number } | null = null;
    const pointers = new Map<number, { x: number; y: number }>();
    let spread = 0;
    const on = <K extends keyof HTMLElementEventMap>(type: K, run: (e: HTMLElementEventMap[K]) => void, options?: AddEventListenerOptions) =>
      this.canvas.addEventListener(type, (e) => this.mode === "map" && run(e), options);
    const gap = () => {
      const [a, b] = [...pointers.values()];
      return Math.hypot(a.x - b.x, a.y - b.y);
    };
    on("pointerdown", (e) => {
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 2) spread = gap();
      drag = { x: e.clientX, y: e.clientY, moved: 0 };
      this.held = true;
      this.velocity.set(0, 0);
      this.canvas.setPointerCapture(e.pointerId);
    });
    on("pointermove", (e) => {
      if (!drag) return this.onHover?.(this.hit(e), e.clientX, e.clientY);
      if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 2) { // pinch
        const next = gap();
        if (spread) this.zoom(spread / next);
        spread = next;
        drag.moved = 99;
        return;
      }
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      drag = { x: e.clientX, y: e.clientY, moved: drag.moved + Math.abs(dx) + Math.abs(dy) };
      if (drag.moved < 4) return;
      this.onHover?.(null, 0, 0);
      this.velocity.set(dy * 0.005, dx * 0.005);
      this.wake();
    });
    const end = (e: PointerEvent) => {
      pointers.delete(e.pointerId);
      if (e.type === "pointerup" && drag && drag.moved < 4) {
        const index = this.hit(e);
        if (index !== null) this.onPick?.(index);
      }
      drag = null;
    };
    on("pointerup", end);
    on("pointercancel", end);
    on("pointerleave", () => this.onHover?.(null, 0, 0));
    on("wheel", (e) => {
      e.preventDefault();
      this.zoom(Math.exp(e.deltaY * 0.001));
    }, { passive: false });
  }
}
