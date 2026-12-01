/**
 * Fabrication outputs: Gerber RS-274X (X2 attributes, mm, 4.6 format) for
 * copper, silkscreen, solder mask and board outline, plus Excellon drill
 * files. The file names follow KiCad's, which JLCPCB / PCBWay recognise.
 *
 * Board coordinates are y-down; Gerber and Excellon are y-up with the
 * origin at the board's bottom-left corner, so y is flipped (y' = H - y).
 */
import { rotatePt } from './geometry';
import { strokeText } from './strokeFont';
import type { CopperLayer, FpGraphic, PcbDesign, PcbPart, PlacedPad, Pt } from './types';

export const SILK_WIDTH = 0.15;
export const MASK_EXPANSION = 0.05;
export const EDGE_WIDTH = 0.1;
export const REF_HEIGHT = 1.0;

const fmt = (v: number) => String(Math.round(v * 1e6));
const mm = (v: number) => v.toFixed(6);

class GerberWriter {
  private apertures = new Map<string, number>();
  private body: string[] = [];
  private current = -1;
  private header: string[];
  private H: number;
  constructor(header: string[], H: number) {
    this.header = header;
    this.H = H;
  }

  private ap(def: string): number {
    let d = this.apertures.get(def);
    if (d === undefined) {
      d = 10 + this.apertures.size;
      this.apertures.set(def, d);
    }
    if (d !== this.current) {
      this.body.push(`D${d}*`);
      this.current = d;
    }
    return d;
  }

  private xy(x: number, y: number): string {
    return `X${fmt(x)}Y${fmt(this.H - y)}`;
  }

  flashPad(p: Pick<PlacedPad, 'x' | 'y' | 'w' | 'h' | 'shape'>, grow = 0): void {
    const w = p.w + grow * 2;
    const h = p.h + grow * 2;
    if (p.shape === 'rect') this.ap(`R,${mm(w)}X${mm(h)}`);
    else if (p.shape === 'circle' || Math.abs(w - h) < 1e-6) this.ap(`C,${mm(Math.max(w, h))}`);
    else this.ap(`O,${mm(w)}X${mm(h)}`);
    this.body.push(`${this.xy(p.x, p.y)}D03*`);
  }

  flashCircle(x: number, y: number, d: number): void {
    this.ap(`C,${mm(d)}`);
    this.body.push(`${this.xy(x, y)}D03*`);
  }

  polyline(pts: Pt[], width: number): void {
    if (pts.length < 2) return;
    this.ap(`C,${mm(width)}`);
    this.body.push(`${this.xy(pts[0][0], pts[0][1])}D02*`);
    for (let i = 1; i < pts.length; i++) this.body.push(`${this.xy(pts[i][0], pts[i][1])}D01*`);
  }

  toString(): string {
    const out = [...this.header, '%FSLAX46Y46*%', '%MOMM*%', '%LPD*%'];
    for (const [def, d] of this.apertures) out.push(`%ADD${d}${def}*%`);
    out.push('G01*', ...this.body, 'M02*');
    return out.join('\n') + '\n';
  }
}

function attrs(func: string, polarity: 'Positive' | 'Negative'): string[] {
  return [
    '%TF.GenerationSoftware,CircuitMuse,PCB Designer,1.0*%',
    '%TF.SameCoordinates,Original*%',
    `%TF.FileFunction,${func}*%`,
    `%TF.FilePolarity,${polarity}*%`,
  ];
}

/** Footprint silkscreen in board coordinates (lines; circles as polygons). */
export function partSilk(part: PcbPart): Pt[][] {
  const { x, y, rot } = part.place;
  const T = (px: number, py: number): Pt => {
    const [dx, dy] = rotatePt(px, py, rot);
    return [x + dx, y + dy];
  };
  const out: Pt[][] = [];
  for (const g of part.footprint.silk as FpGraphic[]) {
    if (g.kind === 'line') out.push([T(g.x1, g.y1), T(g.x2, g.y2)]);
    else {
      const n = Math.max(16, Math.min(48, Math.round(g.r * 8)));
      const pts: Pt[] = [];
      for (let i = 0; i <= n; i++) {
        const a = (i / n) * Math.PI * 2;
        pts.push(T(g.cx + g.r * Math.cos(a), g.cy + g.r * Math.sin(a)));
      }
      out.push(pts);
    }
  }
  return out;
}

export function refPosition(part: PcbPart): Pt {
  const [dx, dy] = rotatePt(part.footprint.refAt[0], part.footprint.refAt[1], part.place.rot);
  return [part.place.x + dx, part.place.y + dy];
}

