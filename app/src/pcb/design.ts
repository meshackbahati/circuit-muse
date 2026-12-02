/**
 * Netlist + saved layout → PCB design (footprints placed on the board, pads
 * with nets), plus automatic placement and forward annotation: when the
 * circuit changes, parts already placed stay where they are, new parts are
 * dropped into free space and removed parts disappear with nothing else
 * moving.
 */
import type { SchematicNetlist } from '../schematic/netlist';
import { generateFootprint } from './footprints';
import { padShape, pointShapeDist, r4, rotatePt } from './geometry';
import {
  DEFAULT_SETTINGS,
  type Footprint,
  type PartPlacement,
  type PcbDesign,
  type PcbLayout,
  type PcbNet,
  type PcbPart,
  type PlacedPad,
  type Rotation,
} from './types';

const MARGIN = 3;
const GAP = 1.27;
const PLACE_GRID = 1.27;

// ── Parts and footprints ──────────────────────────────────────────────────

export interface PartSource {
  ref: string;
  value: string;
  sourceId: string;
  footprint: Footprint;
  /** Pad number → net name ('' when unconnected). */
  padNet: Map<string, string>;
  module: boolean;
}

const fpCache = new Map<string, Footprint>();

function footprintFor(name: string, padNumbers: string[]): Footprint {
  const key = `${name}|${padNumbers.join(',')}`;
  let fp = fpCache.get(key);
  if (!fp) {
    fp = generateFootprint(name, padNumbers);
    if (fpCache.size > 500) fpCache.clear();
    fpCache.set(key, fp);
  }
  return fp;
}

export function partSources(nl: SchematicNetlist): { parts: PartSource[]; warnings: string[] } {
  const warnings: string[] = [];
  const parts = nl.parts.map((p) => {
    const numbers = [...new Set(p.pins.map((pin) => pin.number).filter(Boolean))];
    const fp = footprintFor(p.footprint, numbers);
    if (fp.generic) {
      warnings.push(`${p.ref}: no drawing for footprint "${p.footprint || '(none)'}", using a ${numbers.length}-pin header`);
    }
    const padNet = new Map<string, string>();
    for (const pin of p.pins) if (pin.net && !padNet.get(pin.number)) padNet.set(pin.number, pin.net);
    return { ref: p.ref, value: p.value, sourceId: p.sourceId, footprint: fp, padNet, module: p.kind === 'board' };
  });
  return { parts, warnings };
}

export function netsOf(nl: SchematicNetlist): PcbNet[] {
  return nl.nets.map((n) => ({ name: n.name, power: !!n.power || isPowerName(n.name) }));
}

export function isPowerName(name: string): boolean {
  return /^(GND|VCC|VDD|VSS|VIN|VBUS|\+?\d+V\d*|\+?\d+V|\+3V3|\+5V|\+12V|\+9V|-\d+V)$/i.test(name);
}

// ── Transform ─────────────────────────────────────────────────────────────

export function placedBox(fp: Footprint, pl: PartPlacement) {
  const a = rotatePt(fp.box.x1, fp.box.y1, pl.rot);
  const b = rotatePt(fp.box.x2, fp.box.y2, pl.rot);
  return {
    x1: r4(pl.x + Math.min(a[0], b[0])),
    y1: r4(pl.y + Math.min(a[1], b[1])),
    x2: r4(pl.x + Math.max(a[0], b[0])),
    y2: r4(pl.y + Math.max(a[1], b[1])),
  };
}

function placePads(src: PartSource, pl: PartPlacement, partIndex: number): PlacedPad[] {
  const swap = pl.rot === 90 || pl.rot === 270;
  return src.footprint.pads.map((p) => {
    const [dx, dy] = rotatePt(p.x, p.y, pl.rot);
    return {
      part: partIndex,
      number: p.number,
      x: r4(pl.x + dx),
      y: r4(pl.y + dy),
      shape: p.shape,
      w: swap ? p.h : p.w,
      h: swap ? p.w : p.h,
      drill: p.drill,
      npth: !!p.npth,
      net: p.npth ? '' : (src.padNet.get(p.number) ?? ''),
    };
  });
}

