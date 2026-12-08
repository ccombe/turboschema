/**
 * The turboschema mark (public/turboschema.svg), drawn on a canvas:
 * a cheerful golden lightning bolt that zips in from above, lands with a
 * springy squash-and-stretch bounce, opens its eyes, and pops a golden glint.
 * Afterwards it blinks naturally and every few seconds (or on hover/click)
 * charges up with tiny crackling sparks, zips forward with a happy grin, and
 * flashes a star glint. Draws only while something moves; honors reduced motion.
 */
export type Point = readonly [number, number];

export const MARK = {
  size: 96,
  fill: "#f3c84b",
  shade: "#dfa422",
  shine: "#fff1b8",
  ink: "#6e4b10",
  eye: "#3a2809",
  blush: "#e89a5a",
  spark: "#f7da73",
} as const;

export const BOLT_PATH = "M56 12 24 52h20l-6 32 34-43H51l5-29Z";
export const SHADE_PATH = "M51 41h21L38 84l6-32h7V41Z";
export const SHINE_PATH = "M55 15 28 50h10l15-24 2-11Z";
export const GLINT_PATH =
  "M77 17c.6 3.2 1.6 4.2 4.8 4.8-3.2.6-4.2 1.6-4.8 4.8-.6-3.2-1.6-4.2-4.8-4.8 3.2-.6 4.2-1.6 4.8-4.8Z";

export interface Entrance {
  /** Drop-in vertical offset in SVG units (0 when settled). */
  dropY: number;
  /** Scale X/Y for landing squash-and-stretch (1 when settled). */
  scaleX: number;
  scaleY: number;
  /** Overall opacity (1 when settled). */
  alpha: number;
  /** Eye openness from 0 to 1. */
  eyes: number;
  /** Initial sparkle pop (0..1). */
  glint: number;
}

export interface Pose {
  /** Horizontal & vertical nudge in SVG units. */
  dx: number;
  dy: number;
  /** Tilt angle in radians around the bolt's center. */
  tilt: number;
  /** Squash-and-stretch multipliers. */
  scaleX: number;
  scaleY: number;
  /** 0 with eyes open, 1 shut. */
  blink: number;
  /** Current expression during a zap cycle. */
  mood: "happy" | "charge" | "grin";
  /** Intensity of crackling sparks & speed lines (0..1). */
  sparks: number;
  /** Glint scale (0..1.25). */
  glintScale: number;
  /** Glint rotation in radians. */
  glintSpin: number;
  /** Sheen sweep position (-1..2, visible in 0..1). */
  sheen: number;
}

export const STILL: Pose = {
  dx: 0,
  dy: 0,
  tilt: 0,
  scaleX: 1,
  scaleY: 1,
  blink: 0,
  mood: "happy",
  sparks: 0,
  glintScale: 1,
  glintSpin: 0,
  sheen: -1,
};

const DROP_START = 40;
const DROP_MS = 280;
const BOUNCE_MS = 460;
const EYES_START = DROP_START + DROP_MS + 140;
const EYES_MS = 180;
const GLINT_START = EYES_START + 60;
const GLINT_MS = 260;

export const SETTLED_MS = Math.max(
  DROP_START + DROP_MS + BOUNCE_MS,
  EYES_START + EYES_MS,
  GLINT_START + GLINT_MS,
);
export const BLINK_MS = 160;
export const ZAP_MS = 1550;

const clamp = (value: number) => Math.min(1, Math.max(0, value));
const easeOut = (value: number) => 1 - (1 - clamp(value)) ** 3;
const easeIn = (value: number) => clamp(value) ** 2;

export function entrance(ms: number): Entrance {
  if (ms >= SETTLED_MS) {
    return { dropY: 0, scaleX: 1, scaleY: 1, alpha: 1, eyes: 1, glint: 1 };
  }
  const dropT = clamp((ms - DROP_START) / DROP_MS);
  const dropY = -36 * (1 - easeIn(dropT));
  const alpha = clamp((ms - DROP_START) / 90);

  let scaleX = 1;
  let scaleY = 1;
  if (dropT < 1) {
    // Stretched slightly while zipping down
    scaleX = 0.88 + 0.12 * (1 - dropT);
    scaleY = 1.14 - 0.14 * (1 - dropT);
  } else {
    const bounceT = clamp((ms - (DROP_START + DROP_MS)) / BOUNCE_MS);
    const wave = Math.exp(-5.2 * bounceT) * Math.sin(bounceT * Math.PI * 2.5);
    scaleX = 1 + 0.22 * wave;
    scaleY = 1 - 0.22 * wave;
  }

  const eyes = easeOut((ms - EYES_START) / EYES_MS);
  const glint = easeOut((ms - GLINT_START) / GLINT_MS);
  return { dropY, scaleX, scaleY, alpha, eyes, glint };
}

