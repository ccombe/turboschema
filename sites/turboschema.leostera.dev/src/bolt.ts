/**
 * The turboschema mark (public/turboschema.svg), drawn on a canvas:
 * arrives with a sharp "ZAAP!" lightning strike from above—a forked sky-leader
 * flash, instant white-gold impact strobe, ground shock-arcs & radial spark
 * bursts, snappy squash-and-stretch landing with micro-crackle, then opens its
 * eyes and pops a golden glint. Afterwards it blinks naturally and zaps again
 * periodically or on hover/click. Honors prefers-reduced-motion.
 */
export type Point = readonly [number, number];

export const MARK = {
  size: 96,
  fill: "#f3c84b",
  shade: "#dfa422",
  shine: "#fff1b8",
  hot: "#fffbe6",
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
  /** Forked leader lightning from the sky before/during impact (0..1). */
  leader: number;
  /** Bolt materialization opacity (0..1). */
  alpha: number;
  /** White-hot flash overlay on the bolt right at impact (0..1). */
  flash: number;
  /** Radial spark & ground shock-arc burst progress (0..1, 0 = none). */
  burst: number;
  /** Vertical drop & micro-crackle jitter in SVG units. */
  dx: number;
  dy: number;
  /** Impact squash-and-stretch anchored near the bottom tip. */
  scaleX: number;
  scaleY: number;
  /** Eye openness (0..1). */
  eyes: number;
  /** Star glint pop (0..1). */
  glint: number;
}

export interface Pose {
  dx: number;
  dy: number;
  tilt: number;
  scaleX: number;
  scaleY: number;
  blink: number;
  mood: "happy" | "charge" | "grin";
  /** Electric crackle arcs around the bolt (0..1). */
  crackle: number;
  /** White-hot flash strobe on the bolt (0..1). */
  flash: number;
  /** Radial spark burst progress (0..1, 0 = none). */
  burst: number;
  glintScale: number;
  glintSpin: number;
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
  crackle: 0,
  flash: 0,
  burst: 0,
  glintScale: 1,
  glintSpin: 0,
  sheen: -1,
};

const LEADER_START = 20;
const IMPACT_MS = 105;
const RECOIL_MS = 380;
const EYES_START = IMPACT_MS + 250;
const EYES_MS = 160;
const GLINT_START = EYES_START + 50;
const GLINT_MS = 240;

export const SETTLED_MS = Math.max(
  IMPACT_MS + RECOIL_MS,
  EYES_START + EYES_MS,
  GLINT_START + GLINT_MS,
);
export const BLINK_MS = 150;
export const ZAP_MS = 1350;

const clamp = (value: number) => Math.min(1, Math.max(0, value));
const easeOut = (value: number) => 1 - (1 - clamp(value)) ** 3;

