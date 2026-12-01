/**
 * Test helpers for the PCB designer: build a design from an example, and a
 * small Gerber RS-274X / Excellon reader to check the generated files.
 */
import { getExampleById } from '../data/examples';
import { buildSchematicNetlist, type SchematicNetlist } from '../schematic/netlist';
import { autoPlace, buildDesign } from '../pcb/design';
import type { PcbDesign, PcbLayout } from '../pcb/types';
import { exampleToSchematicInput } from './schematic-helpers';

export function exampleNetlist(id: string): SchematicNetlist {
  const ex = getExampleById(id);
  if (!ex) throw new Error(`no example ${id}`);
  return buildSchematicNetlist(exampleToSchematicInput(ex));
}

export function exampleDesign(id: string, layout?: PcbLayout): { nl: SchematicNetlist; design: PcbDesign } {
  const nl = exampleNetlist(id);
  return { nl, design: buildDesign(nl, layout ?? autoPlace(nl)) };
}

// ── Gerber reader ─────────────────────────────────────────────────────────

export interface Aperture {
  code: number;
  type: string;
  params: number[];
}

export interface GerberImage {
  format: { int: number; dec: number } | null;
  units: string | null;
  attrs: string[];
  apertures: Map<number, Aperture>;
  flashes: Array<{ x: number; y: number; ap: Aperture }>;
  draws: Array<{ x1: number; y1: number; x2: number; y2: number; ap: Aperture }>;
  ended: boolean;
}

/** Strict-enough RS-274X reader for the subset we write (throws on surprises). */
export function parseGerber(text: string): GerberImage {
  const img: GerberImage = { format: null, units: null, attrs: [], apertures: new Map(), flashes: [], draws: [], ended: false };
  let cur: Aperture | null = null;
  let x = 0;
  let y = 0;
  const scale = () => {
    if (!img.format) throw new Error('coordinate before %FS');
    return 10 ** img.format.dec;
  };
  const tokens = text.match(/%[^%]*%|[^*%\s][^*%]*\*/g) ?? [];
  for (const raw of tokens) {
    if (raw.startsWith('%')) {
      const body = raw.slice(1, -1).replace(/\*$/, '');
      if (body.startsWith('FS')) {
        const m = body.match(/^FSLAX(\d)(\d)Y(\d)(\d)$/);
        if (!m) throw new Error(`bad FS ${body}`);
        img.format = { int: Number(m[1]), dec: Number(m[2]) };
      } else if (body.startsWith('MO')) img.units = body.slice(2);
      else if (body.startsWith('AD')) {
        const m = body.match(/^ADD(\d+)([A-Z]),([\d.X]+)$/);
        if (!m) throw new Error(`bad AD ${body}`);
        const code = Number(m[1]);
        if (code < 10) throw new Error('aperture code < 10');
        img.apertures.set(code, { code, type: m[2], params: m[3].split('X').map(Number) });
      } else if (body.startsWith('TF') || body.startsWith('TA') || body.startsWith('TD')) img.attrs.push(body);
      else if (body === 'LPD' || body === 'LPC') {
        /* polarity */
      } else throw new Error(`unknown extended command ${body}`);
      continue;
    }
    const cmd = raw.slice(0, -1);
    if (cmd === 'M02') {
      img.ended = true;
      continue;
    }
    if (cmd === 'G01' || cmd === 'G75') continue;
    let m = cmd.match(/^D(\d+)$/);
    if (m && Number(m[1]) >= 10) {
      cur = img.apertures.get(Number(m[1])) ?? null;
      if (!cur) throw new Error(`undefined aperture D${m[1]}`);
      continue;
    }
    m = cmd.match(/^(?:X(-?\d+))?(?:Y(-?\d+))?D0([123])$/);
    if (!m) throw new Error(`unknown command ${cmd}`);
    const nx = m[1] !== undefined ? Number(m[1]) / scale() : x;
    const ny = m[2] !== undefined ? Number(m[2]) / scale() : y;
    if (!cur) throw new Error('operation without aperture');
    if (m[3] === '1') img.draws.push({ x1: x, y1: y, x2: nx, y2: ny, ap: cur });
    else if (m[3] === '3') img.flashes.push({ x: nx, y: ny, ap: cur });
    x = nx;
    y = ny;
  }
  return img;
}

export interface DrillFile {
  tools: Map<string, number>;
  holes: Array<{ x: number; y: number; d: number }>;
  metric: boolean;
}

export function parseExcellon(text: string): DrillFile {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  if (lines[0] !== 'M48') throw new Error('no M48 header');
  const tools = new Map<string, number>();
  const holes: DrillFile['holes'] = [];
  let metric = false;
  let tool = '';
  let inHeader = true;
  for (const l of lines.slice(1)) {
    if (!l || l.startsWith(';')) continue;
    if (inHeader) {
      if (l === '%') inHeader = false;
      else if (l.startsWith('METRIC')) metric = true;
      else {
        const m = l.match(/^T(\d+)C([\d.]+)$/);
        if (m) tools.set(`T${m[1]}`, Number(m[2]));
      }
      continue;
    }
    if (/^T\d+$/.test(l)) {
      if (!tools.has(l)) throw new Error(`undefined tool ${l}`);
      tool = l;
      continue;
    }
    const m = l.match(/^X(-?[\d.]+)Y(-?[\d.]+)$/);
    if (m) {
      holes.push({ x: Number(m[1]), y: Number(m[2]), d: tools.get(tool)! });
      continue;
    }
    if (['G90', 'G05', 'M30', 'FMAT,2'].includes(l)) continue;
    throw new Error(`unknown drill line ${l}`);
  }
  return { tools, holes, metric };
}
