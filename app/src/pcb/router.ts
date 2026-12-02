/**
 * Grid maze autorouter (Lee / A*), two layers or bottom-only.
 *
 * The board is a grid of cells (the layout's routing grid, 0.635 mm by
 * default). For each copper layer and each track width a map says, per
 * cell, which net may put a track centre there: free, one net only (inside
 * that net's clearance zone) or nobody. A track of width w through a cell
 * keeps `clearance` from foreign copper because every copper item blocks
 * the cells within (its edge + clearance + w/2).
 *
 * Nets are routed one by one, each by growing a tree: A* from every cell
 * already connected to the nearest unconnected island of the net. What
 * cannot be routed stays as ratsnest; a few net orders are tried and the
 * best result kept. Existing traces and vias are kept and routed around.
 */
import { netIslands } from './connectivity';
import { circleShape, padShape, pointShapeDist, r4, segShape, shapeBounds, type Shape } from './geometry';
import type { CopperLayer, PcbDesign, PcbLayout, PcbTrace, PcbVia, Pt } from './types';

export interface RouteOptions {
  /** 'two' = top + bottom with vias; 'bottom' = single sided (home etching). */
  layers?: 'two' | 'bottom';
  /** Limit on A* expansions per connection. */
  maxExpansions?: number;
  /** Stop trying other net orders after this long (ms). */
  timeBudgetMs?: number;
}

export interface RouteResult {
  layout: PcbLayout;
  /** Connections routed by this run. */
  routed: number;
  /** Connections left unrouted. */
  failed: number;
  failedNets: string[];
  /** Single-layer mode: wire jumpers needed for what could not be routed. */
  jumpers: number;
}

const FREE = -1;
const NOBODY = -2;

interface Grid {
  g: number;
  cols: number;
  rows: number;
  /** maps[widthClass][layer] for track centres; vias[widthClass] is per layer too. */
  track: Int32Array[][];
  via: Int32Array[];
  scratch?: { g: Float32Array; parent: Int32Array; dir: Int8Array };
}

interface RouteCtx {
  design: PcbDesign;
  grid: Grid;
  widths: number[];
  netIds: Map<string, number>;
  layers: CopperLayer[];
  clearance: number;
  viaSize: number;
}

const L = (l: CopperLayer) => (l === 'F' ? 0 : 1);
const LAYER: CopperLayer[] = ['F', 'B'];

function markShape(map: Int32Array, grid: Grid, s: Shape, net: number, clear: number): void {
  // Cells are only sampled at their centres; widen the zone so a straight
  // or 45° step between two free cells also keeps the clearance.
  const inflate = Math.sqrt(clear * clear + (grid.g * grid.g) / 2);
  const b = shapeBounds(s);
  const i1 = Math.max(0, Math.floor((b.x1 - inflate) / grid.g));
  const i2 = Math.min(grid.cols - 1, Math.ceil((b.x2 + inflate) / grid.g));
  const j1 = Math.max(0, Math.floor((b.y1 - inflate) / grid.g));
  const j2 = Math.min(grid.rows - 1, Math.ceil((b.y2 + inflate) / grid.g));
  for (let j = j1; j <= j2; j++) {
    for (let i = i1; i <= i2; i++) {
      if (pointShapeDist(i * grid.g, j * grid.g, s) >= inflate - 1e-6) continue;
      const k = j * grid.cols + i;
      const v = map[k];
      if (v === FREE) map[k] = net;
      else if (v !== net) map[k] = NOBODY;
    }
  }
}

/** Mark one copper item (on its layers) in every map. */
function markCopper(ctx: RouteCtx, s: Shape, layers: CopperLayer[], net: number): void {
  const { grid, widths, clearance, viaSize } = ctx;
  for (let w = 0; w < widths.length; w++) {
    for (const l of layers) markShape(grid.track[w][L(l)], grid, s, net, clearance + widths[w] / 2);
  }
  for (const l of layers) markShape(grid.via[L(l)], grid, s, net, clearance + viaSize / 2);
}

