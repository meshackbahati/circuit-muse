/**
 * Copper connectivity and the ratsnest.
 *
 * Items of the same net that touch on a shared copper layer are connected;
 * pads with the same number on one part (a push button's paired legs, the
 * TO-3 case holes) are connected inside the part, and so are the pins of
 * one net on a plugged-in board (an Arduino's GND pins). What is left unconnected
 * is shown as the ratsnest: a minimum spanning tree between the copper
 * islands of each net (thin straight lines).
 */
import { circleShape, padShape, segShape, shapeBounds, shapeDist, type Shape } from './geometry';
import type { CopperLayer, PcbDesign, Pt } from './types';

export interface CopperItem {
  kind: 'pad' | 'seg' | 'via';
  net: string;
  layers: CopperLayer[];
  shape: Shape;
  /** Index into design.pads / layout.traces / layout.vias. */
  index: number;
  /** For segments: index of the segment inside the trace. */
  seg?: number;
}

/** Every copper item of the design (NPTH holes excluded). */
export function copperItems(design: PcbDesign): CopperItem[] {
  const items: CopperItem[] = [];
  design.pads.forEach((p, i) => {
    if (p.npth) return;
    items.push({ kind: 'pad', net: p.net, layers: p.drill > 0 ? ['F', 'B'] : ['F'], shape: padShape(p), index: i });
  });
  design.layout.traces.forEach((t, i) => {
    for (let s = 0; s + 1 < t.pts.length; s++) {
      items.push({ kind: 'seg', net: t.net, layers: [t.layer], shape: segShape(t.pts[s], t.pts[s + 1], t.width), index: i, seg: s });
    }
  });
  design.layout.vias.forEach((v, i) => {
    items.push({ kind: 'via', net: v.net, layers: ['F', 'B'], shape: circleShape(v.x, v.y, v.size), index: i });
  });
  return items;
}

class UF {
  private p: number[];
  constructor(n: number) {
    this.p = Array.from({ length: n }, (_, i) => i);
  }
  find(i: number): number {
    while (this.p[i] !== i) {
      this.p[i] = this.p[this.p[i]];
      i = this.p[i];
    }
    return i;
  }
  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.p[ra] = rb;
  }
}

export interface RatLine {
  net: string;
  a: Pt;
  b: Pt;
}

export interface Connectivity {
  ratsnest: RatLine[];
  /** Connections still to route (sum over nets of islands - 1). */
  unrouted: number;
  /** Nets with at least one missing connection. */
  openNets: string[];
}

const shareLayer = (a: CopperItem, b: CopperItem) => a.layers.some((l) => b.layers.includes(l));

interface Analysis {
  items: CopperItem[];
  uf: UF;
  byNet: Map<string, number[]>;
}

function analyze(design: PcbDesign): Analysis {
  const items = copperItems(design);
  const byNet = new Map<string, number[]>();
  items.forEach((it, i) => {
    if (!it.net) return;
    const list = byNet.get(it.net) ?? [];
    list.push(i);
    byNet.set(it.net, list);
  });
  const uf = new UF(items.length);
  const bounds = items.map((it) => shapeBounds(it.shape));
  for (const list of byNet.values()) {
    for (let x = 0; x < list.length; x++) {
      const i = list[x];
      const bi = bounds[i];
      for (let y = x + 1; y < list.length; y++) {
        const j = list[y];
        const bj = bounds[j];
        if (bi.x1 > bj.x2 + 0.01 || bj.x1 > bi.x2 + 0.01 || bi.y1 > bj.y2 + 0.01 || bj.y1 > bi.y2 + 0.01) continue;
        const a = items[i];
        const b = items[j];
        if (a.kind === 'pad' && b.kind === 'pad') {
          const pa = design.pads[a.index];
          const pb = design.pads[b.index];
          if (pa.part === pb.part && (pa.number === pb.number || design.parts[pa.part].module)) {
            uf.union(i, j);
            continue;
          }
        }
        if (shareLayer(a, b) && shapeDist(a.shape, b.shape) <= 1e-3) uf.union(i, j);
      }
      // Same-number pads of one part are joined even when far apart.
      const a = items[i];
      if (a.kind !== 'pad') continue;
      const pa = design.pads[a.index];
      for (let y = x + 1; y < list.length; y++) {
        const b = items[list[y]];
        if (b.kind !== 'pad') continue;
        const pb = design.pads[b.index];
        if (pa.part === pb.part && (pa.number === pb.number || design.parts[pa.part].module)) uf.union(i, list[y]);
      }
    }
  }

  return { items, uf, byNet };
}

/**
 * Copper islands of each net: groups of connected items, each with the pads
 * it contains (indices into design.pads) and all its items.
 */
export function netIslands(design: PcbDesign): Map<string, Array<{ pads: number[]; items: CopperItem[] }>> {
  const { items, uf, byNet } = analyze(design);
  const out = new Map<string, Array<{ pads: number[]; items: CopperItem[] }>>();
  for (const [net, list] of byNet) {
    const groups = new Map<number, { pads: number[]; items: CopperItem[] }>();
    for (const i of list) {
      const root = uf.find(i);
      let g = groups.get(root);
      if (!g) {
        g = { pads: [], items: [] };
        groups.set(root, g);
      }
      g.items.push(items[i]);
      if (items[i].kind === 'pad') g.pads.push(items[i].index);
    }
    out.set(net, [...groups.values()].filter((g) => g.pads.length > 0));
  }
  return out;
}

export function connectivity(design: PcbDesign): Connectivity {
  const { items, uf, byNet } = analyze(design);
  const ratsnest: RatLine[] = [];
  const openNets: string[] = [];
  let unrouted = 0;
  for (const [net, list] of byNet) {
    // Islands that contain at least one pad (copper stubs alone don't count).
    const islands = new Map<number, Pt[]>();
    for (const i of list) {
      const it = items[i];
      if (it.kind !== 'pad') continue;
      const p = design.pads[it.index];
      const root = uf.find(i);
      const pts = islands.get(root) ?? [];
      pts.push([p.x, p.y]);
      islands.set(root, pts);
    }
    const groups = [...islands.values()];
    if (groups.length < 2) continue;
    unrouted += groups.length - 1;
    openNets.push(net);
    // Prim's MST over islands; edge = closest pad pair.
    const inTree = [true, ...groups.slice(1).map(() => false)];
    const best = groups.map(() => ({ d: Infinity, a: [0, 0] as Pt, b: [0, 0] as Pt }));
    const relax = (k: number) => {
      for (let j = 0; j < groups.length; j++) {
        if (inTree[j]) continue;
        for (const a of groups[k]) {
          for (const b of groups[j]) {
            const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
            if (d < best[j].d) best[j] = { d, a, b };
          }
        }
      }
    };
    relax(0);
    for (let n = 1; n < groups.length; n++) {
      let pick = -1;
      for (let j = 0; j < groups.length; j++) if (!inTree[j] && (pick < 0 || best[j].d < best[pick].d)) pick = j;
      inTree[pick] = true;
      ratsnest.push({ net, a: best[pick].a, b: best[pick].b });
      relax(pick);
    }
  }
  return { ratsnest, unrouted, openNets };
}
