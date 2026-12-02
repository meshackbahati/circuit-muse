/**
 * Geometry helpers: rotation of footprints, copper shapes and the exact
 * distance between them (for DRC, connectivity and the router).
 *
 * Every copper item is one of two primitives:
 *   - a capsule: a segment with a radius (round pads, oval pads, trace
 *     segments, vias; a round pad is a zero-length capsule);
 *   - an axis-aligned rectangle (square / rectangular pads; parts only
 *     rotate in 90° steps so pads stay axis-aligned).
 */
import type { PlacedPad, Pt, Rotation } from './types';

export type Shape =
  | { kind: 'cap'; x1: number; y1: number; x2: number; y2: number; r: number }
  | { kind: 'rect'; x1: number; y1: number; x2: number; y2: number };

/** Rotate a local point clockwise on screen (y down) by `rot` degrees. */
export function rotatePt(x: number, y: number, rot: Rotation): Pt {
  switch (rot) {
    case 90:
      return [-y, x];
    case 180:
      return [-x, -y];
    case 270:
      return [y, -x];
    default:
      return [x, y];
  }
}

export function padShape(p: Pick<PlacedPad, 'x' | 'y' | 'w' | 'h' | 'shape'>): Shape {
  if (p.shape === 'rect') return { kind: 'rect', x1: p.x - p.w / 2, y1: p.y - p.h / 2, x2: p.x + p.w / 2, y2: p.y + p.h / 2 };
  if (p.shape === 'circle' || Math.abs(p.w - p.h) < 1e-6) {
    const r = Math.max(p.w, p.h) / 2;
    return { kind: 'cap', x1: p.x, y1: p.y, x2: p.x, y2: p.y, r };
  }
  if (p.w > p.h) {
    const d = (p.w - p.h) / 2;
    return { kind: 'cap', x1: p.x - d, y1: p.y, x2: p.x + d, y2: p.y, r: p.h / 2 };
  }
  const d = (p.h - p.w) / 2;
  return { kind: 'cap', x1: p.x, y1: p.y - d, x2: p.x, y2: p.y + d, r: p.w / 2 };
}

export function segShape(a: Pt, b: Pt, width: number): Shape {
  return { kind: 'cap', x1: a[0], y1: a[1], x2: b[0], y2: b[1], r: width / 2 };
}

export function circleShape(x: number, y: number, d: number): Shape {
  return { kind: 'cap', x1: x, y1: y, x2: x, y2: y, r: d / 2 };
}

export function shapeBounds(s: Shape): { x1: number; y1: number; x2: number; y2: number } {
  if (s.kind === 'rect') return s;
  return {
    x1: Math.min(s.x1, s.x2) - s.r,
    y1: Math.min(s.y1, s.y2) - s.r,
    x2: Math.max(s.x1, s.x2) + s.r,
    y2: Math.max(s.y1, s.y2) + s.r,
  };
}

export function pointSegDist(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const l2 = dx * dx + dy * dy;
  let t = l2 === 0 ? 0 : ((px - x1) * dx + (py - y1) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function cross(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function segmentsIntersect(
  ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, dx: number, dy: number,
): boolean {
  const d1 = cross(cx, cy, dx, dy, ax, ay);
  const d2 = cross(cx, cy, dx, dy, bx, by);
  const d3 = cross(ax, ay, bx, by, cx, cy);
  const d4 = cross(ax, ay, bx, by, dx, dy);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

export function segSegDist(
  ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, dx: number, dy: number,
): number {
  if (segmentsIntersect(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
  return Math.min(
    pointSegDist(ax, ay, cx, cy, dx, dy),
    pointSegDist(bx, by, cx, cy, dx, dy),
    pointSegDist(cx, cy, ax, ay, bx, by),
    pointSegDist(dx, dy, ax, ay, bx, by),
  );
}

function segRectDist(x1: number, y1: number, x2: number, y2: number, r: { x1: number; y1: number; x2: number; y2: number }): number {
  const inside = (x: number, y: number) => x >= r.x1 && x <= r.x2 && y >= r.y1 && y <= r.y2;
  if (inside(x1, y1) || inside(x2, y2)) return 0;
  return Math.min(
    segSegDist(x1, y1, x2, y2, r.x1, r.y1, r.x2, r.y1),
    segSegDist(x1, y1, x2, y2, r.x2, r.y1, r.x2, r.y2),
    segSegDist(x1, y1, x2, y2, r.x2, r.y2, r.x1, r.y2),
    segSegDist(x1, y1, x2, y2, r.x1, r.y2, r.x1, r.y1),
  );
}

/** Edge-to-edge distance between two copper shapes (negative = overlap). */
export function shapeDist(a: Shape, b: Shape): number {
  if (a.kind === 'cap' && b.kind === 'cap') {
    return segSegDist(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2) - a.r - b.r;
  }
  if (a.kind === 'cap' && b.kind === 'rect') return segRectDist(a.x1, a.y1, a.x2, a.y2, b) - a.r;
  if (a.kind === 'rect' && b.kind === 'cap') return segRectDist(b.x1, b.y1, b.x2, b.y2, a) - b.r;
  const ra = a as Extract<Shape, { kind: 'rect' }>;
  const rb = b as Extract<Shape, { kind: 'rect' }>;
  const dx = Math.max(rb.x1 - ra.x2, ra.x1 - rb.x2, 0);
  const dy = Math.max(rb.y1 - ra.y2, ra.y1 - rb.y2, 0);
  if (dx === 0 && dy === 0) {
    // Overlap depth (negative), enough to tell "touching" from "apart".
    return -Math.min(ra.x2 - rb.x1, rb.x2 - ra.x1, ra.y2 - rb.y1, rb.y2 - ra.y1);
  }
  return Math.hypot(dx, dy);
}

/** Distance from a point to a shape's edge (negative inside). */
export function pointShapeDist(x: number, y: number, s: Shape): number {
  if (s.kind === 'cap') return pointSegDist(x, y, s.x1, s.y1, s.x2, s.y2) - s.r;
  const dx = Math.max(s.x1 - x, x - s.x2, 0);
  const dy = Math.max(s.y1 - y, y - s.y2, 0);
  if (dx === 0 && dy === 0) return -Math.min(x - s.x1, s.x2 - x, y - s.y1, s.y2 - y);
  return Math.hypot(dx, dy);
}

export function snap(v: number, grid: number): number {
  return Math.round(v / grid) * grid;
}

/** Round to 0.0001 mm so saved files and outputs stay tidy. */
export function r4(v: number): number {
  const r = Math.round(v * 10000) / 10000;
  return Object.is(r, -0) ? 0 : r;
}

/**
 * Snap `p` relative to `from` so the segment is horizontal, vertical or
 * 45°, with its end on the grid where possible.
 */
export function snap45(from: Pt, p: Pt, grid: number): Pt {
  const dx = p[0] - from[0];
  const dy = p[1] - from[1];
  const adx = Math.abs(dx);
  const ady = Math.abs(dy);
  if (adx > ady * 2.414) return [r4(snap(p[0], grid)), from[1]];
  if (ady > adx * 2.414) return [from[0], r4(snap(p[1], grid))];
  const d = snap((adx + ady) / 2, grid);
  return [r4(from[0] + Math.sign(dx) * d), r4(from[1] + Math.sign(dy) * d)];
}
