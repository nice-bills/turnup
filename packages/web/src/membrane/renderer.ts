// Living Cell Membrane renderer. Imperative and React-free: the app hands it
// target cells in unit space, and it eases, shades and draws them every frame.
// Ported from the approved v2-1 mockup, made data driven.

export interface CellTarget {
  key: string;
  x: number;
  y: number;
  r: number;
  /** Opacity target 0..1 */
  a: number;
  /** Luminous (checked in) 0..1 */
  lum: number;
  /** Liquid level 0..~0.5 (fraction of the cell filled with held CKB) */
  lv: number;
  dashed?: boolean;
  /** Solid thin rim (confirmed without a hold) */
  ring?: boolean;
  l1: string;
  l1s: string;
  l2: string;
  sel?: boolean;
  faint?: boolean;
  nolabel?: boolean;
  /** Orbiting outside the membrane: excluded from the membrane field */
  orbit?: { radius: number; angle: number; speed: number };
}

export interface SceneBounds {
  /** Extra unit-space radius around the origin the fit must include (e.g. orbit ring). */
  extent?: number;
  /** Door scene: one centred pass cell, sets CSS vars for the HTML overlay. */
  door?: boolean;
}

interface CellState {
  key: string;
  x: number;
  y: number;
  r: number;
  a: number;
  lv: number;
  lvv: number;
  lum: number;
  s: number;
  sv: number;
  ph1: number;
  ph2: number;
  ph3: number;
  pulse: number;
  init: boolean;
  t: CellTarget;
}

interface Drop {
  from: string;
  to: string;
  t0: number;
  dur: number;
  bend: { x: number; y: number };
  size: number;
  done?: boolean;
}

interface Float {
  key: string;
  text: string;
  t0: number;
}

const N = 120;
const MS = 0.75;

function smin(a: number, b: number, k: number): number {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}

export class MembraneRenderer {
  private readonly cv: HTMLCanvasElement;
  private readonly stage: HTMLElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly mem: HTMLCanvasElement;
  private readonly mctx: CanvasRenderingContext2D;
  private W = 0;
  private H = 0;
  private DPR = 1;
  private unit = 100;
  private ox = 0;
  private oy = 0;
  private memDirty = true;
  private field: Float32Array | null = null;
  private cells = new Map<string, CellState>();
  private targets: CellTarget[] = [];
  private bounds: SceneBounds = {};
  private hover: string | null = null;
  private geo = new Map<string, { c: CellState; pts: Float32Array }>();
  private drops: Drop[] = [];
  private floats: Float[] = [];
  private holdKey: string | null = null;
  private holdLevel = 0;
  private raf = 0;
  private last = performance.now();
  private readonly reduce: boolean;
  private readonly ro: ResizeObserver;
  private destroyed = false;
  onSelect: ((key: string) => void) | null = null;

  constructor(canvas: HTMLCanvasElement, stage: HTMLElement) {
    this.cv = canvas;
    this.stage = stage;
    const ctx = canvas.getContext('2d');
    this.mem = document.createElement('canvas');
    const mctx = this.mem.getContext('2d');
    if (!ctx || !mctx) throw new Error('Canvas 2D is not available');
    this.ctx = ctx;
    this.mctx = mctx;
    this.reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(stage);
    canvas.addEventListener('pointermove', this.onMove);
    canvas.addEventListener('pointerleave', this.onLeave);
    canvas.addEventListener('click', this.onClick);
    this.resize();
    this.raf = requestAnimationFrame(this.frame);
  }

  destroy(): void {
    this.destroyed = true;
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    this.cv.removeEventListener('pointermove', this.onMove);
    this.cv.removeEventListener('pointerleave', this.onLeave);
    this.cv.removeEventListener('click', this.onClick);
  }

  /** Replace the scene. Cells with matching keys animate between states. */
  setTargets(targets: CellTarget[], bounds: SceneBounds = {}, opts: { reset?: boolean } = {}): void {
    if (opts.reset) {
      this.cells.clear();
      this.drops = [];
      this.floats = [];
    }
    this.targets = targets;
    this.bounds = bounds;
    this.layoutFit();
    this.memDirty = true;
  }

