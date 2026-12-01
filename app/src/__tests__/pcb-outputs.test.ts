/**
 * PCB outputs: Gerber RS-274X layers and Excellon drill files read back
 * with our own parser, the KiCad .kicad_pcb checked by kicad-cli (DRC and
 * its own Gerber export, compared pad by pad with ours), and the print.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync, execSync } from 'child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { buildDesign } from '../pcb/design';
import { autoroute } from '../pcb/router';
import { generateFabFiles, drillHoles } from '../pcb/gerber';
import { generateKicadPcb } from '../pcb/kicadPcb';
import { buildPrintHtml } from '../pcb/print';
import { exampleDesign, parseExcellon, parseGerber, type GerberImage } from './pcb-helpers';
import { exampleProjects } from '../data/examples';
import { runDrc } from '../pcb/drc';
import { parseSExpr } from './schematic-helpers';
import type { PcbDesign } from '../pcb/types';

function routed(id: string): PcbDesign {
  const { nl, design } = exampleDesign(id);
  return buildDesign(nl, autoroute(design, { layers: 'two' }).layout);
}

const fn = (img: GerberImage) => img.attrs.find((a) => a.startsWith('TF.FileFunction'));

describe('Gerber + drill', () => {
  const design = routed('fade-led');
  const files = generateFabFiles(design, 'blink');
  const { w: W, h: H } = design.layout.board;

  it('writes every layer JLCPCB / PCBWay expect, with KiCad names', () => {
    expect(Object.keys(files).sort()).toEqual(
      ['blink-B_Cu.gbr', 'blink-B_Mask.gbr', 'blink-Edge_Cuts.gbr', 'blink-F_Cu.gbr', 'blink-F_Mask.gbr', 'blink-F_SilkS.gbr', 'blink-NPTH.drl', 'blink.drl'].sort(),
    );
    const want: Record<string, string> = {
      'blink-F_Cu.gbr': 'TF.FileFunction,Copper,L1,Top',
      'blink-B_Cu.gbr': 'TF.FileFunction,Copper,L2,Bot',
      'blink-F_SilkS.gbr': 'TF.FileFunction,Legend,Top',
      'blink-F_Mask.gbr': 'TF.FileFunction,Soldermask,Top',
      'blink-B_Mask.gbr': 'TF.FileFunction,Soldermask,Bot',
      'blink-Edge_Cuts.gbr': 'TF.FileFunction,Profile,NP',
    };
    for (const [name, func] of Object.entries(want)) {
      const img = parseGerber(files[name]);
      expect(img.format, name).toEqual({ int: 4, dec: 6 });
      expect(img.units, name).toBe('MM');
      expect(img.ended, `${name} ends with M02`).toBe(true);
      expect(fn(img), name).toBe(func);
    }
  });

  it('copper flashes every pad and via, all inside the outline', () => {
    const top = parseGerber(files['blink-F_Cu.gbr']);
    const bot = parseGerber(files['blink-B_Cu.gbr']);
    const copperPads = design.pads.filter((p) => !p.npth);
    expect(top.flashes).toHaveLength(copperPads.length + design.layout.vias.length);
    expect(bot.flashes).toHaveLength(copperPads.filter((p) => p.drill > 0).length + design.layout.vias.length);
    // Pad 1 of each part is square: a rectangular aperture flash.
    expect(top.flashes.filter((f) => f.ap.type === 'R').length).toBeGreaterThanOrEqual(design.parts.length);
    // Each pad flash sits on a pad centre (y flipped).
    for (const p of copperPads) {
      expect(top.flashes.some((f) => Math.abs(f.x - p.x) < 1e-5 && Math.abs(f.y - (H - p.y)) < 1e-5), `${p.number}`).toBe(true);
    }
    for (const img of [top, bot]) {
      for (const f of img.flashes) {
        expect(f.x).toBeGreaterThan(0);
        expect(f.x).toBeLessThan(W);
        expect(f.y).toBeGreaterThan(0);
        expect(f.y).toBeLessThan(H);
      }
      for (const d of img.draws) {
        const r = d.ap.params[0] / 2;
        for (const [x, y] of [[d.x1, d.y1], [d.x2, d.y2]]) {
          expect(x - r).toBeGreaterThanOrEqual(0);
          expect(y - r).toBeGreaterThanOrEqual(0);
          expect(x + r).toBeLessThanOrEqual(W);
          expect(y + r).toBeLessThanOrEqual(H);
        }
      }
    }
    // Tracks are drawn with round apertures of the track widths.
    const widths = new Set([...top.draws, ...bot.draws].map((d) => d.ap.params[0]));
    for (const t of design.layout.traces) expect(widths.has(t.width)).toBe(true);
  });

  it('board outline is a closed W x H rectangle; mask opens every pad', () => {
    const edge = parseGerber(files['blink-Edge_Cuts.gbr']);
    expect(edge.draws).toHaveLength(4);
    const xs = edge.draws.flatMap((d) => [d.x1, d.x2]);
    const ys = edge.draws.flatMap((d) => [d.y1, d.y2]);
    expect(Math.min(...xs)).toBeCloseTo(0);
    expect(Math.max(...xs)).toBeCloseTo(W);
    expect(Math.min(...ys)).toBeCloseTo(0);
    expect(Math.max(...ys)).toBeCloseTo(H);
    const mask = parseGerber(files['blink-F_Mask.gbr']);
    expect(mask.flashes).toHaveLength(design.pads.length);
    // Mask openings are a little bigger than the copper pads.
    const p = design.pads.find((q) => !q.npth)!;
    const f = mask.flashes.find((m) => Math.abs(m.x - p.x) < 1e-5 && Math.abs(m.y - (H - p.y)) < 1e-5)!;
    expect(f.ap.params[0]).toBeGreaterThan(p.w);
    const silk = parseGerber(files['blink-F_SilkS.gbr']);
    expect(silk.draws.length).toBeGreaterThan(20); // outlines + reference text strokes
  });

  it('drill file lists every plated hole with the right diameter; NPTH apart', () => {
    const pth = parseExcellon(files['blink.drl']);
    const npth = parseExcellon(files['blink-NPTH.drl']);
    expect(pth.metric).toBe(true);
    const want = drillHoles(design);
    expect(pth.holes).toHaveLength(want.filter((h) => h.plated).length);
    expect(npth.holes).toHaveLength(want.filter((h) => !h.plated).length);
    for (const h of want) {
      const list = h.plated ? pth.holes : npth.holes;
      expect(
        list.some((d) => Math.abs(d.x - h.x) < 1e-3 && Math.abs(d.y - (H - h.y)) < 1e-3 && Math.abs(d.d - h.d) < 1e-3),
        `hole ${h.x},${h.y} d${h.d}`,
      ).toBe(true);
    }
    // Every THT pad has its hole.
    for (const p of design.pads.filter((q) => q.drill > 0 && !q.npth)) {
      expect(pth.holes.some((d) => Math.abs(d.x - p.x) < 1e-3 && Math.abs(d.d - p.drill) < 1e-3)).toBe(true);
    }
  });
});

describe('print for home etching', () => {
  const design = routed('fade-led');
  const { w: W, h: H } = design.layout.board;

  it('draws copper at exact 1:1 scale with a 50 mm bar, drill and placement pages', () => {
    const html = buildPrintHtml(design, 'blink');
    const svgs = html.match(/<svg[^>]*>/g)!;
    // Bottom copper, top copper (it has tracks), drill guide, placement.
    expect(svgs.length).toBe(4);
    for (const s of svgs) {
      const w = Number(s.match(/width="([\d.]+)mm"/)![1]);
      const vb = s.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/)!;
      expect(w).toBeCloseTo(Number(vb[1]), 6); // 1 viewBox unit = 1 mm
    }
    expect(html).toContain('50 mm');
    expect(html).toMatch(/x1="6" y1="[\d.]+" x2="56"/); // the bar is 50 units long
    expect(html).toContain(`Board ${W} × ${H} mm`);
  });

  it('mirrors for toner transfer', () => {
    const plain = buildPrintHtml(design, 'blink', { layers: ['F'], drillGuide: false, placement: false });
    const toner = buildPrintHtml(design, 'blink', { layers: ['F'], tonerTransfer: true, drillGuide: false, placement: false });
    expect(plain).not.toContain('scale(-1 1)');
    expect(toner).toContain('scale(-1 1)');
    // Bottom copper is mirrored when seen from its own side, not for toner transfer.
    expect(buildPrintHtml(design, 'b', { layers: ['B'], drillGuide: false, placement: false })).toContain('scale(-1 1)');
    expect(buildPrintHtml(design, 'b', { layers: ['B'], tonerTransfer: true, drillGuide: false, placement: false })).not.toContain('scale(-1 1)');
  });
});

describe('every example', () => {
  it('lays out, checks and exports without errors', () => {
    let boards = 0;
    for (const ex of exampleProjects) {
      const { design } = exampleDesign(ex.id);
      if (!design.parts.length) continue;
      boards++;
      const drc = runDrc(design);
      // Fresh layout: nothing routed yet, so only unrouted (and no shorts).
      expect(drc.issues.filter((i) => i.kind === 'short'), ex.id).toEqual([]);
      const files = generateFabFiles(design, ex.id);
      for (const [name, text] of Object.entries(files)) {
        if (name.endsWith('.gbr')) expect(parseGerber(text).ended, `${ex.id} ${name}`).toBe(true);
        else expect(parseExcellon(text).holes.length, `${ex.id} ${name}`).toBeGreaterThan(0);
      }
      expect(() => parseSExpr(generateKicadPcb(design, ex.id))).not.toThrow();
    }
    expect(boards).toBeGreaterThan(200);
  }, 300_000);
});

// ── KiCad ──────────────────────────────────────────────────────────────────

describe('.kicad_pcb', () => {
  it('is a well-formed board with nets, footprints, tracks and the outline', () => {
    const design = routed('fade-led');
    const text = generateKicadPcb(design, 'blink');
    const root = parseSExpr(text) as unknown[];
    expect(root[0]).toBe('kicad_pcb');
    const fps = root.filter((e) => Array.isArray(e) && e[0] === 'footprint');
    expect(fps).toHaveLength(design.parts.length);
    expect(root.filter((e) => Array.isArray(e) && e[0] === 'segment').length).toBe(
      design.layout.traces.reduce((s, t) => s + t.pts.length - 1, 0),
    );
    expect(text).toContain('(layer "Edge.Cuts")');
    for (const n of design.nets) expect(text).toContain(`"${n.name}"`);
  });
});

const kicadCli = (() => {
  try {
    return execSync('command -v kicad-cli', { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
})();

describe.skipIf(!kicadCli)('kicad-cli accepts the board', () => {
  it.each(['fade-led', 'npn-led-switch', 'esp32-pwm-led-rgb'])(
    '%s: DRC finds no clearance errors or unconnected items; its Gerbers match ours',
    (id) => {
      const design = routed(id);
      const dir = mkdtempSync(join(tmpdir(), 'cm-pcb-'));
      const file = join(dir, `${id}.kicad_pcb`);
      writeFileSync(file, generateKicadPcb(design, id));
      const report = join(dir, 'drc.json');
      execFileSync(kicadCli, ['pcb', 'drc', '--format', 'json', '--severity-error', '-o', report, file], { stdio: 'pipe' });
      const drc = JSON.parse(readFileSync(report, 'utf8')) as {
        violations: Array<{ type: string; description: string }>;
        unconnected_items: Array<{ items: Array<{ description: string }> }>;
      };
      const serious = drc.violations.filter((v) =>
        ['clearance', 'shorting_items', 'tracks_crossing', 'hole_clearance', 'copper_edge_clearance', 'track_dangling', 'via_dangling'].includes(v.type),
      );
      expect(serious, JSON.stringify(serious.slice(0, 3))).toEqual([]);
      // Only pins of one plugged-in board (joined on the board itself) may
      // show as unconnected in KiCad.
      const joined = new Set<string>(); // "REF|net" with 2+ pads on one module
      for (const part of design.parts.filter((p) => p.module)) {
        const count = new Map<string, number>();
        for (const p of part.pads) if (p.net) count.set(p.net, (count.get(p.net) ?? 0) + 1);
        for (const [net, c] of count) if (c > 1) joined.add(`${part.ref}|${net}`);
      }
      const open = drc.unconnected_items.filter(
        (u) =>
          !u.items.some((it) => {
            const m = it.description.match(/\[(.+?)\] of (\S+)$/);
            return !!m && joined.has(`${m[2]}|${m[1]}`);
          }),
      );
      expect(open, JSON.stringify(open.slice(0, 2))).toHaveLength(0);

      // KiCad's own Gerber export of our board: same pads at the same places.
      const out = join(dir, 'g');
      execFileSync(kicadCli, ['pcb', 'export', 'gerbers', '--no-x2', '-l', 'F.Cu,B.Cu', '-o', out + '/', file], { stdio: 'pipe' });
      const fcu = readdirSync(out).find((f) => /F_Cu/.test(f))!;
      const theirs = parseGerberLoose(readFileSync(join(out, fcu), 'utf8'));
      const ours = parseGerber(generateFabFiles(design, id)[`${id}-F_Cu.gbr`]).flashes;
      expect(theirs.length).toBe(ours.length);
      // KiCad keeps the board's own coordinates (y down, negated in the file).
      const H = design.layout.board.h;
      for (const f of ours) {
        expect(
          theirs.some((t) => Math.abs(t.x - f.x) < 0.01 && Math.abs(-t.y - (H - f.y)) < 0.01),
          `pad at ${f.x},${f.y}`,
        ).toBe(true);
      }
    },
    60_000,
  );
});

/** Flash positions from a KiCad-written Gerber (macros, %FS 4.6). */
function parseGerberLoose(text: string): Array<{ x: number; y: number }> {
  const out: Array<{ x: number; y: number }> = [];
  let x = 0;
  let y = 0;
  for (const m of text.matchAll(/(?:X(-?\d+))?(?:Y(-?\d+))?D0([123])\*/g)) {
    if (m[1] !== undefined) x = Number(m[1]) / 1e6;
    if (m[2] !== undefined) y = Number(m[2]) / 1e6;
    if (m[3] === '3') out.push({ x, y });
  }
  return out;
}