export function entrance(ms: number): Entrance {
  if (ms >= SETTLED_MS) {
    return {
      leader: 0,
      alpha: 1,
      flash: 0,
      burst: 0,
      dx: 0,
      dy: 0,
      scaleX: 1,
      scaleY: 1,
      eyes: 1,
      glint: 1,
    };
  }

  // Phase 1: jagged sky leader flashes down (20..105ms)
  if (ms < IMPACT_MS) {
    const p = clamp((ms - LEADER_START) / (IMPACT_MS - LEADER_START));
    return {
      leader: p,
      alpha: p > 0.72 ? (p - 0.72) / 0.28 : 0,
      flash: p > 0.72 ? 1 : 0,
      burst: 0,
      dx: p > 0.72 ? (p < 0.86 ? -2 : 2) : 0,
      dy: -16 * (1 - p),
      scaleX: 0.68,
      scaleY: 1.38,
      eyes: 0,
      glint: 0,
    };
  }

  // Phase 2: ZAAP! instant strike impact, flash strobe, spark burst & recoil (105..485ms)
  const since = ms - IMPACT_MS;
  const p = clamp(since / RECOIL_MS);

  // Brief lingering leader echo right after impact
  const leader = since < 95 ? 1 - since / 95 : 0;
  // Two-beat electric white-gold strobe (0..130ms)
  const flash =
    since < 55
      ? 1 - (since / 55) * 0.45
      : since < 90
        ? 0.9
        : since < 165
          ? 0.9 * (1 - (since - 90) / 75)
          : 0;
  // Outward spark burst & ground shock-arcs (0..260ms)
  const burst = since < 260 ? since / 260 : 0;

  // Snappy landing squash (wide/flat right at impact) springing back to (1, 1)
  let scaleX = 1;
  let scaleY = 1;
  if (since < 45) {
    const q = since / 45;
    scaleX = 0.72 + 0.56 * q;
    scaleY = 1.32 - 0.58 * q;
  } else {
    const q = clamp((since - 45) / (RECOIL_MS - 45));
    const wave = Math.exp(-6.2 * q) * Math.cos(q * Math.PI * 2.5);
    scaleX = 1 + 0.26 * wave;
    scaleY = 1 - 0.26 * wave;
  }

  // High-frequency electric crackle jitter that dies out quickly
  const jitterAmp = since < 150 ? (1 - since / 150) * 2.6 : 0;
  const dx = jitterAmp * Math.sin(since * 0.42);
  const dy = jitterAmp * 0.5 * Math.cos(since * 0.55);

  const eyes = easeOut((ms - EYES_START) / EYES_MS);
  const glint = easeOut((ms - GLINT_START) / GLINT_MS);

  return { leader, alpha: 1, flash, burst, dx, dy, scaleX, scaleY, eyes, glint };
}

export function blink(ms: number): number {
  return Math.sin(Math.PI * clamp(ms / BLINK_MS));
}

/**
 * Interactive / periodic "ZAAP!" discharge:
 *  - 0..26%: quick electric charge-up with > < eyes & crackling arcs
 *  - 26..48%: sharp ZAAP strobe flash, radial spark burst & crisp squash-recoil
 *  - 48..100%: proud ^ ^ grin, spinning star glint, bouncing cleanly to STILL
 */
export function zap(ms: number): Pose {
  const t = clamp(ms / ZAP_MS);
  if (t <= 0 || t >= 1) return STILL;

  if (t < 0.26) {
    const p = t / 0.26;
    const buzz = Math.sin(p * Math.PI * 8) * 1.8 * p;
    return {
      dx: buzz,
      dy: 1.6 * p,
      tilt: -0.09 * p + buzz * 0.03,
      scaleX: 1 + 0.1 * p,
      scaleY: 1 - 0.1 * p,
      blink: 0,
      mood: "charge",
      crackle: Math.sin(Math.PI * p),
      flash: p > 0.8 ? (p - 0.8) * 2.5 : 0,
      burst: 0,
      glintScale: 1 - 0.3 * p,
      glintSpin: -0.5 * p,
      sheen: -1,
    };
  }

  if (t < 0.48) {
    const p = (t - 0.26) / 0.22;
    const snap = Math.sin(Math.PI * p);
    const strobe = p < 0.25 ? 1 : p < 0.42 ? 0.3 : p < 0.58 ? 0.85 : 0.85 * (1 - (p - 0.58) / 0.42);
    return {
      dx: (1 - p) * 2.2 * Math.sin(p * Math.PI * 6),
      dy: -4.2 * snap,
      tilt: 0.13 * snap,
      scaleX: 1 - 0.16 * snap,
      scaleY: 1 + 0.18 * snap,
      blink: 0,
      mood: "grin",
      crackle: 1 - p,
      flash: clamp(strobe),
      burst: p,
      glintScale: 0.7 + 0.65 * snap,
      glintSpin: 1.8 * p,
      sheen: p,
    };
  }

  const p = (t - 0.48) / 0.52;
  const decay = Math.exp(-5 * p);
  const bounce = decay * Math.sin(p * Math.PI * 2.5);
  return {
    dx: 0,
    dy: 0,
    tilt: 0.04 * bounce,
    scaleX: 1 + 0.12 * bounce,
    scaleY: 1 - 0.12 * bounce,
    blink: 0,
    mood: p < 0.58 ? "grin" : "happy",
    crackle: 0,
    flash: 0,
    burst: 0,
    glintScale: 1 + 0.22 * Math.sin(Math.PI * clamp(p * 1.4)),
    glintSpin: 1.8 * (1 - easeOut(p)),
    sheen: -1,
  };
}