  /** Drive one cell's liquid directly (press-and-hold). null releases control back to the spring. */
  setHold(key: string | null, level: number): void {
    this.holdKey = key;
    this.holdLevel = level;
  }

  pulse(key: string, amount = 1): void {
    const c = this.cells.get(key);
    if (c) c.pulse = Math.min(1, c.pulse + amount);
  }

  /** Recoil + bloom used when a seat locks. */
  snap(key: string): void {
    const c = this.cells.get(key);
    if (!c) return;
    c.sv -= 2.6;
    c.pulse = 1;
  }

  burst(from: string[], to: Array<{ key: string; text?: string }>): void {
    const now = performance.now();
    to.forEach((dst, i) => {
      from.forEach((src, j) => {
        for (let q = 0; q < 4; q++) {
          this.drops.push({
            from: src,
            to: dst.key,
            t0: now + 250 + i * 70 + j * 50 + q * 110,
            dur: this.reduce ? 1 : 950 + Math.random() * 300,
            bend: { x: (Math.random() - 0.5) * this.unit * 0.6, y: (Math.random() - 0.5) * this.unit * 0.6 },
            size: 3.4 + Math.random() * 2.2,
          });
        }
      });
      if (dst.text) this.floats.push({ key: dst.key, text: dst.text, t0: now + 1250 + i * 90 });
    });
  }

  float(key: string, text: string, delay = 0): void {
    this.floats.push({ key, text, t0: performance.now() + delay });
  }

  private resize(): void {
    const r = this.stage.getBoundingClientRect();
    this.W = Math.max(1, Math.round(r.width));
    this.H = Math.max(1, Math.round(r.height));
    this.DPR = Math.min(2, window.devicePixelRatio || 1);
    this.cv.width = this.W * this.DPR;
    this.cv.height = this.H * this.DPR;
    this.layoutFit();
    this.memDirty = true;
    this.cells.forEach((c) => {
      c.init = false;
    });
  }

  private layoutFit(): void {
    const { W, H } = this;
    if (this.bounds.door) {
      this.unit = (Math.min(W, H) * 0.37) / 0.5;
      this.ox = W / 2;
      this.oy = H / 2;
      this.stage.style.setProperty('--pr', `${this.unit * 0.5}px`);
      this.stage.style.setProperty('--px', `${this.ox}px`);
      this.stage.style.setProperty('--py', `${this.oy}px`);
      return;
    }
    let x0 = 1e9;
    let y0 = 1e9;
    let x1 = -1e9;
    let y1 = -1e9;
    for (const s of this.targets) {
      if (s.orbit || s.a <= 0) continue;
      x0 = Math.min(x0, s.x - s.r);
      x1 = Math.max(x1, s.x + s.r);
      y0 = Math.min(y0, s.y - s.r);
      y1 = Math.max(y1, s.y + s.r);
    }
    const ext = this.bounds.extent ?? 0;
    if (ext > 0) {
      x0 = Math.min(x0, -ext);
      x1 = Math.max(x1, ext);
      y0 = Math.min(y0, -ext);
      y1 = Math.max(y1, ext);
    }
    if (x0 > x1) {
      x0 = -1;
      x1 = 1;
      y0 = -1;
      y1 = 1;
    }
    const pad = Math.max(16, Math.min(W, H) * 0.045);
    this.unit = Math.min((W - pad * 2) / (x1 - x0 + 0.16), (H - pad * 2) / (y1 - y0 + 0.16), 300);
    this.ox = W / 2 - ((x0 + x1) / 2) * this.unit;
    this.oy = H / 2 - ((y0 + y1) / 2) * this.unit;
  }

  private rc(t: CellTarget): CellState {
    let c = this.cells.get(t.key);
    if (!c) {
      c = {
        key: t.key,
        x: 0,
        y: 0,
        r: 0,
        a: 0,
        lv: t.lv,
        lvv: 0,
        lum: t.lum,
        s: 1,
        sv: 0,
        ph1: Math.random() * 6.28,
        ph2: Math.random() * 6.28,
        ph3: Math.random() * 6.28,
        pulse: 0,
        init: false,
        t,
      };
      this.cells.set(t.key, c);
    }
    c.t = t;
    return c;
  }