/** Courtyard boxes used for placement (a shield-style module keeps only its pads clear). */
function keepouts(src: PartSource, pl: PartPlacement) {
  if (src.footprint.shield) {
    return placePads(src, pl, 0).map((p) => ({
      x1: p.x - p.w / 2 - 0.8,
      y1: p.y - p.h / 2 - 0.8,
      x2: p.x + p.w / 2 + 0.8,
      y2: p.y + p.h / 2 + 0.8,
    }));
  }
  return [placedBox(src.footprint, pl)];
}

// ── Design ────────────────────────────────────────────────────────────────

export function buildDesign(nl: SchematicNetlist, layout: PcbLayout): PcbDesign {
  const { parts: sources, warnings } = partSources(nl);
  const parts: PcbPart[] = [];
  const pads: PlacedPad[] = [];
  sources.forEach((src) => {
    const place = layout.parts[src.sourceId] ?? { x: 0, y: 0, rot: 0 };
    const i = parts.length;
    const pp = placePads(src, place, i);
    parts.push({
      ref: src.ref,
      value: src.value,
      sourceId: src.sourceId,
      footprint: src.footprint,
      place,
      box: placedBox(src.footprint, place),
      pads: pp,
      module: src.module,
    });
    pads.push(...pp);
  });
  return { parts, pads, nets: netsOf(nl), layout, warnings };
}

// ── Placement ─────────────────────────────────────────────────────────────

interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

const overlaps = (a: Box, b: Box, gap: number) =>
  a.x1 < b.x2 + gap && b.x1 < a.x2 + gap && a.y1 < b.y2 + gap && b.y1 < a.y2 + gap;

function boxArea(b: Box): number {
  return (b.x2 - b.x1) * (b.y2 - b.y1);
}

/**
 * Place `todo` parts one by one next to what they connect to, never on top
 * of the boxes in `occupied`. `limit` bounds the search area (board size,
 * or a generous square for a fresh layout).
 */