export function blink(ms: number): number {
  return Math.sin(Math.PI * clamp(ms / BLINK_MS));
}

/**
 * A playful turbo zap:
 *  - 0..420ms: leans back, wiggles with excited > < eyes & tiny sparks
 *  - 420..760ms: zips forward with golden sheen, speed lines, squash-and-stretch
 *  - 760..1550ms: happy ^ ^ grin with spinning star glint, settling smoothly to rest
 */
export function zap(ms: number): Pose {
  const t = clamp(ms / ZAP_MS);
  if (t <= 0 || t >= 1) return STILL;

  // Phase 1: charge up (0..0.30)
  if (t < 0.3) {
    const p = t / 0.3;
    const wiggle = Math.sin(p * Math.PI * 5) * 0.065 * p;
    return {
      dx: -2.2 * p,
      dy: 1.5 * p,
      tilt: -0.1 * p + wiggle,
      scaleX: 1 + 0.08 * p,
      scaleY: 1 - 0.08 * p,
      blink: 0,
      mood: "charge",
      sparks: Math.sin(Math.PI * p),
      glintScale: 1 - 0.35 * p,
      glintSpin: -0.4 * p,
      sheen: -1,
    };
  }

  // Phase 2: turbo surge forward (0.30..0.54)
  if (t < 0.54) {
    const p = (t - 0.3) / 0.24;
    const surge = Math.sin(Math.PI * p);
    return {
      dx: -2.2 * (1 - p) + 4.5 * surge,
      dy: -3.2 * surge,
      tilt: 0.14 * surge,
      scaleX: 1 - 0.12 * surge,
      scaleY: 1 + 0.14 * surge,
      blink: 0,
      mood: "grin",
      sparks: surge,
      glintScale: 0.65 + 0.65 * surge,
      glintSpin: 1.4 * p,
      sheen: p,
    };
  }

  // Phase 3: proud bouncy settle with happy ^ ^ grin (0.54..1.0)
  const p = (t - 0.54) / 0.46;
  const decay = Math.exp(-4.5 * p);
  const wobble = decay * Math.sin(p * Math.PI * 2);
  return {
    dx: 0,
    dy: 0,
    tilt: 0.05 * wobble,
    scaleX: 1 + 0.09 * wobble,
    scaleY: 1 - 0.09 * wobble,
    blink: 0,
    mood: p < 0.62 ? "grin" : "happy",
    sparks: 0,
    glintScale: 1 + 0.25 * Math.sin(Math.PI * clamp(p * 1.4)),
    glintSpin: 1.4 * (1 - easeOut(p)),
    sheen: -1,
  };
}

interface Shapes {
  readonly bolt: Path2D;
  readonly shade: Path2D;
  readonly shine: Path2D;
  readonly glint: Path2D;
}

function drawFace(
  ctx: CanvasRenderingContext2D,
  mood: Pose["mood"],
  eyeOpen: number,
): void {
  if (eyeOpen <= 0) return;

  // Soft rosy cheeks
  ctx.fillStyle = MARK.blush;
  ctx.globalAlpha *= mood === "grin" ? 0.65 : 0.45;
  ctx.beginPath();
  ctx.arc(38.5, 46.5, 2.1, 0, 2 * Math.PI);
  ctx.arc(58.5, 46.5, 2.1, 0, 2 * Math.PI);
  ctx.fill();
  ctx.globalAlpha = 1;

  ctx.strokeStyle = MARK.eye;
  ctx.fillStyle = MARK.eye;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  if (mood === "charge") {
    // Excited > < eyes
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(41, 40.8);
    ctx.lineTo(45, 43);
    ctx.lineTo(41, 45.2);
    ctx.moveTo(56, 40.8);
    ctx.lineTo(52, 43);
    ctx.lineTo(56, 45.2);
    ctx.stroke();
    // Determined little 'o' / grin
    ctx.beginPath();
    ctx.arc(48.5, 48.6, 1.8, 0, 2 * Math.PI);
    ctx.fill();
    return;
  }

  if (mood === "grin") {
    // Joyful ^ ^ eyes + wide smile
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(41, 43.8);
    ctx.quadraticCurveTo(43.5, 39.8, 46, 43.8);
    ctx.moveTo(51, 43.8);
    ctx.quadraticCurveTo(53.5, 39.8, 56, 43.8);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(44.5, 47.4);
    ctx.quadraticCurveTo(48.5, 52.8, 52.5, 47.4);
    ctx.quadraticCurveTo(48.5, 48.6, 44.5, 47.4);
    ctx.fill();
    return;
  }

  // Happy resting eyes (with blink) + cute curved smile
  ctx.beginPath();
  ctx.ellipse(43.5, 43, 2.3, 2.3 * eyeOpen, 0, 0, 2 * Math.PI);
  ctx.ellipse(53.5, 43, 2.3, 2.3 * eyeOpen, 0, 0, 2 * Math.PI);
  ctx.fill();

  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(46, 48);
  ctx.quadraticCurveTo(48.5, 51.2, 51, 48);
  ctx.stroke();
}