  private targetXY(t: CellTarget, time: number): { x: number; y: number } {
    if (!t.orbit) return { x: t.x, y: t.y };
    const ang = t.orbit.angle + (this.reduce ? 0 : time * t.orbit.speed);
    return { x: Math.cos(ang) * t.orbit.radius, y: Math.sin(ang) * t.orbit.radius };
  }

  private step(c: CellState, t: CellTarget, dt: number, time: number): void {
    const kp = c.init ? 1 - Math.pow(0.0009, dt) : 1;
    const prev = c.x + c.y + c.r + c.a;
    const p = this.targetXY(t, time);
    c.x += (p.x * this.unit + this.ox - c.x) * kp;
    c.y += (p.y * this.unit + this.oy - c.y) * kp;
    c.r += (t.r * this.unit - c.r) * kp;
    c.a += (t.a - c.a) * (c.init ? 1 - Math.pow(0.002, dt) : 1);
    if (!t.orbit && Math.abs(prev - (c.x + c.y + c.r + c.a)) > 0.05) this.memDirty = true;
    c.init = true;
    if (this.holdKey === c.key) {
      // Pressing: the button owns the level, no spring lag.
      c.lvv = (this.holdLevel - c.lv) / Math.max(dt, 1e-3);
      c.lv = this.holdLevel;
    } else {
      c.lvv += ((t.lv - c.lv) * 60 - c.lvv * 11) * dt;
      c.lv += c.lvv * dt;
      if (c.lv < 0 && t.lv === 0) c.lv = Math.max(c.lv, -0.02);
    }
    c.lum += (t.lum - c.lum) * (1 - Math.pow(0.004, dt));
    const target = (this.hover === c.key ? 1.035 : 1) * (t.sel ? 1.02 : 1) + c.pulse * 0.05;
    c.sv += ((target - c.s) * 260 - c.sv * 18) * dt;
    c.s += c.sv * dt;
    c.pulse = Math.max(0, c.pulse - dt * 1.6);
  }

