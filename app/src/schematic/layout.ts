/**
 * Automatic schematic layout.
 *
 * Readability over routing: every connected pin gets a short stub ending in
 * a net label (or a power symbol for GND / +5V / +3V3), so there are no
 * crossing wires to untangle. Boards are stacked in a column on the left;
 * the other parts flow in rows to the right, ordered so parts that talk to
 * the same board (and the same board pins) sit next to each other.
 *
 * All coordinates are schematic millimetres with Y pointing DOWN (KiCad
 * sheet coordinates). Symbol origins are snapped to the 2.54 mm grid so
 * every pin end lands on the 1.27 mm connection grid.
 */
import type { SchematicNetlist, SchPart } from './netlist';
import {
  CHAR_W,
  type PinAngle,
  type PowerNet,
  type SymPin,
  pinOutwardAngle,
  powerBaseAngle,
} from './symbols';

export interface Rect {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface PlacedPart {
  part: SchPart;
  /** Symbol origin on the sheet. */
  x: number;
  y: number;
  bounds: Rect;
  /** Index into SchematicLayout.bands: the wire band below this part's row. */
  band?: number;
}

export interface PlacedStub {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface PlacedLabel {
  net: string;
  x: number;
  y: number;
  /** Text direction (KiCad label angle): 0 right, 90 up, 180 left, 270 down. */
  angle: PinAngle;
  justify: 'left' | 'right';
}

export interface PlacedPower {
  net: PowerNet;
  x: number;
  y: number;
  rotation: PinAngle;
}

export interface PlacedNoConnect {
  x: number;
  y: number;
}

export interface SchematicLayout {
  parts: PlacedPart[];
  stubs: PlacedStub[];
  labels: PlacedLabel[];
  powers: PlacedPower[];
  noConnects: PlacedNoConnect[];
  /** Extent of everything placed (sheet mm). */
  bounds: Rect;
  paper: { name: string; width: number; height: number };
  /** Drawing sheet (mm): the paper, or larger when the circuit outgrows A0. */
  sheet: { width: number; height: number };
  /** Wire bands below each row of parts (in-app wires; see netWires). */
  bands?: WireBand[];
}

/** Room below a row of parts where each wired net gets its own track. */
export interface WireBand {
  /** Bottom of the row; tracks sit one grid step apart below it. */
  y: number;
  /** Margin the band's buses run down: boards left, other parts right. */
  side: 'left' | 'right';
}

export const STUB = 2.54;
const PITCH = 2.54;
const MARGIN = 25.4;
const GAP = 7.62;

/** Unit vector in sheet coordinates (y down) for a y-up angle. */
export function dirOf(angle: PinAngle): [number, number] {
  switch (angle) {
    case 0:
      return [1, 0];
    case 90:
      return [0, -1];
    case 180:
      return [-1, 0];
    default:
      return [0, 1];
  }
}

/** Sheet position of a pin's connection point for a symbol at (x, y). */
export function pinEnd(x: number, y: number, p: SymPin): [number, number] {
  return [round(x + p.x), round(y - p.y)];
}

function round(v: number): number {
  return Math.round(v * 10000) / 10000;
}

const snapUp = (v: number) => Math.ceil(v / PITCH - 1e-9) * PITCH;

export function labelLength(text: string): number {
  return text.length * CHAR_W + 2.54;
}

/** Bounds of a part (symbol, labels, fields) relative to its origin. */
function localBounds(part: SchPart): Rect {
  const s = part.symbol;
  const r: Rect = { x1: s.bbox.x1, y1: -s.bbox.y2, x2: s.bbox.x2, y2: -s.bbox.y1 };
  const grow = (x: number, y: number) => {
    if (x < r.x1) r.x1 = x;
    if (x > r.x2) r.x2 = x;
    if (y < r.y1) r.y1 = y;
    if (y > r.y2) r.y2 = y;
  };
  s.pins.forEach((p) => {
    const net = netOfPin(part, p.number);
    if (!net) return;
    const [dx, dy] = dirOf(pinOutwardAngle(p));
    const ext = STUB + (isPower(net) ? 5.08 : labelLength(net));
    const ex = p.x + dx * ext;
    const ey = -p.y + dy * ext;
    grow(ex, ey);
    // Label text height / power symbol width across the stub direction.
    if (dx !== 0) {
      grow(ex, ey - 1.6);
      grow(ex, ey + 1.6);
    } else {
      const half = isPower(net) ? net.length * CHAR_W * 0.5 + 0.6 : 1.6;
      grow(ex - half, ey);
      grow(ex + half, ey);
    }
  });
  for (const [f, text] of [
    [s.refField, part.ref],
    [s.valueField, part.value],
  ] as const) {
    if (f.hide) continue;
    const w = text.length * CHAR_W;
    const fx = f.x;
    const fy = -f.y;
    const x1 = f.justify === 'left' ? fx : f.justify === 'right' ? fx - w : fx - w / 2;
    grow(x1, fy - 1.3);
    grow(x1 + w, fy + 1.3);
  }
  return r;
}

/**
 * Which signal nets the in-app view draws as wires: nets on two or more pins
 * (a net on one pin keeps its label).
 */
function wiredNetSet(parts: SchPart[]): Set<string> {
  const count = new Map<string, number>();
  for (const part of parts) {
    for (const p of part.symbol.pins) {
      const net = netOfPin(part, p.number);
      if (net && !isPower(net)) count.set(net, (count.get(net) ?? 0) + 1);
    }
  }
  return new Set([...count].filter(([, n]) => n >= 2).map(([net]) => net));
}

interface PinRoute {
  pin: SymPin;
  net: string;
  side: 'left' | 'right' | 'top' | 'bottom';
}

/**
 * The wired pins of a part, grouped by the side they leave from, each in
 * the order that keeps their wires from crossing one another.
 */
function wiredPins(part: SchPart, wired: Set<string>) {
  const left: PinRoute[] = [];
  const right: PinRoute[] = [];
  const top: PinRoute[] = [];
  const bottom: PinRoute[] = [];
  for (const pin of part.symbol.pins) {
    const net = netOfPin(part, pin.number);
    if (!net || !wired.has(net)) continue;
    const a = pinOutwardAngle(pin);
    if (a === 0) right.push({ pin, net, side: 'right' });
    else if (a === 180) left.push({ pin, net, side: 'left' });
    else if (a === 90) top.push({ pin, net, side: 'top' });
    else bottom.push({ pin, net, side: 'bottom' });
  }
  // Symbol y points up: higher pins first. Top pins left to right.
  left.sort((a, b) => b.pin.y - a.pin.y);
  right.sort((a, b) => b.pin.y - a.pin.y);
  top.sort((a, b) => a.pin.x - b.pin.x);
  return { left, right, top, bottom };
}

/**
 * Room around a part for its wires in the in-app view: one vertical lane per
 * side pin (top pins share the left side), one height per top pin.
 */
function laneSpace(part: SchPart, wired: Set<string>): { left: number; right: number; top: number } {
  const w = wiredPins(part, wired);
  return { left: (w.left.length + w.top.length) * PITCH, right: w.right.length * PITCH, top: w.top.length * PITCH };
}

/** Distinct wired nets on these parts: one horizontal track each below a row. */
function trackCount(parts: SchPart[], wired: Set<string>): number {
  const nets = new Set<string>();
  for (const part of parts) {
    for (const p of part.symbol.pins) {
      const net = netOfPin(part, p.number);
      if (net && wired.has(net)) nets.add(net);
    }
  }
  return nets.size;
}

/** Net on the part pin with this number (null when unconnected). */
export function netOfPin(part: SchPart, number: string): string | null {
  return part.pins.find((p) => p.number === number)?.net ?? null;
}

/** GND, +5V, +3V3 and part-defined rails (+9V, +1V5, -5V, VIN) get power symbols. */
export function isPower(net: string): net is PowerNet {
  return net === 'GND' || net === 'VIN' || /^[+-]\d+V\d*$/.test(net);
}

const PAPERS: Array<{ name: string; width: number; height: number }> = [
  { name: 'A4', width: 297, height: 210 },
  { name: 'A3', width: 420, height: 297 },
  { name: 'A2', width: 594, height: 420 },
  { name: 'A1', width: 841, height: 594 },
  { name: 'A0', width: 1189, height: 841 },
];

export function layoutSchematic(netlist: SchematicNetlist): SchematicLayout {
  const parts = netlist.parts;
  const boards = parts.filter((p) => p.kind === 'board');
  const others = parts.filter((p) => p.kind !== 'board');
  const wired = wiredNetSet(parts);

  // Which board pins each net touches (board index, pin row) for grouping.
  const netAnchor = new Map<string, number>();
  boards.forEach((b, bi) => {
    b.pins.forEach((p, pi) => {
      if (!p.net || isPower(p.net)) return;
      if (!netAnchor.has(p.net)) netAnchor.set(p.net, bi * 1000 + pi);
    });
  });
  const anchorOf = (p: SchPart): number => {
    let best = Infinity;
    for (const pin of p.pins) {
      if (!pin.net) continue;
      const a = netAnchor.get(pin.net);
      if (a !== undefined && a < best) best = a;
    }
    return best;
  };
  // Seeds sorted by the board pin they hang off; then walk signal nets
  // depth-first so a chain (pin → resistor → LED) stays together.
  const seeds = others
    .map((p, i) => ({ p, i, a: anchorOf(p) }))
    .sort((u, v) => u.a - v.a || u.i - v.i)
    .map((o) => o.p);
  const byNet = new Map<string, SchPart[]>();
  for (const p of others) {
    for (const pin of p.pins) {
      if (!pin.net || isPower(pin.net)) continue;
      const list = byNet.get(pin.net) ?? [];
      if (!list.includes(p)) list.push(p);
      byNet.set(pin.net, list);
    }
  }
  const order: SchPart[] = [];
  const visited = new Set<SchPart>();
  const visit = (p: SchPart) => {
    if (visited.has(p)) return;
    visited.add(p);
    order.push(p);
    for (const pin of p.pins) {
      if (!pin.net || isPower(pin.net)) continue;
      for (const q of byNet.get(pin.net) ?? []) visit(q);
    }
  };
  for (const p of seeds) visit(p);

  const placed: PlacedPart[] = [];
  const bands: WireBand[] = [];
  let cursorY = MARGIN;
  let boardsRight = MARGIN;

  // Boards: one column, each with its wire band below it. The wire buses
  // of board nets run down the left margin, so leave room for them.
  const boardNets = new Set<string>();
  for (const b of boards) for (const p of b.pins) if (p.net && wired.has(p.net)) boardNets.add(p.net);
  const leftBus = boardNets.size * PITCH;
  for (const b of boards) {
    const lb = localBounds(b);
    const lanes = laneSpace(b, wired);
    const x = snapUp(MARGIN + leftBus + lanes.left - lb.x1);
    const y = snapUp(cursorY + lanes.top - lb.y1);
    const bottom = y + lb.y2;
    bands.push({ y: bottom, side: 'left' });
    placed.push({ part: b, x, y, bounds: offset(lb, x, y), band: bands.length - 1 });
    cursorY = bottom + trackCount([b], wired) * PITCH + GAP;
    boardsRight = Math.max(boardsRight, x + lb.x2 + lanes.right);
  }

  // Other parts: shelf packing in rows to the right of the boards, each row
  // with its wire band (one track per net) below it.
  const startX = boards.length ? boardsRight + GAP * 2 : MARGIN;
  const boardsBottom = cursorY - GAP;
  const sized = order.map((p) => ({ p, lb: localBounds(p), lanes: laneSpace(p, wired) }));
  const area = sized.reduce(
    (s, o) => s + (o.lb.x2 - o.lb.x1 + o.lanes.left + o.lanes.right + GAP) * (o.lb.y2 - o.lb.y1 + o.lanes.top + GAP * 2),
    0,
  );
  const pack = (rowLimit: number) => {
    const out: PlacedPart[] = [];
    const rows: WireBand[] = [];
    let x = startX;
    let rowTop = MARGIN;
    let rowH = 0;
    let right = startX;
    let row: SchPart[] = [];
    const closeRow = () => {
      rows.push({ y: rowTop + rowH, side: 'right' });
      rowTop += rowH + trackCount(row, wired) * PITCH + GAP;
      rowH = 0;
      row = [];
    };
    for (const { p, lb, lanes } of sized) {
      const w = lb.x2 - lb.x1 + lanes.left + lanes.right;
      if (x > startX && x + w > startX + rowLimit) {
        closeRow();
        x = startX;
      }
      const ox = snapUp(x + lanes.left - lb.x1);
      const oy = snapUp(rowTop + lanes.top - lb.y1);
      out.push({ part: p, x: ox, y: oy, bounds: offset(lb, ox, oy), band: rows.length });
      row.push(p);
      x = ox + lb.x2 + lanes.right + GAP;
      right = Math.max(right, ox + lb.x2 + lanes.right);
      rowH = Math.max(rowH, oy + lb.y2 - rowTop);
    }
    if (row.length) closeRow();
    return { parts: out, rows, right, bottom: rowTop - GAP };
  };
  // Pick the smallest paper the drawing fits on: try a row width that fills
  // each paper's width and keep the first packing that also fits its height.
  let packed = pack(Math.max(160, Math.sqrt(area * 1.6)));
  let paper: SchematicLayout['paper'] | null = null;
  const fitsOn = (pk: typeof packed, pa: (typeof PAPERS)[number]) =>
    Math.max(pk.right, boardsRight) + MARGIN <= pa.width && Math.max(pk.bottom, boardsBottom) + MARGIN <= pa.height;
  for (const pa of PAPERS) {
    if (fitsOn(packed, pa)) {
      paper = pa;
      break;
    }
    const wide = pack(Math.max(40, pa.width - MARGIN - startX));
    if (fitsOn(wide, pa)) {
      packed = wide;
      paper = pa;
      break;
    }
  }
  const bandBase = bands.length;
  for (const pp of packed.parts) placed.push({ ...pp, band: (pp.band ?? 0) + bandBase });
  bands.push(...packed.rows);

  // Stubs, labels, power symbols, no-connect markers.
  const stubs: PlacedStub[] = [];
  const labels: PlacedLabel[] = [];
  const powers: PlacedPower[] = [];
  const noConnects: PlacedNoConnect[] = [];
  for (const pp of placed) {
    pp.part.symbol.pins.forEach((sp) => {
      const net = netOfPin(pp.part, sp.number);
      const [ex, ey] = pinEnd(pp.x, pp.y, sp);
      if (!net) {
        noConnects.push({ x: ex, y: ey });
        return;
      }
      const out = pinOutwardAngle(sp);
      const [dx, dy] = dirOf(out);
      const sx = round(ex + dx * STUB);
      const sy = round(ey + dy * STUB);
      stubs.push({ x1: ex, y1: ey, x2: sx, y2: sy });
      if (isPower(net)) {
        const rot = ((out - powerBaseAngle(net) + 360) % 360) as PinAngle;
        powers.push({ net, x: sx, y: sy, rotation: rot });
      } else {
        labels.push({ net, x: sx, y: sy, angle: out, justify: out === 0 || out === 90 ? 'left' : 'right' });
      }
    });
  }

  const bounds: Rect = { x1: MARGIN, y1: MARGIN, x2: MARGIN + 50, y2: MARGIN + 30 };
  for (const pp of placed) {
    bounds.x1 = Math.min(bounds.x1, pp.bounds.x1);
    bounds.y1 = Math.min(bounds.y1, pp.bounds.y1);
    bounds.x2 = Math.max(bounds.x2, pp.bounds.x2);
    bounds.y2 = Math.max(bounds.y2, pp.bounds.y2);
  }
  const needW = bounds.x2 + MARGIN;
  const needH = bounds.y2 + MARGIN;
  const named = paper ?? PAPERS.find((p) => p.width >= needW && p.height >= needH) ?? PAPERS[PAPERS.length - 1];
  // Past A0 there is no bigger standard sheet: keep A0 as the KiCad paper
  // name and report the real extent so views and prints scale to fit.
  const sheet = { width: Math.max(named.width, Math.ceil(needW)), height: Math.max(named.height, Math.ceil(needH)) };

  return { parts: placed, stubs, labels, powers, noConnects, bounds, paper: named, sheet, bands };
}

function offset(r: Rect, x: number, y: number): Rect {
  return { x1: r.x1 + x, y1: r.y1 + y, x2: r.x2 + x, y2: r.y2 + y };
}

export interface NetWire {
  net: string;
  /** Orthogonal polyline through these points (sheet mm). */
  points: [number, number][];
  /** A horizontal track that joins a net's pins below one row of parts. */
  trunk?: boolean;
  /** A margin bus or bottom channel joining a net's tracks across rows. */
  bus?: boolean;
}

const EPS = 1e-6;
const key = (v: number) => Math.round(v * 1000);

function push<K, T>(m: Map<K, T[]>, k: K, v: T): void {
  const list = m.get(k);
  if (list) list.push(v);
  else m.set(k, [v]);
}

const wireCache = new WeakMap<SchematicLayout, NetWire[]>();

/**
 * Wires for the in-app view (the KiCad export keeps net labels, the KiCad
 * convention; power nets keep their GND/+5V/+3V3 symbols).
 *
 * Every route has its own room, reserved by the layout, so two different
 * nets can cross but never run along the same line or touch:
 *  - each wired pin leaves its part to its own vertical lane beside the part
 *    (top pins first rise to their own height, bottom pins drop straight);
 *  - the lane drops into the band below the part's row, where each net has
 *    its own horizontal track joining that net's pins in the row;
 *  - a net spread over several rows gets its own bus in the margin (left of
 *    the boards, right of everything else) joining its tracks, and a net on
 *    both a board and other parts gets its own channel below everything.
 * Junction dots then only appear where a net really branches. Pure function
 * of the layout, cached per layout object.
 */
export function netWires(layout: SchematicLayout): NetWire[] {
  const cached = wireCache.get(layout);
  if (cached) return cached;
  const wired = wiredNetSet(layout.parts.map((pp) => pp.part));
  const bands = layout.bands ?? [];
  const wires: NetWire[] = [];
  // Per band, the track index of each net (assigned once all drops are known).
  const trackOf = bands.map(() => new Map<string, number>());
  const trackY = (band: number, net: string) => round(bands[band].y + PITCH * (1 + trackOf[band].get(net)!));
  // Where each net's drops land: band → x positions on its track.
  const landings = new Map<string, Map<number, number[]>>();
  const pending: Array<{ net: string; band: number; path: [number, number][] }> = [];

  for (const pp of layout.parts) {
    const band = pp.band;
    if (band === undefined || !bands[band]) continue;
    const w = wiredPins(pp.part, wired);
    const drop = (r: PinRoute, path: [number, number][]) => {
      pending.push({ net: r.net, band, path });
      const perBand = landings.get(r.net) ?? new Map<number, number[]>();
      push(perBand, band, path[path.length - 1][0]);
      landings.set(r.net, perBand);
    };
    const start = (r: PinRoute): [number, number] => {
      const [ex, ey] = pinEnd(pp.x, pp.y, r.pin);
      const [dx, dy] = dirOf(pinOutwardAngle(r.pin));
      return [round(ex + dx * STUB), round(ey + dy * STUB)];
    };
    // Left pins: the highest pin takes the outermost of the left-pin lanes.
    w.left.forEach((r, i) => {
      const [sx, sy] = start(r);
      const lx = round(pp.bounds.x1 - PITCH * (w.left.length - i));
      drop(r, [
        [sx, sy],
        [lx, sy],
      ]);
    });
    w.right.forEach((r, i) => {
      const [sx, sy] = start(r);
      const rx = round(pp.bounds.x2 + PITCH * (w.right.length - i));
      drop(r, [
        [sx, sy],
        [rx, sy],
      ]);
    });
    // Top pins, left to right: rise to a height above the part (the
    // leftmost lowest), go left to a lane outside the left-pin lanes.
    w.top.forEach((r, i) => {
      const [sx, sy] = start(r);
      const h = round(pp.bounds.y1 - PITCH * (1 + i));
      const lx = round(pp.bounds.x1 - PITCH * (w.left.length + 1 + i));
      drop(r, [
        [sx, sy],
        [sx, h],
        [lx, h],
      ]);
    });
    w.bottom.forEach((r) => drop(r, [start(r)]));
  }

  // Track order per band: tracks run toward their bus (left for boards,
  // right otherwise), so the net whose track is shortest takes the
  // top track and the drops nest instead of crossing other tracks.
  bands.forEach((b, i) => {
    const nets: Array<{ net: string; x: number }> = [];
    for (const [net, perBand] of landings) {
      const xs = perBand.get(i);
      if (xs) nets.push({ net, x: b.side === 'left' ? Math.max(...xs) : -Math.min(...xs) });
    }
    nets.sort((u, v) => u.x - v.x).forEach((n, k) => trackOf[i].set(n.net, k));
  });
  for (const { net, band, path } of pending) {
    const [x, y] = path[path.length - 1];
    const ty = trackY(band, net);
    if (y !== ty) path.push([x, ty]);
    wires.push({ net, points: path });
  }

  // Margins for the buses: left of the boards, right of everything.
  let leftBase = Infinity;
  let rightBase = -Infinity;
  let bottomBase = layout.bounds.y2;
  for (const pp of layout.parts) {
    const lanes = laneSpace(pp.part, wired);
    if (pp.band !== undefined && bands[pp.band]?.side === 'left') leftBase = Math.min(leftBase, pp.bounds.x1 - lanes.left);
    rightBase = Math.max(rightBase, pp.bounds.x2 + lanes.right);
  }
  bands.forEach((b, i) => {
    bottomBase = Math.max(bottomBase, b.y + PITCH * trackOf[i].size);
  });
  // Nets that need a bus (tracks in several bands) and/or a channel (on
  // both sides). The net whose first track is highest gets the outermost bus
  // and the lowest channel, so buses and channels nest instead of crossing.
  const plan = [...landings].map(([net, perBand]) => {
    const sides = new Set([...perBand.keys()].map((b) => bands[b].side));
    const topOn = (side: 'left' | 'right') =>
      Math.min(...[...perBand.keys()].filter((b) => bands[b].side === side).map((b) => trackY(b, net)));
    const top = { left: topOn('left'), right: topOn('right') };
    return { net, perBand, sides, top, needsBus: perBand.size > 1 || sides.size > 1, both: sides.size > 1 };
  });
  const rank = (list: typeof plan, side: 'left' | 'right') => {
    const m = new Map<string, number>();
    [...list].sort((a, b) => b.top[side] - a.top[side]).forEach((n, i) => m.set(n.net, i + 1));
    return m;
  };
  const leftRank = rank(
    plan.filter((n) => n.needsBus && n.sides.has('left')),
    'left',
  );
  const rightRank = rank(
    plan.filter((n) => n.needsBus && n.sides.has('right')),
    'right',
  );
  // Channels nest with the board-side buses (the two sides may disagree).
  const channelRank = rank(
    plan.filter((n) => n.both),
    'left',
  );

  for (const { net, perBand, both } of plan) {
    const busX = { left: NaN, right: NaN };
    if (leftRank.has(net)) busX.left = round(leftBase - PITCH * leftRank.get(net)!);
    if (rightRank.has(net)) busX.right = round(rightBase + PITCH * rightRank.get(net)!);
    const busYs: Record<'left' | 'right', number[]> = { left: [], right: [] };
    for (const [band, xs] of perBand) {
      const y = trackY(band, net);
      const side = bands[band].side;
      const all = Number.isNaN(busX[side]) ? xs : [...xs, busX[side]];
      const x1 = Math.min(...all);
      const x2 = Math.max(...all);
      if (x2 - x1 > EPS) wires.push({ net, points: [[x1, y], [x2, y]], trunk: true });
      busYs[side].push(y);
    }
    if (both) {
      const cy = round(bottomBase + PITCH * channelRank.get(net)!);
      busYs.left.push(cy);
      busYs.right.push(cy);
      wires.push({ net, points: [[busX.left, cy], [busX.right, cy]], bus: true });
    }
    for (const side of ['left', 'right'] as const) {
      if (Number.isNaN(busX[side]) || busYs[side].length < 2) continue;
      wires.push({
        net,
        points: [
          [busX[side], Math.min(...busYs[side])],
          [busX[side], Math.max(...busYs[side])],
        ],
        bus: true,
      });
    }
  }
  wireCache.set(layout, wires);
  return wires;
}

/**
 * Junction dots: points where three or more wire ends of the same net meet
 * (a drop landing mid-track, a track meeting its bus). A plain corner, such
 * as a drop meeting the end of its track, gets no dot.
 */
export function junctionDots(wires: NetWire[]): Array<{ net: string; x: number; y: number }> {
  const byNet = new Map<string, NetWire[]>();
  for (const w of wires) push(byNet, w.net, w);
  const dots: Array<{ net: string; x: number; y: number }> = [];
  for (const [net, list] of byNet) {
    const segs: Array<[number, number, number, number]> = [];
    const pts = new Map<string, [number, number]>();
    for (const w of list) {
      w.points.forEach(([x, y], i) => {
        pts.set(`${key(x)},${key(y)}`, [x, y]);
        if (i === 0) return;
        const [px, py] = w.points[i - 1];
        if (Math.abs(px - x) > EPS || Math.abs(py - y) > EPS) segs.push([px, py, x, y]);
      });
    }
    for (const [x, y] of pts.values()) {
      let degree = 0;
      for (const [x1, y1, x2, y2] of segs) {
        const atEnd = (Math.abs(x - x1) < EPS && Math.abs(y - y1) < EPS) || (Math.abs(x - x2) < EPS && Math.abs(y - y2) < EPS);
        if (atEnd) degree += 1;
        else if (x > Math.min(x1, x2) - EPS && x < Math.max(x1, x2) + EPS && y > Math.min(y1, y2) - EPS && y < Math.max(y1, y2) + EPS)
          degree += 2;
      }
      if (degree >= 3) dots.push({ net, x, y });
    }
  }
  return dots;
}

/** Extent of the parts plus every routed wire (sheet mm). */
export function drawingBounds(layout: SchematicLayout, wires: NetWire[] = netWires(layout)): Rect {
  const b = { ...layout.bounds };
  for (const w of wires) {
    for (const [x, y] of w.points) {
      b.x1 = Math.min(b.x1, x);
      b.y1 = Math.min(b.y1, y);
      b.x2 = Math.max(b.x2, x);
      b.y2 = Math.max(b.y2, y);
    }
  }
  return b;
}