function drawSparks(ctx: CanvasRenderingContext2D, intensity: number, mood: Pose["mood"]): void {
  if (intensity <= 0.02) return;
  ctx.save();
  ctx.globalAlpha *= intensity;
  ctx.strokeStyle = MARK.ink;
  ctx.lineCap = "round";
  ctx.lineWidth = 2.2;

  if (mood === "charge") {
    // Little crackling electric ticks around the bolt
    ctx.beginPath();
    ctx.moveTo(16, 36);
    ctx.lineTo(10, 32);
    ctx.moveTo(76, 54);
    ctx.lineTo(83, 57);
    ctx.moveTo(22, 70);
    ctx.lineTo(16, 75);
    ctx.stroke();
  } else {
    // Crisp speed lines trailing behind the surge
    ctx.strokeStyle = MARK.shade;
    ctx.lineWidth = 2.8;
    ctx.beginPath();
    ctx.moveTo(10, 44);
    ctx.lineTo(22, 44);
    ctx.moveTo(6, 56);
    ctx.lineTo(20, 56);
    ctx.moveTo(12, 68);
    ctx.lineTo(23, 68);
    ctx.stroke();
  }
  ctx.restore();
}

/** Draw one frame onto a square canvas `pixels` wide. */
export function draw(
  ctx: CanvasRenderingContext2D,
  pixels: number,
  shapes: Shapes,
  ent: Entrance,
  pose: Pose = STILL,
): void {
  const scale = pixels / MARK.size;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, pixels, pixels);
  if (ent.alpha <= 0) return;

  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.globalAlpha = ent.alpha;

  drawSparks(ctx, pose.sparks, pose.mood);

  // Bolt body + face transformed around its visual center (48, 50)
  ctx.save();
  ctx.translate(48 + pose.dx, 50 + ent.dropY + pose.dy);
  ctx.rotate(pose.tilt);
  ctx.scale(ent.scaleX * pose.scaleX, ent.scaleY * pose.scaleY);
  ctx.translate(-48, -50);

  ctx.fillStyle = MARK.fill;
  ctx.fill(shapes.bolt);

  ctx.save();
  ctx.globalAlpha *= 0.55;
  ctx.fillStyle = MARK.shade;
  ctx.fill(shapes.shade);
  ctx.restore();

  ctx.save();
  ctx.globalAlpha *= 0.65;
  ctx.fillStyle = MARK.shine;
  ctx.fill(shapes.shine);
  ctx.restore();

  // Golden gleam sweep across the bolt during a turbo surge
  if (pose.sheen >= 0 && pose.sheen <= 1) {
    ctx.save();
    ctx.clip(shapes.bolt);
    const sx = 12 + pose.sheen * 78;
    ctx.fillStyle = "rgba(255, 250, 220, 0.72)";
    ctx.beginPath();
    ctx.moveTo(sx - 8, 8);
    ctx.lineTo(sx + 8, 8);
    ctx.lineTo(sx - 12, 88);
    ctx.lineTo(sx - 28, 88);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  ctx.lineWidth = 3;
  ctx.lineJoin = "round";
  ctx.strokeStyle = MARK.ink;
  ctx.stroke(shapes.bolt);

  const eyeOpen = ent.eyes * Math.max(0.1, 1 - pose.blink);
  drawFace(ctx, pose.mood, eyeOpen);
  ctx.restore();

  // 4-point golden star glint at top-right (77, 21.8)
  const gScale = ent.glint * pose.glintScale;
  if (gScale > 0.02) {
    ctx.save();
    ctx.translate(77, 21.8);
    ctx.rotate(pose.glintSpin);
    ctx.scale(gScale, gScale);
    ctx.translate(-77, -21.8);
    ctx.fillStyle = MARK.spark;
    ctx.strokeStyle = MARK.ink;
    ctx.lineWidth = 1.3;
    ctx.lineJoin = "round";
    ctx.fill(shapes.glint);
    ctx.stroke(shapes.glint);
    ctx.restore();
  }

  ctx.globalAlpha = 1;
}