  private frame = (now: number): void => {
    if (this.destroyed) return;
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    const time = now / 1000;
    const { ctx, W, H, DPR } = this;
    if (W > 1 && H > 1) {
      const list = this.targets.map((tg) => {
        const c = this.rc(tg);
        this.step(c, tg, dt, time);
        return c;
      });
      // Drop render state for cells no longer in the scene once faded.
      if (this.cells.size > list.length) {
        const live = new Set(list.map((c) => c.key));
        for (const k of this.cells.keys()) if (!live.has(k)) this.cells.delete(k);
      }
      ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const inMembrane = list.filter((c) => !c.t.orbit);
      if (this.memDirty) {
        this.drawMembrane(inMembrane);
        this.memDirty = false;
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(this.mem, 0, 0, this.mem.width / MS, this.mem.height / MS);
      this.geo.clear();
      for (const c of list) {
        if (c.a < 0.02) continue;
        const pts = this.boundary(c, c.t.orbit ? [c] : inMembrane, time);
        const path = this.pathOf(c, pts);
        this.geo.set(c.key, { c, pts });
        if (c.t.orbit) this.drawOrbitHalo(c);
        this.drawCell(c, path, time);
      }
      this.drawDrops(now);
      for (const c of list) if (c.a >= 0.02 && !c.t.nolabel) this.drawLabel(c);
      this.drawFloats(now);
    }
    this.raf = requestAnimationFrame(this.frame);
  };

  private boundary(c: CellState, list: CellState[], t: number): Float32Array {
    const pts = new Float32Array(N);
    const rr = c.r * c.s * (1 + (this.reduce ? 0 : 0.006 * Math.sin(t * 0.7 + c.ph3)));
    const gap = this.unit * 0.042;
    for (let k = 0; k < N; k++) {
      const th = (k / N) * Math.PI * 2;
      const ct = Math.cos(th);
      const st = Math.sin(th);
      let v = rr * (1.07 + 0.028 * Math.sin(2 * th + c.ph1) + 0.02 * Math.sin(3 * th + c.ph2));
      for (const o of list) {
        if (o === c || o.a < 0.02) continue;
        const dx = o.x - c.x;
        const dy = o.y - c.y;
        const d = Math.hypot(dx, dy);
        const ro = o.r * o.s * 1.07 * Math.min(1, o.a * 1.4);
        const ri = rr * 1.07;
        if (d > ri + ro + gap || d < 1) continue;
        const a = (d * d + ri * ri - ro * ro) / (2 * d);
        const cphi = (ct * dx + st * dy) / d;
        if (cphi > 0.02) {
          const tm = (a - gap / 2) / cphi;
          if (tm < v) v = tm;
        }
      }
      pts[k] = Math.max(v, rr * 0.3);
    }
    for (let pass = 0; pass < 5; pass++) {
      const cp = pts.slice();
      for (let k = 0; k < N; k++) {
        pts[k] = Math.min(cp[k]!, (cp[(k + N - 1) % N]! + cp[k]! * 2 + cp[(k + 1) % N]!) / 4);
      }
      const cp2 = pts.slice();
      for (let k = 0; k < N; k++) {
        pts[k] =
          (cp2[(k + N - 2) % N]! +
            cp2[(k + N - 1) % N]! * 2 +
            cp2[k]! * 3 +
            cp2[(k + 1) % N]! * 2 +
            cp2[(k + 2) % N]!) /
          9;
      }
    }
    return pts;
  }

  private pathOf(c: CellState, pts: Float32Array): Path2D {
    const p = new Path2D();
    const X = (k: number) => c.x + pts[k % N]! * Math.cos((k / N) * Math.PI * 2);
    const Y = (k: number) => c.y + pts[k % N]! * Math.sin((k / N) * Math.PI * 2);
    p.moveTo((X(0) + X(1)) / 2, (Y(0) + Y(1)) / 2);
    for (let k = 1; k <= N; k++) p.quadraticCurveTo(X(k), Y(k), (X(k) + X(k + 1)) / 2, (Y(k) + Y(k + 1)) / 2);
    p.closePath();
    return p;
  }

  private innerShadow(path: Path2D, color: string, blur: number, dx: number, dy: number): void {
    const { ctx, W, H, DPR } = this;
    ctx.save();
    ctx.clip(path);
    const big = new Path2D();
    big.rect(-W, -H, W * 3, H * 3);
    big.addPath(path);
    ctx.shadowColor = color;
    ctx.shadowBlur = blur * DPR;
    ctx.shadowOffsetX = dx * DPR;
    ctx.shadowOffsetY = dy * DPR;
    ctx.fillStyle = '#000';
    ctx.fill(big, 'evenodd');
    ctx.restore();
  }

  private drawMembrane(list: CellState[]): void {
    const mw = Math.ceil(this.W * MS);
    const mh = Math.ceil(this.H * MS);
    if (this.mem.width !== mw || this.mem.height !== mh) {
      this.mem.width = mw;
      this.mem.height = mh;
      this.field = null;
    }
    if (!this.field || this.field.length !== mw * mh) this.field = new Float32Array(mw * mh);
    const field = this.field;
    const img = this.mctx.createImageData(mw, mh);
    const D = img.data;
    const unit = this.unit;
    const pad = unit * 0.1;
    const k = unit * 0.22;
    const src = list
      .filter((c) => c.a > 0.02)
      .map((c) => ({ x: c.x, y: c.y, R: c.r * 1.07 * (0.55 + 0.45 * c.a) + pad * c.a - (1 - c.a) * c.r * 0.5 }));
    if (src.length === 0) {
      this.mctx.clearRect(0, 0, mw, mh);
      return;
    }
    for (let py = 0; py < mh; py++) {
      const Y = (py + 0.5) / MS;
      for (let px = 0; px < mw; px++) {
        const X = (px + 0.5) / MS;
        let d = 1e9;
        for (let i = 0; i < src.length; i++) {
          const s = src[i]!;
          const di = Math.hypot(X - s.x, Y - s.y) - s.R;
          d = i ? smin(d, di, k) : di;
        }
        field[py * mw + px] = d;
      }
    }
    const Lx = -0.62;
    const Ly = -0.78;
    for (let py = 1; py < mh - 1; py++) {
      for (let px = 1; px < mw - 1; px++) {
        const i = py * mw + px;
        const d = field[i]!;
        if (d > 40) continue;
        let nx = field[i + 1]! - field[i - 1]!;
        let ny = field[i + mw]! - field[i - mw]!;
        const nl = Math.hypot(nx, ny) || 1;
        nx /= nl;
        ny /= nl;
        const lit = Math.max(0, nx * Lx + ny * Ly);
        const depth = -d;
        const aIn = Math.min(1, Math.max(0, 0.5 + depth * MS));
        const band = Math.exp(-Math.max(depth, 0) / 7);
        const band2 = Math.exp(-Math.max(depth, 0) / 34);
        const rimR = 42 + 44 * lit;
        const rimG = 51 + 48 * lit;
        const rimB = 36 + 38 * lit;
        const r = 21 + (rimR - 21) * band + 6 * band2;
        const g = 26 + (rimG - 26) * band + 8 * band2;
        const b = 18 + (rimB - 18) * band + 5 * band2;
        const glow = d > 0 ? Math.exp(-d / 3.2) * (0.16 + 0.26 * lit) : 0;
        const A = aIn + (1 - aIn) * glow;
        if (A <= 0.002) continue;
        const o = i * 4;
        const gr = 52 + 40 * lit;
        const gg = 62 + 44 * lit;
        const gb = 44 + 30 * lit;
        D[o] = (r * aIn + gr * (1 - aIn) * glow) / A;
        D[o + 1] = (g * aIn + gg * (1 - aIn) * glow) / A;
        D[o + 2] = (b * aIn + gb * (1 - aIn) * glow) / A;
        D[o + 3] = A * 255;
      }
    }
    this.mctx.putImageData(img, 0, 0);
  }

  private drawOrbitHalo(c: CellState): void {
    const { ctx } = this;
    const r = c.r * c.s;
    ctx.save();
    ctx.globalAlpha = c.a * 0.9;
    const g = ctx.createRadialGradient(c.x, c.y, r * 0.9, c.x, c.y, r * 1.45);
    g.addColorStop(0, 'rgba(86,99,74,.28)');
    g.addColorStop(1, 'rgba(86,99,74,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(c.x, c.y, r * 1.45, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  private drawCell(c: CellState, path: Path2D, t: number): void {
    const { ctx, DPR } = this;
    const tg = c.t;
    const r = c.r * c.s;
    ctx.save();
    ctx.globalAlpha = c.a;
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,.5)';
    ctx.shadowBlur = 14 * DPR;
    ctx.shadowOffsetY = 5 * DPR;
    ctx.fillStyle = '#0A0C09';
    ctx.fill(path);
    ctx.restore();
    if (c.lum < 0.999) {
      const g = ctx.createRadialGradient(c.x + r * 0.15, c.y + r * 0.2, r * 0.1, c.x, c.y, r * 1.15);
      g.addColorStop(0, tg.faint ? '#0F120D' : '#0B0D0A');
      g.addColorStop(0.7, '#0C0E0B');
      g.addColorStop(1, '#151A12');
      ctx.fillStyle = g;
      ctx.fill(path);
      this.innerShadow(path, 'rgba(118,138,98,.36)', r * 0.22, 0, 0);
      this.innerShadow(path, 'rgba(0,0,0,.85)', r * 0.3, r * 0.05, r * 0.09);
      if (c.lv > 0.004) {
        const top = c.y + r * 1.05 - c.lv * 2.1 * r;
        const amp = this.reduce ? 0 : 0.9 + Math.min(6, Math.abs(c.lvv) * r * 0.12);
        const x0 = c.x - r * 1.3;
        const x1 = c.x + r * 1.3;
        const wave = (x: number) =>
          top + Math.sin(x * 0.045 + t * 1.7 + c.ph1) * amp + Math.sin(x * 0.021 - t * 1.1) * amp * 0.6;
        const lp = new Path2D();
        lp.moveTo(x0, c.y + r * 1.4);
        for (let x = x0; x <= x1 + 1; x += 4) lp.lineTo(x, wave(x));
        lp.lineTo(x1, c.y + r * 1.4);
        lp.closePath();
        ctx.save();
        ctx.clip(path);
        const lg = ctx.createLinearGradient(0, top, 0, c.y + r);
        lg.addColorStop(0, '#CFDDBE');
        lg.addColorStop(0.5, '#BCCFA7');
        lg.addColorStop(1, '#A7BE91');
        ctx.fillStyle = lg;
        ctx.fill(lp);
        ctx.clip(lp);
        this.innerShadow(path, 'rgba(84,108,62,.55)', r * 0.22, -r * 0.04, -r * 0.07);
        ctx.globalAlpha = c.a * 0.55;
        ctx.strokeStyle = '#EEF5E5';
        ctx.lineWidth = 1.2;
        const mp = new Path2D();
        for (let x = x0; x <= x1 + 1; x += 4) {
          const y = wave(x) + 1;
          if (x === x0) mp.moveTo(x, y);
          else mp.lineTo(x, y);
        }
        ctx.stroke(mp);
        ctx.restore();
      }
      if (tg.dashed) {
        ctx.save();
        ctx.setLineDash([5, 6]);
        ctx.lineDashOffset = this.reduce ? 0 : -t * 6;
        ctx.strokeStyle = 'rgba(195,213,174,.55)';
        ctx.clip(path);
        ctx.lineWidth = 2.6;
        ctx.stroke(path);
        ctx.restore();
      } else if (tg.ring) {
        ctx.save();
        ctx.strokeStyle = 'rgba(195,213,174,.5)';
        ctx.clip(path);
        ctx.lineWidth = 2.4;
        ctx.stroke(path);
        ctx.restore();
      }
    }
    if (c.lum > 0.001) {
      ctx.save();
      ctx.globalAlpha = c.a * c.lum;
      const g = ctx.createRadialGradient(c.x - r * 0.32, c.y - r * 0.38, r * 0.05, c.x - r * 0.1, c.y - r * 0.1, r * 1.25);
      g.addColorStop(0, '#E1EBD5');
      g.addColorStop(0.42, '#C9DAB5');
      g.addColorStop(0.78, '#B6CAA0');
      g.addColorStop(1, '#A4BB8E');
      ctx.fillStyle = g;
      ctx.fill(path);
      this.innerShadow(path, 'rgba(92,116,66,.55)', r * 0.2, -r * 0.06, -r * 0.08);
      this.innerShadow(path, 'rgba(240,248,232,.6)', r * 0.16, r * 0.05, r * 0.06);
      ctx.restore();
    }
    if (c.pulse > 0) {
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = c.a * 0.5 * c.pulse;
      ctx.shadowColor = `rgba(205,225,185,${0.6 * c.pulse})`;
      ctx.shadowBlur = 40 * c.pulse * DPR;
      ctx.strokeStyle = 'rgba(214,230,196,.7)';
      ctx.lineWidth = 2;
      ctx.stroke(path);
      ctx.restore();
    }
    ctx.restore();
  }

  private drawLabel(c: CellState): void {
    const { ctx } = this;
    const tg = c.t;
    const r = c.r * c.s;
    ctx.save();
    const name = r < 58 || this.W < 560 ? tg.l1s : tg.l1;
    const fs = r < 40 ? 11.5 : 13;
    const lift = c.lv > 0.05 && c.lum < 0.5 ? -r * (0.1 + Math.min(0.5, c.lv) * 0.45) : 0;
    const ink = c.lum > 0.5;
    ctx.globalAlpha = c.a;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.font = `500 ${fs}px Satoshi, ui-sans-serif, system-ui, sans-serif`;
    ctx.fillStyle = ink ? '#18200F' : tg.faint ? '#9BA693' : '#E8ECE2';
    ctx.fillText(this.clip(name, r * 1.7), c.x, c.y + lift - (r < 34 ? -4 : 1));
    if (r >= 34 && tg.l2) {
      ctx.font = `400 ${fs - 0.5}px Satoshi, ui-sans-serif, system-ui, sans-serif`;
      ctx.fillStyle = ink ? 'rgba(36,48,28,.72)' : '#8E9A86';
      ctx.fillText(this.clip(tg.l2, r * 1.8), c.x, c.y + lift + fs + 4);
    }
    ctx.restore();
  }

  private clip(text: string, maxW: number): string {
    if (this.ctx.measureText(text).width <= maxW) return text;
    let s = text;
    while (s.length > 1 && this.ctx.measureText(`${s}…`).width > maxW) s = s.slice(0, -1);
    return `${s}…`;
  }

  private centerOf(key: string): { x: number; y: number } {
    const c = this.cells.get(key);
    return c ? { x: c.x, y: c.y } : { x: this.W / 2, y: this.H / 2 };
  }

  private drawDrops(now: number): void {
    const { ctx, DPR } = this;
    this.drops = this.drops.filter((d) => now < d.t0 + d.dur + 50);
    for (const d of this.drops) {
      const k = (now - d.t0) / d.dur;
      if (k < 0) continue;
      const e = k >= 1 ? 1 : 1 - Math.pow(1 - k, 3);
      const a = this.centerOf(d.from);
      const b = this.centerOf(d.to);
      const fc = this.cells.get(d.from);
      if (fc) a.y += fc.r * 0.5;
      const mx = (a.x + b.x) / 2 + d.bend.x;
      const my = (a.y + b.y) / 2 + d.bend.y;
      const x = (1 - e) * (1 - e) * a.x + 2 * (1 - e) * e * mx + e * e * b.x;
      const y = (1 - e) * (1 - e) * a.y + 2 * (1 - e) * e * my + e * e * b.y;
      if (k >= 1) {
        if (!d.done) {
          d.done = true;
          this.pulse(d.to, 0.5);
        }
        continue;
      }
      ctx.save();
      ctx.globalAlpha = Math.min(1, k * 4) * (1 - Math.max(0, k - 0.85) * 6);
      ctx.shadowColor = 'rgba(8,12,6,.55)';
      ctx.shadowBlur = 6 * DPR;
      ctx.shadowOffsetY = 2 * DPR;
      const g = ctx.createRadialGradient(x - d.size * 0.35, y - d.size * 0.4, 0, x, y, d.size);
      g.addColorStop(0, '#F2F8EA');
      g.addColorStop(0.6, '#C9DAB5');
      g.addColorStop(1, '#8FA877');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(x, y, d.size, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.strokeStyle = 'rgba(40,56,30,.55)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.restore();
    }
  }

  private drawFloats(now: number): void {
    const { ctx } = this;
    this.floats = this.floats.filter((f) => now < f.t0 + 1500);
    for (const f of this.floats) {
      const k = (now - f.t0) / 1500;
      if (k < 0) continue;
      const c = this.cells.get(f.key);
      if (!c) continue;
      ctx.save();
      ctx.globalAlpha = Math.sin(Math.min(1, k) * Math.PI);
      ctx.font = '400 22px "Instrument Serif", Georgia, serif';
      ctx.textAlign = 'center';
      ctx.fillStyle = '#DCE8CE';
      ctx.fillText(f.text, c.x, c.y - c.r - 6 - k * 22);
      ctx.restore();
    }
  }

  private hit(e: PointerEvent | MouseEvent): string | null {
    const rect = this.cv.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    for (const [key, g] of this.geo) {
      const c = g.c;
      if (c.a < 0.5 || c.t.nolabel) continue;
      const dx = x - c.x;
      const dy = y - c.y;
      let th = Math.atan2(dy, dx);
      if (th < 0) th += Math.PI * 2;
      const k = Math.round((th / (Math.PI * 2)) * N) % N;
      if (Math.hypot(dx, dy) <= g.pts[k]!) return key;
    }
    return null;
  }

  private onMove = (e: PointerEvent): void => {
    const h = this.hit(e);
    if (h !== this.hover) {
      this.hover = h;
      this.cv.style.cursor = h && this.onSelect ? 'pointer' : 'default';
    }
  };

  private onLeave = (): void => {
    this.hover = null;
  };

  private onClick = (e: MouseEvent): void => {
    const h = this.hit(e);
    if (h && this.onSelect) this.onSelect(h);
  };
}