function buildGrid(ctx: Omit<RouteCtx, 'grid'>, g: number): Grid {
  const { design, widths, clearance, viaSize } = ctx;
  const W = design.layout.board.w;
  const H = design.layout.board.h;
  const cols = Math.floor(W / g) + 1;
  const rows = Math.floor(H / g) + 1;
  const n = cols * rows;
  const mk = () => new Int32Array(n).fill(FREE);
  const grid: Grid = { g, cols, rows, track: widths.map(() => [mk(), mk()]), via: [mk(), mk()] };
  // Board edge: centres must stay (clearance + half width) inside.
  const edge = (map: Int32Array, inset: number) => {
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        const x = i * g;
        const y = j * g;
        if (x < inset || y < inset || x > W - inset || y > H - inset) map[j * cols + i] = NOBODY;
      }
    }
  };
  widths.forEach((w, wi) => grid.track[wi].forEach((m) => edge(m, clearance + w / 2)));
  grid.via.forEach((m) => edge(m, clearance + viaSize / 2));
  return grid;
}

function netOf(ctx: RouteCtx, name: string, owner: number): number {
  // Unconnected pads and holes belong to nobody: every net keeps clear.
  return name ? (ctx.netIds.get(name) ?? NOBODY) : NOBODY - 1 - owner;
}

function markDesign(ctx: RouteCtx): void {
  const { design } = ctx;
  design.pads.forEach((p, i) => {
    const net = p.npth ? NOBODY : netOf(ctx, p.net, i);
    const s = p.npth ? circleShape(p.x, p.y, p.drill) : padShape(p);
    markCopper(ctx, s, p.npth || p.drill > 0 ? LAYER : ['F'], net < NOBODY ? NOBODY : net);
  });
  design.layout.traces.forEach((t) => {
    const net = netOf(ctx, t.net, 0);
    for (let s = 0; s + 1 < t.pts.length; s++) markCopper(ctx, segShape(t.pts[s], t.pts[s + 1], t.width), [t.layer], net);
  });
  design.layout.vias.forEach((v) => markCopper(ctx, circleShape(v.x, v.y, v.size), LAYER, netOf(ctx, v.net, 0)));
}

// ── Binary heap keyed by f-score ──────────────────────────────────────────

class Heap {
  private keys: number[] = [];
  private vals: number[] = [];
  get size(): number {
    return this.vals.length;
  }
  push(v: number, k: number): void {
    const a = this.keys;
    const b = this.vals;
    a.push(k);
    b.push(v);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p] <= k) break;
      a[i] = a[p];
      b[i] = b[p];
      i = p;
    }
    a[i] = k;
    b[i] = v;
  }
  pop(): number {
    const a = this.keys;
    const b = this.vals;
    const top = b[0];
    const k = a.pop()!;
    const v = b.pop()!;
    if (b.length) {
      let i = 0;
      const n = b.length;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && a[c + 1] < a[c]) c++;
        if (a[c] >= k) break;
        a[i] = a[c];
        b[i] = b[c];
        i = c;
      }
      a[i] = k;
      b[i] = v;
    }
    return top;
  }
}

const DIRS: Array<[number, number, number]> = [
  [1, 0, 1],
  [-1, 0, 1],
  [0, 1, 1],
  [0, -1, 1],
  [1, 1, Math.SQRT2],
  [1, -1, Math.SQRT2],
  [-1, 1, Math.SQRT2],
  [-1, -1, Math.SQRT2],
];

interface Endpoint {
  /** state = layer * cells + cell */
  states: Set<number>;
}