interface Shapes {
  readonly bolt: Path2D;
  readonly shade: Path2D;
  readonly shine: Path2D;
  readonly glint: Path2D;
}

function drawSkyLeader(ctx: CanvasRenderingContext2D, strength: number): void {
  if (strength <= 0.02) return;
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  // Soft golden corona behind the strike column
  ctx.globalAlpha = strength * 0.45;
  ctx.strokeStyle = MARK.spark;
  ctx.lineWidth = 10;
  ctx.beginPath();
  ctx.moveTo(60, -6);
  ctx.lineTo(44, 28);
  ctx.lineTo(54, 42);
  ctx.lineTo(38, 84);
  ctx.stroke();

  // Sharp jagged white-gold core leader + tiny fork branch
  ctx.globalAlpha = Math.min(1, strength * 1.2);
  ctx.strokeStyle = MARK.hot;
  ctx.lineWidth = 3.2;
  ctx.beginPath();
  ctx.moveTo(60, -6);
  ctx.lineTo(44, 28);
  ctx.lineTo(54, 42);
  ctx.lineTo(38, 84);
  ctx.moveTo(48, 22);
  ctx.lineTo(32, 34);
  ctx.lineTo(25, 31);
  ctx.moveTo(52, 46);
  ctx.lineTo(68, 56);
  ctx.stroke();

  ctx.restore();
}

function drawBurst(ctx: CanvasRenderingContext2D, progress: number): void {
  if (progress <= 0.01 || progress >= 1) return;
  const fade = 1 - progress;
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.globalAlpha = fade;

  // Ground impact shock-sparks fanning out from tip (38, 84)
  const spread = 6 + progress * 24;
  const len = 6 + (1 - progress) * 5;
  const groundAngles = [-Math.PI * 0.88, -Math.PI * 0.72, -Math.PI * 0.28, -Math.PI * 0.12];
  ctx.strokeStyle = MARK.ink;
  ctx.lineWidth = 2.4;
  for (const ang of groundAngles) {
    const x1 = 38 + Math.cos(ang) * spread;
    const y1 = 84 + Math.sin(ang) * (spread * 0.55);
    const x2 = x1 + Math.cos(ang) * len;
    const y2 = y1 + Math.sin(ang) * (len * 0.55);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }

  // Mini jagged electric zig-zag sparks bursting from the bolt's sides
  const sideSparks: readonly [Point, Point, Point][] = [
    [[24, 44], [14 - progress * 8, 38 - progress * 5], [10 - progress * 10, 44 - progress * 6]],
    [[70, 38], [80 + progress * 7, 32 - progress * 4], [84 + progress * 9, 39 - progress * 5]],
    [[64, 62], [74 + progress * 8, 66 + progress * 5], [78 + progress * 10, 61 + progress * 6]],
  ];
  ctx.strokeStyle = MARK.shade;
  ctx.lineWidth = 2.2;
  for (const [a, b, c] of sideSparks) {
    ctx.beginPath();
    ctx.moveTo(a[0], a[1]);
    ctx.lineTo(b[0], b[1]);
    ctx.lineTo(c[0], c[1]);
    ctx.stroke();
  }

  // Ground impact ring flash right beneath the tip
  ctx.strokeStyle = MARK.spark;
  ctx.lineWidth = 2.5 * fade;
  ctx.beginPath();
  ctx.ellipse(38, 85, 8 + progress * 20, 2.5 + progress * 4, 0, 0, 2 * Math.PI);
  ctx.stroke();

  ctx.restore();
}