function placeParts(
  todo: PartSource[],
  placed: Map<string, PartPlacement>,
  all: PartSource[],
  nets: PcbNet[],
  limit: { w: number; h: number } | null,
): void {
  const power = new Set(nets.filter((n) => n.power).map((n) => n.name));
  const byId = new Map(all.map((s) => [s.sourceId, s]));
  const occupied: Box[] = [];
  const netPts = new Map<string, Array<[number, number]>>();
  const addPlaced = (src: PartSource, pl: PartPlacement) => {
    occupied.push(...keepouts(src, pl));
    for (const p of placePads(src, pl, 0)) {
      if (!p.net || power.has(p.net)) continue;
      const list = netPts.get(p.net) ?? [];
      list.push([p.x, p.y]);
      netPts.set(p.net, list);
    }
  };
  for (const [id, pl] of placed) {
    const src = byId.get(id);
    if (src) addPlaced(src, pl);
  }

  const bbox = (): Box | null => {
    if (!occupied.length) return null;
    return {
      x1: Math.min(...occupied.map((b) => b.x1)),
      y1: Math.min(...occupied.map((b) => b.y1)),
      x2: Math.max(...occupied.map((b) => b.x2)),
      y2: Math.max(...occupied.map((b) => b.y2)),
    };
  };

  const totalArea = todo.reduce((s, p) => s + boxArea(p.footprint.box), 0) + occupied.reduce((s, b) => s + boxArea(b), 0);
  const widest = Math.max(0, ...todo.map((p) => p.footprint.box.x2 - p.footprint.box.x1));
  const softW = Math.max(widest, Math.sqrt(totalArea * 1.8), 20);

  // Most connected / biggest first: the hub (board, chip) sits at the start.
  const remaining = [...todo];
  const connections = (src: PartSource) => {
    let n = 0;
    for (const net of src.padNet.values()) if (net && !power.has(net) && netPts.has(net)) n++;
    return n;
  };
  while (remaining.length) {
    remaining.sort((a, b) => connections(b) - connections(a) || boxArea(b.footprint.box) - boxArea(a.footprint.box));
    const src = remaining.shift()!;
    const bb = bbox();
    if (!bb) {
      const pl: PartPlacement = {
        x: snapUp(MARGIN - src.footprint.box.x1),
        y: snapUp(MARGIN - src.footprint.box.y1),
        rot: 0,
      };
      placed.set(src.sourceId, pl);
      addPlaced(src, pl);
      continue;
    }
    const regionW = limit ? limit.w : Math.max(softW, bb.x2 + MARGIN);
    const regionH = limit ? limit.h : bb.y2 + (src.footprint.box.y2 - src.footprint.box.y1) + MARGIN + GAP + 30;
    let best: { pl: PartPlacement; cost: number } | null = null;
    const nets = [...new Set([...src.padNet.values()].filter((n) => n && !power.has(n)))];
    for (const rot of [0, 90] as Rotation[]) {
      const a = rotatePt(src.footprint.box.x1, src.footprint.box.y1, rot);
      const b = rotatePt(src.footprint.box.x2, src.footprint.box.y2, rot);
      const lx1 = Math.min(a[0], b[0]);
      const ly1 = Math.min(a[1], b[1]);
      const lx2 = Math.max(a[0], b[0]);
      const ly2 = Math.max(a[1], b[1]);
      const pads = src.footprint.pads.map((p) => ({ net: src.padNet.get(p.number) ?? '', at: rotatePt(p.x, p.y, rot) }));
      for (let y = snapUp(MARGIN - ly1); y + ly2 <= regionH - MARGIN + 1e-6; y += PLACE_GRID) {
        for (let x = snapUp(MARGIN - lx1); x + lx2 <= regionW - MARGIN + 1e-6; x += PLACE_GRID) {
          const box = { x1: x + lx1, y1: y + ly1, x2: x + lx2, y2: y + ly2 };
          if (occupied.some((o) => overlaps(box, o, GAP))) continue;
          let cost = 0;
          for (const net of nets) {
            const pts = netPts.get(net);
            if (!pts) continue;
            const mine = pads.filter((p) => p.net === net);
            let d = Infinity;
            for (const m of mine) for (const q of pts) d = Math.min(d, Math.abs(x + m.at[0] - q[0]) + Math.abs(y + m.at[1] - q[1]));
            cost += d;
          }
          const grownW = Math.max(bb.x2, box.x2) - Math.min(bb.x1, box.x1);
          const grownH = Math.max(bb.y2, box.y2) - Math.min(bb.y1, box.y1);
          cost += (grownW + grownH) * (nets.length ? 0.6 : 1.2) + rot * 0.001;
          if (!best || cost < best.cost) best = { pl: { x: r4(x), y: r4(y), rot }, cost };
        }
      }
    }
    if (!best) {
      // No room inside the limit: park it to the right of everything.
      const box = src.footprint.box;
      best = { pl: { x: snapUp(bb.x2 + GAP * 2 - box.x1), y: snapUp(MARGIN - box.y1), rot: 0 }, cost: 0 };
    }
    placed.set(src.sourceId, best.pl);
    addPlaced(src, best.pl);
  }
}

function snapUp(v: number): number {
  return r4(Math.ceil(v / PLACE_GRID - 1e-6) * PLACE_GRID);
}

/** A fresh layout with every part auto-placed and the board fitted. */
export function autoPlace(nl: SchematicNetlist, base?: Partial<PcbLayout>): PcbLayout {
  const { parts } = partSources(nl);
  const placed = new Map<string, PartPlacement>();
  placeParts(parts, placed, parts, netsOf(nl), null);
  const layout: PcbLayout = {
    version: 1,
    board: { w: 50, h: 40, auto: true },
    parts: Object.fromEntries(placed),
    traces: [],
    vias: [],
    settings: { ...DEFAULT_SETTINGS, ...(base?.settings ?? {}) },
  };
  return fitBoard(nl, layout);
}