type Moment = { kind: "zap" | "blink"; at: number };
const LASTS = { zap: ZAP_MS, blink: BLINK_MS };
const between = (low: number, high: number) => low + Math.random() * (high - low);

/**
 * Animate the golden bolt on `canvas`, keeping it alive while visible:
 * natural blinks, periodic playful turbo zaps, and a zap on hover/click.
 * Returns a cleanup function that stops all timers and listeners.
 */
export function animateBolt(
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
): () => void {
  const shapes: Shapes = {
    bolt: new Path2D(BOLT_PATH),
    shade: new Path2D(SHADE_PATH),
    shine: new Path2D(SHINE_PATH),
    glint: new Path2D(GLINT_PATH),
  };
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let pixels = 0;
  let born: number | undefined;
  let settled = still;
  let moments: Moment[] = [];
  let frame = 0;
  let timers: number[] = [];
  let onscreen = true;
  let alive = false;

  const render = (now: number) => {
    const age = settled ? SETTLED_MS : born === undefined ? 0 : now - born;
    let pose = STILL;
    for (const moment of moments) {
      const since = now - moment.at;
      pose =
        moment.kind === "zap"
          ? { ...zap(since), blink: pose.blink }
          : { ...pose, blink: blink(since) };
    }
    draw(ctx, pixels, shapes, entrance(age), pose);
  };

  const tick = () => {
    frame = 0;
    const now = performance.now();
    born ??= now;
    moments = moments.filter((m) => now - m.at < LASTS[m.kind]);
    if (!settled && now - born >= SETTLED_MS) {
      settled = true;
      live();
      later("blink", 600, false);
    }
    render(now);
    if (!settled || moments.length > 0) frame = requestAnimationFrame(tick);
  };

  const begin = (kind: Moment["kind"]) => {
    if (moments.some((m) => m.kind === kind)) return;
    moments.push({ kind, at: performance.now() });
    frame ||= requestAnimationFrame(tick);
  };

  const later = (kind: Moment["kind"], ms: number, again = true) => {
    timers.push(
      window.setTimeout(() => {
        begin(kind);
        if (again) later(kind, kind === "blink" ? between(3000, 6500) : between(6500, 11000));
      }, ms),
    );
  };

  const live = () => {
    const visible = onscreen && document.visibilityState === "visible";
    if (still || !settled || visible === alive) return;
    alive = visible;
    timers.forEach((t) => clearTimeout(t));
    timers = [];
    if (alive) {
      later("blink", between(2800, 6000));
      later("zap", between(4800, 8500));
    }
  };

  const resize = (size: number) => {
    if (size === pixels || size === 0) return;
    pixels = canvas.width = canvas.height = size;
    render(performance.now());
  };
  const measure = () => resize(Math.round(canvas.clientWidth * devicePixelRatio));
  measure();
  const resizes = new ResizeObserver(measure);
  resizes.observe(canvas);

  let ratio: MediaQueryList | undefined;
  const rescale = () => {
    ratio?.removeEventListener("change", rescale);
    ratio = matchMedia(`(resolution: ${devicePixelRatio}dppx)`);
    ratio.addEventListener("change", rescale);
    measure();
  };
  rescale();

  const sight = new IntersectionObserver(([entry]) => {
    onscreen = entry?.isIntersecting ?? true;
    live();
  });
  sight.observe(canvas);
  document.addEventListener("visibilitychange", live);

  const host = canvas.parentElement;
  const triggerZap = () => settled && !still && begin("zap");
  host?.addEventListener("pointerenter", triggerZap);
  host?.addEventListener("click", triggerZap);

  if (!still) frame = requestAnimationFrame(tick);

  return () => {
    cancelAnimationFrame(frame);
    timers.forEach((t) => clearTimeout(t));
    resizes.disconnect();
    ratio?.removeEventListener("change", rescale);
    sight.disconnect();
    document.removeEventListener("visibilitychange", live);
    host?.removeEventListener("pointerenter", triggerZap);
    host?.removeEventListener("click", triggerZap);
  };
}
