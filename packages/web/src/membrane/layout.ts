// Deterministic organic seat layout: seeded sunflower positions relaxed by a
// simple circle packer, recentred. Unit space; the renderer fits it to pixels.

import { hash32 } from '../lib/format';

export interface Slot {
  x: number;
  y: number;
  r: number;
}

export const MAX_SEAT_CELLS = 24;

function pack(items: Slot[], gap: number, iters = 360): Slot[] {
  for (let it = 0; it < iters; it++) {
    for (const a of items) {
      a.x *= 0.985;
      a.y *= 0.985;
    }
    for (let k = 0; k < 3; k++) {
      for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
          const a = items[i]!;
          const b = items[j]!;
          let dx = b.x - a.x;
          let dy = b.y - a.y;
          const d = Math.hypot(dx, dy) || 1e-4;
          const need = a.r + b.r + gap;
          if (d < need) {
            const push = (need - d) / 2;
            dx /= d;
            dy /= d;
            a.x -= dx * push;
            a.y -= dy * push;
            b.x += dx * push;
            b.y += dy * push;
          }
        }
      }
    }
  }
  const cx = items.reduce((s, a) => s + a.x, 0) / Math.max(1, items.length);
  const cy = items.reduce((s, a) => s + a.y, 0) / Math.max(1, items.length);
  for (const a of items) {
    a.x -= cx;
    a.y -= cy;
  }
  return items;
}

const cache = new Map<string, Slot[]>();

/** Packed layout for n cells. Radii vary slightly per index for an organic feel. */
export function seatLayout(n: number, seed = 'seats'): Slot[] {
  const count = Math.max(1, Math.min(MAX_SEAT_CELLS, Math.floor(n)));
  const key = `${seed}:${count}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const golden = Math.PI * (3 - Math.sqrt(5));
  const base = count <= 4 ? 0.36 : count <= 8 ? 0.3 : count <= 14 ? 0.25 : 0.21;
  const items: Slot[] = [];
  for (let i = 0; i < count; i++) {
    const h = hash32(`${seed}:${i}`);
    const jitter = ((h & 0xff) / 255 - 0.5) * 0.09;
    const rad = 0.42 * Math.sqrt(i + 0.5);
    const th = i * golden + ((h >>> 8) & 0xff) / 255 * 0.3;
    items.push({ x: Math.cos(th) * rad, y: Math.sin(th) * rad, r: base + jitter });
  }
  const out = pack(items, 0.04);
  cache.set(key, out);
  return out;
}

/** Radius of the smallest circle around the origin that contains all slots. */
export function clusterRadius(slots: Slot[]): number {
  return slots.reduce((m, s) => Math.max(m, Math.hypot(s.x, s.y) + s.r), 0);
}

/** Loose layout for passport cells: same packer, radius driven by weight (0..1). */
export function weightedLayout(weights: number[], seed = 'passport'): Slot[] {
  const golden = Math.PI * (3 - Math.sqrt(5));
  const items = weights.map((w, i) => {
    const h = hash32(`${seed}:${i}`);
    const rad = 0.4 * Math.sqrt(i + 0.5);
    const th = i * golden + ((h >>> 8) & 0xff) / 255 * 0.4;
    return { x: Math.cos(th) * rad, y: Math.sin(th) * rad, r: 0.22 + 0.12 * Math.max(0, Math.min(1, w)) };
  });
  return pack(items, 0.03);
}