function drawCrackle(ctx: CanvasRenderingContext2D, intensity: number): void {
  if (intensity <= 0.02) return;
  ctx.save();
  ctx.globalAlpha = intensity;
  ctx.strokeStyle = MARK.ink;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.lineWidth = 2;

  // Tiny forked electric zaps dancing around the charging bolt
  ctx.beginPath();
  ctx.moveTo(20, 34);
  ctx.lineTo(13, 30);
  ctx.lineTo(16, 24);
  ctx.moveTo(74, 48);
  ctx.lineTo(82, 44);
  ctx.lineTo(80, 52);
  ctx.moveTo(24, 68);
  ctx.lineTo(16, 72);
  ctx.lineTo(19, 78);
  ctx.stroke();
  ctx.restore();
}

function drawFace(
  ctx: CanvasRenderingContext2D,
  mood: Pose["mood"],
  eyeOpen: number,
): void {
  if (eyeOpen <= 0) return;

  ctx.save();
  ctx.fillStyle = MARK.blush;
  ctx.globalAlpha *= mood === "grin" ? 0.65 : 0.45;
  ctx.beginPath();
  ctx.arc(38.5, 46.5, 2.1, 0, 2 * Math.PI);
  ctx.arc(58.5, 46.5, 2.1, 0, 2 * Math.PI);
  ctx.fill();
  ctx.restore();

  ctx.strokeStyle = MARK.eye;
  ctx.fillStyle = MARK.eye;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  if (mood === "charge") {
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(41, 40.8);
    ctx.lineTo(45, 43);
    ctx.lineTo(41, 45.2);
    ctx.moveTo(56, 40.8);
    ctx.lineTo(52, 43);
    ctx.lineTo(56, 45.2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(48.5, 48.6, 1.8, 0, 2 * Math.PI);
    ctx.fill();
    return;
  }

  if (mood === "grin") {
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
  ctx.setTransform(scale, 0, 0, scale, 0, 0);

  drawSkyLeader(ctx, ent.leader);
  drawBurst(ctx, Math.max(ent.burst, pose.burst));
  drawCrackle(ctx, pose.crackle);

  if (ent.alpha > 0) {
    ctx.save();
    ctx.globalAlpha = ent.alpha;

    // Anchor squash-and-stretch near the strike tip (42, 82) so landing feels planted!
    ctx.translate(42 + ent.dx + pose.dx, 82 + ent.dy + pose.dy);
    ctx.rotate(pose.tilt);
    ctx.scale(ent.scaleX * pose.scaleX, ent.scaleY * pose.scaleY);
    ctx.translate(-42, -82);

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

    if (pose.sheen >= 0 && pose.sheen <= 1) {
      ctx.save();
      ctx.clip(shapes.bolt);
      const sx = 12 + pose.sheen * 78;
      ctx.fillStyle = "rgba(255, 251, 224, 0.78)";
      ctx.beginPath();
      ctx.moveTo(sx - 8, 8);
      ctx.lineTo(sx + 8, 8);
      ctx.lineTo(sx - 12, 88);
      ctx.lineTo(sx - 28, 88);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }

    // White-gold electric strobe flash on ZAAP impact
    const totalFlash = Math.min(1, ent.flash + pose.flash);
    if (totalFlash > 0.02) {
      ctx.save();
      ctx.globalAlpha *= totalFlash * 0.85;
      ctx.fillStyle = MARK.hot;
      ctx.fill(shapes.bolt);
      ctx.restore();
    }

    ctx.lineWidth = 3;
    ctx.lineJoin = "round";
    ctx.strokeStyle = MARK.ink;
    ctx.stroke(shapes.bolt);

    const eyeOpen = ent.eyes * Math.max(0.1, 1 - pose.blink);
    drawFace(ctx, pose.mood, eyeOpen);
    ctx.restore();
  }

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
 * Strike onto `canvas` with a "ZAAP!" landing, then keep the golden bolt
 * alive while visible: natural blinks, periodic zaps, and a zap on hover/click.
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
      later("blink", 550, false);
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
        if (again) later(kind, kind === "blink" ? between(3000, 6500) : between(6000, 10500));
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
      later("zap", between(4500, 8000));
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