const padOnLayer = (p: PlacedPad, layer: CopperLayer) => !p.npth && (p.drill > 0 || layer === 'F');

function copper(design: PcbDesign, layer: CopperLayer): string {
  const H = design.layout.board.h;
  const w = new GerberWriter(attrs(`Copper,L${layer === 'F' ? 1 : 2},${layer === 'F' ? 'Top' : 'Bot'}`, 'Positive'), H);
  for (const p of design.pads) if (padOnLayer(p, layer)) w.flashPad(p);
  for (const v of design.layout.vias) w.flashCircle(v.x, v.y, v.size);
  for (const t of design.layout.traces) if (t.layer === layer) w.polyline(t.pts, t.width);
  return w.toString();
}

function mask(design: PcbDesign, layer: CopperLayer): string {
  const w = new GerberWriter(attrs(`Soldermask,${layer === 'F' ? 'Top' : 'Bot'}`, 'Negative'), design.layout.board.h);
  for (const p of design.pads) {
    if (p.npth) w.flashCircle(p.x, p.y, p.drill + MASK_EXPANSION * 2);
    else if (padOnLayer(p, layer)) w.flashPad(p, MASK_EXPANSION);
  }
  return w.toString();
}

function silk(design: PcbDesign): string {
  const w = new GerberWriter(attrs('Legend,Top', 'Positive'), design.layout.board.h);
  for (const part of design.parts) {
    for (const pl of partSilk(part)) w.polyline(pl, SILK_WIDTH);
    const [rx, ry] = refPosition(part);
    for (const pl of strokeText(part.ref, rx, ry, REF_HEIGHT)) w.polyline(pl, SILK_WIDTH);
  }
  return w.toString();
}

function edge(design: PcbDesign): string {
  const { w: W, h: H } = design.layout.board;
  const w = new GerberWriter(attrs('Profile,NP', 'Positive'), H);
  w.polyline(
    [
      [0, 0],
      [W, 0],
      [W, H],
      [0, H],
      [0, 0],
    ],
    EDGE_WIDTH,
  );
  return w.toString();
}

export interface DrillHole {
  x: number;
  y: number;
  d: number;
  plated: boolean;
}

export function drillHoles(design: PcbDesign): DrillHole[] {
  const holes: DrillHole[] = [];
  for (const p of design.pads) if (p.drill > 0) holes.push({ x: p.x, y: p.y, d: p.drill, plated: !p.npth });
  for (const v of design.layout.vias) holes.push({ x: v.x, y: v.y, d: v.drill, plated: true });
  return holes;
}

function excellon(holes: DrillHole[], H: number, plated: boolean): string {
  const tools = [...new Set(holes.map((h) => h.d.toFixed(3)))].sort((a, b) => Number(a) - Number(b));
  const out = [
    'M48',
    '; DRILL file {CircuitMuse PCB Designer} ',
    '; FORMAT={-:-/ absolute / metric / decimal}',
    `; #@! TF.FileFunction,${plated ? 'Plated,1,2,PTH' : 'NonPlated,1,2,NPTH'}`,
    'FMAT,2',
    'METRIC',
  ];
  tools.forEach((d, i) => out.push(`T${i + 1}C${d}`));
  out.push('%', 'G90', 'G05');
  tools.forEach((d, i) => {
    out.push(`T${i + 1}`);
    for (const h of holes) {
      if (h.d.toFixed(3) !== d) continue;
      out.push(`X${(Math.round(h.x * 1000) / 1000).toString()}Y${(Math.round((H - h.y) * 1000) / 1000).toString()}`);
    }
  });
  out.push('M30');
  return out.join('\n') + '\n';
}

/** All fabrication files, keyed by file name. */
export function generateFabFiles(design: PcbDesign, project: string): Record<string, string> {
  const H = design.layout.board.h;
  const files: Record<string, string> = {
    [`${project}-F_Cu.gbr`]: copper(design, 'F'),
    [`${project}-B_Cu.gbr`]: copper(design, 'B'),
    [`${project}-F_SilkS.gbr`]: silk(design),
    [`${project}-F_Mask.gbr`]: mask(design, 'F'),
    [`${project}-B_Mask.gbr`]: mask(design, 'B'),
    [`${project}-Edge_Cuts.gbr`]: edge(design),
  };
  const holes = drillHoles(design);
  files[`${project}.drl`] = excellon(
    holes.filter((h) => h.plated),
    H,
    true,
  );
  const npth = holes.filter((h) => !h.plated);
  if (npth.length) files[`${project}-NPTH.drl`] = excellon(npth, H, false);
  return files;
}