/** Cells of a pad usable by `net` (inside the pad, else the nearest free one). */
function padStates(ctx: RouteCtx, padIndex: number, net: number, wi: number): number[] {
  const { grid, design, layers } = ctx;
  const p = design.pads[padIndex];
  const s = padShape(p);
  const cells = grid.cols * grid.rows;
  const out: number[] = [];
  const padLayers = (p.drill > 0 ? LAYER : (['F'] as CopperLayer[])).filter((l) => layers.includes(l));
  const b = shapeBounds(s);
  const reach = grid.g * 1.5;
  const vertical = p.h >= p.w;
  const i1 = Math.max(0, Math.floor((b.x1 - reach) / grid.g));
  const i2 = Math.min(grid.cols - 1, Math.ceil((b.x2 + reach) / grid.g));
  const j1 = Math.max(0, Math.floor((b.y1 - reach) / grid.g));
  const j2 = Math.min(grid.rows - 1, Math.ceil((b.y2 + reach) / grid.g));
  let nearest: { d: number; k: number }[] = [];
  for (const l of padLayers) {
    const map = grid.track[wi][L(l)];
    for (let j = j1; j <= j2; j++) {
      for (let i = i1; i <= i2; i++) {
        const k = j * grid.cols + i;
        if (map[k] !== net && map[k] !== FREE) continue;
        const d = pointShapeDist(i * grid.g, j * grid.g, s);
        if (d <= 1e-6) out.push(L(l) * cells + k);
        else if (d < reach) {
          // Off-grid pad: stop just past its end, in line with it (a short
          // jog there stays clear of the neighbouring pads).
          const off = vertical ? Math.abs(i * grid.g - p.x) : Math.abs(j * grid.g - p.y);
          if (off <= grid.g / 2 + 1e-6) nearest.push({ d: d + off, k: L(l) * cells + k });
        }
      }
    }
  }
  if (out.length) return out;
  // Only thin tracks may stop next to a pad (wide ones retry thin).
  if (wi > 0) return [];
  nearest = nearest.sort((a, b2) => a.d - b2.d);
  return nearest.length ? [nearest[0].k] : [];
}

function stateXY(grid: Grid, st: number): Pt {
  const cells = grid.cols * grid.rows;
  const k = st % cells;
  return [r4((k % grid.cols) * grid.g), r4(Math.floor(k / grid.cols) * grid.g)];
}

/** A* from `from` to any state in `to`; returns the state path or null. */
function search(ctx: RouteCtx, from: Endpoint, to: Endpoint, target: Pt, net: number, wi: number, maxExp: number): number[] | null {
  const { grid, layers } = ctx;
  const cells = grid.cols * grid.rows;
  const N = cells * 2;
  // Scratch arrays live on the grid and are reset after each search, so a
  // search costs what it visits, not the board size.
  if (!grid.scratch || grid.scratch.g.length !== N) {
    grid.scratch = {
      g: new Float32Array(N).fill(Infinity),
      parent: new Int32Array(N).fill(-1),
      dir: new Int8Array(N).fill(-1),
    };
  }
  const { g: gScore, parent, dir } = grid.scratch;
  const touched: number[] = [];
  const reset = () => {
    for (const t of touched) {
      gScore[t] = Infinity;
      parent[t] = -1;
      dir[t] = -1;
    }
  };
  const heap = new Heap();
  const tx = target[0] / grid.g;
  const ty = target[1] / grid.g;
  const h = (k: number) => {
    const dx = Math.abs((k % grid.cols) - tx);
    const dy = Math.abs(Math.floor(k / grid.cols) - ty);
    return Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
  };
  const allowedLayer = layers.map(L);
  const usable = (map: Int32Array, k: number) => map[k] === FREE || map[k] === net;
  for (const st of from.states) {
    // A start cell must suit this track width too (the tree may hold cells
    // of thinner tracks).
    const sk = st % cells;
    if (!usable(grid.track[wi][st >= cells ? 1 : 0], sk)) continue;
    gScore[st] = 0;
    touched.push(st);
    heap.push(st, h(st % cells));
  }
  const viaCost = 6;
  let exp = 0;
  while (heap.size) {
    const st = heap.pop();
    if (to.states.has(st)) {
      const path: number[] = [];
      let c = st;
      while (c >= 0) {
        path.push(c);
        c = parent[c];
      }
      reset();
      return path.reverse();
    }
    if (++exp > maxExp) {
      reset();
      return null;
    }
    const layer = st >= cells ? 1 : 0;
    const k = st - layer * cells;
    const ci = k % grid.cols;
    const cj = (k - ci) / grid.cols;
    const gs = gScore[st];
    const map = grid.track[wi][layer];
    for (let d = 0; d < 8; d++) {
      const [dx, dy, cost] = DIRS[d];
      const ni = ci + dx;
      const nj = cj + dy;
      if (ni < 0 || nj < 0 || ni >= grid.cols || nj >= grid.rows) continue;
      const nk = nj * grid.cols + ni;
      if (!usable(map, nk)) continue;
      if (dx !== 0 && dy !== 0 && (!usable(map, cj * grid.cols + ni) || !usable(map, nj * grid.cols + ci))) continue;
      const bend = dir[st] >= 0 && dir[st] !== d ? 0.4 : 0;
      const ns = layer * cells + nk;
      const ng = gs + cost + bend;
      if (ng < gScore[ns]) {
        if (gScore[ns] === Infinity) touched.push(ns);
        gScore[ns] = ng;
        parent[ns] = st;
        dir[ns] = d;
        heap.push(ns, ng + h(nk));
      }
    }
    // Via to the other layer.
    if (allowedLayer.length === 2) {
      const other = 1 - layer;
      const os = other * cells + k;
      if (usable(grid.via[0], k) && usable(grid.via[1], k) && usable(grid.track[wi][other], k)) {
        const ng = gs + viaCost;
        if (ng < gScore[os]) {
          if (gScore[os] === Infinity) touched.push(os);
          gScore[os] = ng;
          parent[os] = st;
          dir[os] = -1;
          heap.push(os, ng + h(k));
        }
      }
    }
  }
  reset();
  return null;
}