/** Resize an auto-sized board to its contents (moving everything in from the edges). */
export function fitBoard(nl: SchematicNetlist, layout: PcbLayout): PcbLayout {
  if (!layout.board.auto) return layout;
  const { parts } = partSources(nl);
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const src of parts) {
    const pl = layout.parts[src.sourceId];
    if (!pl) continue;
    const b = placedBox(src.footprint, pl);
    x1 = Math.min(x1, b.x1);
    y1 = Math.min(y1, b.y1);
    x2 = Math.max(x2, b.x2);
    y2 = Math.max(y2, b.y2);
  }
  for (const t of layout.traces) {
    for (const [x, y] of t.pts) {
      x1 = Math.min(x1, x - t.width);
      y1 = Math.min(y1, y - t.width);
      x2 = Math.max(x2, x + t.width);
      y2 = Math.max(y2, y + t.width);
    }
  }
  if (!Number.isFinite(x1)) return { ...layout, board: { ...layout.board, w: 50, h: 40 } };
  // Shift so the contents start MARGIN in, keeping placement on the grid.
  const dx = snapUp(MARGIN - x1);
  const dy = snapUp(MARGIN - y1);
  const moved = dx !== 0 || dy !== 0 ? translateLayout(layout, dx, dy) : layout;
  const w = Math.ceil((x2 + dx + MARGIN) * 2) / 2;
  const h = Math.ceil((y2 + dy + MARGIN) * 2) / 2;
  if (moved.board.w === w && moved.board.h === h && moved === layout) return layout;
  return { ...moved, board: { ...moved.board, w, h } };
}

export function translateLayout(layout: PcbLayout, dx: number, dy: number): PcbLayout {
  const parts: Record<string, PartPlacement> = {};
  for (const [id, p] of Object.entries(layout.parts)) parts[id] = { ...p, x: r4(p.x + dx), y: r4(p.y + dy) };
  return {
    ...layout,
    parts,
    traces: layout.traces.map((t) => ({ ...t, pts: t.pts.map(([x, y]) => [r4(x + dx), r4(y + dy)] as [number, number]) })),
    vias: layout.vias.map((v) => ({ ...v, x: r4(v.x + dx), y: r4(v.y + dy) })),
  };
}

// ── Forward annotation ────────────────────────────────────────────────────

/**
 * Bring a saved layout in line with the current circuit: keep placed parts,
 * place new ones in free space, drop removed ones, and keep traces whose
 * net still exists (a trace ending on a pad takes that pad's current net,
 * so renamed nets keep their copper).
 */
export function syncLayout(nl: SchematicNetlist, prev: PcbLayout | null): PcbLayout {
  const { parts } = partSources(nl);
  // Nothing to place yet (empty canvas, or only parts without a footprint):
  // keep the stored layout as it is. Placing again would return a fresh
  // object every render, and the view saves whatever this returns, so that
  // looped forever (React "maximum update depth").
  if (prev && parts.length === 0) return prev;
  if (!prev || Object.keys(prev.parts).length === 0) {
    return autoPlace(nl, prev ?? undefined);
  }
  const ids = new Set(parts.map((p) => p.sourceId));
  const placed = new Map<string, PartPlacement>();
  for (const [id, pl] of Object.entries(prev.parts)) if (ids.has(id)) placed.set(id, pl);
  const todo = parts.filter((p) => !placed.has(p.sourceId));
  const removed = Object.keys(prev.parts).some((id) => !ids.has(id));
  const nets = netsOf(nl);

  let layout = prev;
  if (todo.length || removed) {
    placeParts(todo, placed, parts, nets, prev.board.auto ? null : prev.board);
    layout = { ...prev, parts: Object.fromEntries(placed) };
  }

  // Re-check copper nets against the new pads.
  const design = buildDesign(nl, layout);
  const netNames = new Set(nets.map((n) => n.name));
  const padAt = (x: number, y: number): string | null => {
    for (const p of design.pads) {
      if (p.net && pointShapeDist(x, y, padShape(p)) <= 1e-3) return p.net;
    }
    return null;
  };
  let changed = false;
  const traces = layout.traces.flatMap((t) => {
    const end = padAt(t.pts[0][0], t.pts[0][1]) ?? padAt(t.pts[t.pts.length - 1][0], t.pts[t.pts.length - 1][1]);
    const net = end ?? (netNames.has(t.net) ? t.net : null);
    if (net === t.net) return [t];
    changed = true;
    return net ? [{ ...t, net }] : [];
  });
  const vias = layout.vias.flatMap((v) => {
    const touching = traces.find((t) => t.pts.some(([x, y]) => Math.abs(x - v.x) < 1e-3 && Math.abs(y - v.y) < 1e-3));
    const net = touching?.net ?? (netNames.has(v.net) ? v.net : null);
    if (net === v.net) return [v];
    changed = true;
    return net ? [{ ...v, net }] : [];
  });
  if (changed) layout = { ...layout, traces, vias };
  if (layout.board.auto && (todo.length || removed)) layout = fitBoard(nl, layout);
  return layout;
}
