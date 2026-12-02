/**
 * Design rule check: copper clearance, shorts between nets, copper outside
 * the board, holes too close to copper, and unrouted connections.
 */
import { connectivity, copperItems, type CopperItem } from './connectivity';
import { circleShape, shapeBounds, shapeDist, type Shape } from './geometry';
import type { PcbDesign } from './types';

export type DrcKind = 'clearance' | 'short' | 'outside' | 'unrouted' | 'hole';

export interface DrcIssue {
  kind: DrcKind;
  message: string;
  x: number;
  y: number;
  nets: string[];
}

export interface DrcReport {
  issues: DrcIssue[];
  unrouted: number;
  errors: number;
}

function describe(design: PcbDesign, it: CopperItem): string {
  if (it.kind === 'pad') {
    const p = design.pads[it.index];
    return `${design.parts[p.part].ref} pad ${p.number}`;
  }
  if (it.kind === 'via') return `via (${it.net})`;
  return `track ${it.net} (${it.layers[0] === 'F' ? 'top' : 'bottom'})`;
}

function centre(s: Shape, t?: Shape): [number, number] {
  const a = shapeBounds(s);
  const ca: [number, number] = [(a.x1 + a.x2) / 2, (a.y1 + a.y2) / 2];
  if (!t) return ca;
  const b = shapeBounds(t);
  return [(ca[0] + (b.x1 + b.x2) / 2) / 2, (ca[1] + (b.y1 + b.y2) / 2) / 2];
}

export function runDrc(design: PcbDesign): DrcReport {
  const { clearance } = design.layout.settings;
  const { w: W, h: H } = design.layout.board;
  const items = copperItems(design);
  const bounds = items.map((it) => shapeBounds(it.shape));
  const issues: DrcIssue[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    const ba = bounds[i];
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j];
      if (a.net && a.net === b.net) continue;
      // Two unconnected pads touching each other do no harm.
      if (!a.net && !b.net) continue;
      if (!a.layers.some((l) => b.layers.includes(l))) continue;
      // Segments of one trace never clash with each other.
      if (a.kind === 'seg' && b.kind === 'seg' && a.index === b.index) continue;
      // Pad spacing inside one footprint is the package's own geometry.
      if (a.kind === 'pad' && b.kind === 'pad' && design.pads[a.index].part === design.pads[b.index].part) continue;
      const bb = bounds[j];
      if (ba.x1 > bb.x2 + clearance || bb.x1 > ba.x2 + clearance || ba.y1 > bb.y2 + clearance || bb.y1 > ba.y2 + clearance) continue;
      const d = shapeDist(a.shape, b.shape);
      if (d >= clearance - 1e-4) continue;
      const short = d <= 1e-4;
      const key = `${short}|${a.kind}${a.index}|${b.kind}${b.index}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const [x, y] = centre(a.shape, b.shape);
      issues.push({
        kind: short ? 'short' : 'clearance',
        message: short
          ? `Short: ${describe(design, a)} touches ${describe(design, b)}`
          : `Clearance ${Math.max(0, d).toFixed(2)} mm < ${clearance} mm: ${describe(design, a)} / ${describe(design, b)}`,
        x,
        y,
        nets: [a.net, b.net].filter(Boolean),
      });
    }
  }

  // Copper outside the board outline.
  items.forEach((it, i) => {
    if (it.kind === 'pad') return;
    const b = bounds[i];
    if (b.x1 < -1e-4 || b.y1 < -1e-4 || b.x2 > W + 1e-4 || b.y2 > H + 1e-4) {
      const [x, y] = centre(it.shape);
      issues.push({ kind: 'outside', message: `${describe(design, it)} is outside the board`, x, y, nets: [it.net] });
    }
  });
  for (const part of design.parts) {
    const b = part.box;
    if (b.x1 < -1e-4 || b.y1 < -1e-4 || b.x2 > W + 1e-4 || b.y2 > H + 1e-4) {
      // Shield-style modules may overhang (the Arduino sits below the board).
      if (part.footprint.shield && part.pads.every((p) => p.x > 0 && p.y > 0 && p.x < W && p.y < H)) continue;
      issues.push({
        kind: 'outside',
        message: `${part.ref} is not fully on the board`,
        x: (b.x1 + b.x2) / 2,
        y: (b.y1 + b.y2) / 2,
        nets: [],
      });
    }
  }

  // Mounting holes against copper.
  design.pads.forEach((p) => {
    if (!p.npth) return;
    const hs = circleShape(p.x, p.y, p.drill);
    items.forEach((it) => {
      if (it.kind === 'pad' && design.pads[it.index].part === p.part) return;
      if (shapeDist(hs, it.shape) < clearance - 1e-4) {
        issues.push({ kind: 'hole', message: `Mounting hole of ${design.parts[p.part].ref} too close to ${describe(design, it)}`, x: p.x, y: p.y, nets: [it.net] });
      }
    });
  });

  const conn = connectivity(design);
  for (const r of conn.ratsnest) {
    issues.push({
      kind: 'unrouted',
      message: `Unrouted: ${r.net}`,
      x: (r.a[0] + r.b[0]) / 2,
      y: (r.a[1] + r.b[1]) / 2,
      nets: [r.net],
    });
  }
  const errors = issues.filter((i) => i.kind !== 'unrouted').length;
  return { issues, unrouted: conn.unrouted, errors };
}