/** Collinear-merge a polyline. */
function simplify(pts: Pt[]): Pt[] {
  const out: Pt[] = [];
  for (const p of pts) {
    if (out.length && out[out.length - 1][0] === p[0] && out[out.length - 1][1] === p[1]) continue;
    if (out.length >= 2) {
      const a = out[out.length - 2];
      const b = out[out.length - 1];
      const c1 = (b[0] - a[0]) * (p[1] - b[1]) - (b[1] - a[1]) * (p[0] - b[0]);
      if (Math.abs(c1) < 1e-9) {
        out[out.length - 1] = p;
        continue;
      }
    }
    out.push(p);
  }
  return out;
}

interface Attempt {
  traces: PcbTrace[];
  vias: PcbVia[];
  routed: number;
  failed: number;
  failedNets: string[];
  length: number;
}

function runOrder(design: PcbDesign, order: string[], opts: Required<RouteOptions>, idBase: number): Attempt {
  const s = design.layout.settings;
  const layers: CopperLayer[] = opts.layers === 'bottom' ? ['B'] : ['F', 'B'];
  const widths = [s.traceWidth, s.powerWidth];
  const netIds = new Map(design.nets.map((n, i) => [n.name, i]));
  const base = { design, widths, netIds, layers, clearance: s.clearance, viaSize: s.viaSize };
  const ctx: RouteCtx = { ...base, grid: buildGrid(base, s.grid) };
  // Single-sided: the top layer does not exist, block it entirely.
  markDesign(ctx);
  const islandsByNet = netIslands(design);
  const power = new Set(design.nets.filter((n) => n.power).map((n) => n.name));
  const cells = ctx.grid.cols * ctx.grid.rows;
  const traces: PcbTrace[] = [];
  const vias: PcbVia[] = [];
  let routed = 0;
  let failed = 0;
  let length = 0;
  const failedNets: string[] = [];
  let seq = idBase;

  for (const name of order) {
    const islands = islandsByNet.get(name);
    if (!islands || islands.length < 2) continue;
    const net = netIds.get(name)!;
    const wi = power.has(name) ? 1 : 0;
    // Tree = island 0; connect the nearest remaining island each step.
    const tree = new Set<number>();
    // Cell (state) → the pad it reaches, to join track ends to pad centres.
    // (per track width: a cell next to a pad suits a thin track only).
    const stateToPad = [new Map<number, number>(), new Map<number, number>()];
    const statesOf = (padIdx: number, w: number) => {
      const list = padStates(ctx, padIdx, net, w);
      for (const st of list) if (!stateToPad[w].has(st)) stateToPad[w].set(st, padIdx);
      return list;
    };
    const addPadStates = (padIdx: number, into: Set<number>) => {
      for (const st of statesOf(padIdx, wi)) into.add(st);
    };
    const addItemStates = (items: (typeof islands)[number]['items']) => {
      for (const it of items) {
        if (it.kind === 'pad') continue;
        const b = shapeBounds(it.shape);
        for (const l of it.layers) {
          if (!layers.includes(l)) continue;
          const i1 = Math.max(0, Math.floor(b.x1 / ctx.grid.g));
          const i2 = Math.min(ctx.grid.cols - 1, Math.ceil(b.x2 / ctx.grid.g));
          const j1 = Math.max(0, Math.floor(b.y1 / ctx.grid.g));
          const j2 = Math.min(ctx.grid.rows - 1, Math.ceil(b.y2 / ctx.grid.g));
          for (let j = j1; j <= j2; j++)
            for (let i = i1; i <= i2; i++)
              if (pointShapeDist(i * ctx.grid.g, j * ctx.grid.g, it.shape) <= 1e-6) tree.add(L(l) * cells + j * ctx.grid.cols + i);
        }
      }
    };
    const treePads: number[] = [...islands[0].pads];
    islands[0].pads.forEach((p) => addPadStates(p, tree));
    addItemStates(islands[0].items);
    const left = islands.slice(1);
    let netFailed = false;
    while (left.length) {
      // Nearest island to the tree's pads.
      let pick = 0;
      let bestD = Infinity;
      left.forEach((isl, idx) => {
        for (const a of isl.pads)
          for (const b of treePads) {
            const d = Math.hypot(design.pads[a].x - design.pads[b].x, design.pads[a].y - design.pads[b].y);
            if (d < bestD) {
              bestD = d;
              pick = idx;
            }
          }
      });
      const isl = left.splice(pick, 1)[0];
      const goal = new Set<number>();
      isl.pads.forEach((p) => addPadStates(p, goal));
      const tp = design.pads[isl.pads[0]];
      let path = tree.size && goal.size ? search(ctx, { states: tree }, { states: goal }, [tp.x, tp.y], net, wi, opts.maxExpansions) : null;
      let usedWi = wi;
      if (!path && wi > 0) {
        // Power track too wide for a tight spot: fall back to signal width.
        const goal0 = new Set<number>();
        isl.pads.forEach((p) => {
          for (const st of statesOf(p, 0)) goal0.add(st);
        });
        const tree0 = new Set<number>(tree);
        treePads.forEach((p) => {
          for (const st of statesOf(p, 0)) tree0.add(st);
        });
        path = search(ctx, { states: tree0 }, { states: goal0 }, [tp.x, tp.y], net, 0, opts.maxExpansions);
        usedWi = 0;
      }
      if (!path) {
        failed++;
        netFailed = true;
        continue;
      }
      routed++;
      // Split the path into per-layer runs, vias where the layer changes.
      const runs: Array<{ layer: number; pts: Pt[] }> = [];
      for (const st of path) {
        const layer = st >= cells ? 1 : 0;
        const xy = stateXY(ctx.grid, st);
        const last = runs[runs.length - 1];
        if (!last || last.layer !== layer) {
          if (last) {
            vias.push({ id: `v${seq++}`, net: name, x: xy[0], y: xy[1], size: ctx.viaSize, drill: s.viaDrill });
            markCopper(ctx, circleShape(xy[0], xy[1], ctx.viaSize), LAYER, net);
            tree.add(st);
            tree.add((1 - layer) * cells + (st % cells));
          }
          runs.push({ layer, pts: [xy] });
        } else last.pts.push(xy);
      }
      // Join the ends to the pad centres they sit on.
      const first = runs[0];
      const lastRun = runs[runs.length - 1];
      const joint = (padIdx: number, cell: Pt): Pt[] => {
        const p = design.pads[padIdx];
        const centre: Pt = [p.x, p.y];
        if (pointShapeDist(cell[0], cell[1], padShape(p)) <= 1e-6) return [centre];
        const elbow: Pt = p.h >= p.w ? [p.x, cell[1]] : [cell[0], p.y];
        return [centre, elbow];
      };
      const pa = stateToPad[usedWi].get(path[0]);
      if (pa !== undefined) first.pts.unshift(...joint(pa, first.pts[0]));
      const pb = stateToPad[usedWi].get(path[path.length - 1]);
      if (pb !== undefined) lastRun.pts.push(...joint(pb, lastRun.pts[lastRun.pts.length - 1]).reverse());
      for (const run of runs) {
        const pts = simplify(run.pts);
        if (pts.length < 2) continue;
        const layer = LAYER[run.layer];
        traces.push({ id: `t${seq++}`, net: name, layer, width: widths[usedWi], pts });
        for (let i = 0; i + 1 < pts.length; i++) {
          length += Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
          markCopper(ctx, segShape(pts[i], pts[i + 1], widths[usedWi]), [layer], net);
        }
      }
      for (const st of path) tree.add(st);
      isl.pads.forEach((p) => {
        addPadStates(p, tree);
        treePads.push(p);
      });
      addItemStates(isl.items);
    }
    if (netFailed) failedNets.push(name);
  }
  return { traces, vias, routed, failed, failedNets, length };
}

/** Route every open connection; keeps existing copper. */
export function autoroute(design: PcbDesign, options: RouteOptions = {}): RouteResult {
  const opts: Required<RouteOptions> = {
    layers: options.layers ?? 'two',
    maxExpansions: options.maxExpansions ?? 120_000,
    timeBudgetMs: options.timeBudgetMs ?? 6000,
  };
  const started = Date.now();
  const islands = netIslands(design);
  const power = new Set(design.nets.filter((n) => n.power).map((n) => n.name));
  const spread = (name: string) => {
    const pts = (islands.get(name) ?? []).flatMap((i) => i.pads.map((p) => design.pads[p]));
    if (!pts.length) return 0;
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    return Math.max(...xs) - Math.min(...xs) + Math.max(...ys) - Math.min(...ys);
  };
  const open = [...islands.keys()].filter((n) => (islands.get(n)?.length ?? 0) > 1);
  const byLen = [...open].sort((a, b) => spread(a) - spread(b));
  const orders = [
    byLen,
    [...byLen.filter((n) => !power.has(n)), ...byLen.filter((n) => power.has(n))],
    [...byLen.filter((n) => power.has(n)), ...byLen.filter((n) => !power.has(n))],
  ];
  const idBase = Date.now() % 1_000_000;
  let best: Attempt | null = null;
  const tried = new Set<string>();
  for (let i = 0; i < orders.length + 1; i++) {
    const order = i < orders.length ? orders[i] : best ? [...best.failedNets, ...byLen.filter((n) => !best!.failedNets.includes(n))] : byLen;
    const key = order.join('\u0000');
    if (tried.has(key)) continue;
    tried.add(key);
    const a = runOrder(design, order, opts, idBase + i * 10_000);
    if (!best || a.failed < best.failed || (a.failed === best.failed && a.length < best.length)) best = a;
    if (best.failed === 0 || Date.now() - started > opts.timeBudgetMs) break;
  }
  const b = best ?? { traces: [], vias: [], routed: 0, failed: 0, failedNets: [], length: 0 };
  return {
    layout: {
      ...design.layout,
      traces: [...design.layout.traces, ...b.traces],
      vias: [...design.layout.vias, ...b.vias],
    },
    routed: b.routed,
    failed: b.failed,
    failedNets: b.failedNets,
    jumpers: opts.layers === 'bottom' ? b.failed : 0,
  };
}
