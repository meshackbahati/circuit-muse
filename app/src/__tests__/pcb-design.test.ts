/**
 * PCB designer core: auto-placement, ratsnest, autorouter (2 layers and
 * single sided), DRC, and forward annotation when the circuit changes.
 */
import { describe, it, expect } from 'vitest';
import { autoPlace, buildDesign, partSources, placedBox, syncLayout } from '../pcb/design';
import { connectivity } from '../pcb/connectivity';
import { autoroute } from '../pcb/router';
import { runDrc } from '../pcb/drc';
import { buildSchematicNetlist } from '../schematic/netlist';
import { getExampleById } from '../data/examples';
import { exampleToSchematicInput } from './schematic-helpers';
import { exampleDesign, exampleNetlist } from './pcb-helpers';
import type { PcbDesign } from '../pcb/types';

const EXAMPLES = ['fade-led', 'button-led', 'npn-led-switch', 'nano-fade', 'esp32-pwm-led-rgb', 'digital-mux-2to1', 'attiny85-blink'];

function overlap(a: { x1: number; y1: number; x2: number; y2: number }, b: typeof a): boolean {
  return a.x1 < b.x2 - 1e-6 && b.x1 < a.x2 - 1e-6 && a.y1 < b.y2 - 1e-6 && b.y1 < a.y2 - 1e-6;
}

function padBoxes(design: PcbDesign, part: number) {
  return design.pads
    .filter((p) => p.part === part)
    .map((p) => ({ x1: p.x - p.w / 2, y1: p.y - p.h / 2, x2: p.x + p.w / 2, y2: p.y + p.h / 2 }));
}

describe('auto-placement', () => {
  it.each(EXAMPLES)('%s: every part on the board, no overlaps', (id) => {
    const { design } = exampleDesign(id);
    const { w: W, h: H } = design.layout.board;
    expect(design.parts.length).toBeGreaterThan(0);
    for (const part of design.parts) {
      const b = part.box;
      expect(b.x1, `${part.ref} left`).toBeGreaterThanOrEqual(0);
      expect(b.y1, `${part.ref} top`).toBeGreaterThanOrEqual(0);
      expect(b.x2, `${part.ref} right`).toBeLessThanOrEqual(W);
      expect(b.y2, `${part.ref} bottom`).toBeLessThanOrEqual(H);
    }
    for (let i = 0; i < design.parts.length; i++) {
      for (let j = i + 1; j < design.parts.length; j++) {
        const a = design.parts[i];
        const b = design.parts[j];
        // A shield module (Uno) may hold parts inside its outline, never on its pads.
        const ka = a.footprint.shield ? padBoxes(design, i) : [a.box];
        const kb = b.footprint.shield ? padBoxes(design, j) : [b.box];
        for (const x of ka) for (const y of kb) expect(overlap(x, y), `${a.ref} overlaps ${b.ref}`).toBe(false);
      }
    }
    // Pads are never off the board.
    for (const p of design.pads) {
      expect(p.x).toBeGreaterThan(0);
      expect(p.y).toBeGreaterThan(0);
      expect(p.x).toBeLessThan(W);
      expect(p.y).toBeLessThan(H);
    }
  });
});

describe('ratsnest', () => {
  it.each(EXAMPLES)('%s: connects every pad of every multi-pad net', (id) => {
    const { design } = exampleDesign(id);
    const conn = connectivity(design);
    const byNet = new Map<string, number[]>();
    design.pads.forEach((p, i) => {
      if (!p.net) return;
      byNet.set(p.net, [...(byNet.get(p.net) ?? []), i]);
    });
    for (const [net, pads] of byNet) {
      // Pads joined inside a part (same number) count once.
      const parent = pads.map((_, i) => i);
      const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
      const key = (x: number, y: number) => pads.findIndex((p) => Math.abs(design.pads[p].x - x) < 1e-6 && Math.abs(design.pads[p].y - y) < 1e-6);
      pads.forEach((a, i) =>
        pads.forEach((b, j) => {
          if (design.pads[a].part === design.pads[b].part && (design.pads[a].number === design.pads[b].number || design.parts[design.pads[a].part].module)) parent[find(i)] = find(j);
        }),
      );
      for (const r of conn.ratsnest.filter((l) => l.net === net)) {
        const i = key(r.a[0], r.a[1]);
        const j = key(r.b[0], r.b[1]);
        expect(i, `${net} line starts on a pad`).toBeGreaterThanOrEqual(0);
        expect(j, `${net} line ends on a pad`).toBeGreaterThanOrEqual(0);
        parent[find(i)] = find(j);
      }
      const roots = new Set(pads.map((_, i) => find(i)));
      expect(roots.size, `${net} fully connected by the ratsnest`).toBe(1);
    }
    expect(conn.unrouted).toBe(conn.ratsnest.length);
  });
});

describe('autorouter', () => {
  it('routes LED + resistor + Arduino Uno completely on two layers, DRC clean', () => {
    const { nl, design } = exampleDesign('fade-led');
    expect(connectivity(design).unrouted).toBeGreaterThan(0);
    const r = autoroute(design, { layers: 'two' });
    expect(r.failed).toBe(0);
    const routed = buildDesign(nl, r.layout);
    expect(connectivity(routed).unrouted).toBe(0);
    const drc = runDrc(routed);
    expect(drc.issues).toEqual([]);
  });

  it('routes the same board single sided (bottom only, no vias) for home etching', () => {
    const { nl, design } = exampleDesign('fade-led');
    const r = autoroute(design, { layers: 'bottom' });
    expect(r.failed).toBe(0);
    expect(r.jumpers).toBe(0);
    expect(r.layout.traces.every((t) => t.layer === 'B')).toBe(true);
    expect(r.layout.vias).toHaveLength(0);
    const routed = buildDesign(nl, r.layout);
    expect(connectivity(routed).unrouted).toBe(0);
    expect(runDrc(routed).errors).toBe(0);
  });

  it.each(['button-led', 'npn-led-switch', 'nano-fade', 'esp32-pwm-led-rgb'])('%s: fully routed, DRC clean', (id) => {
    const { nl, design } = exampleDesign(id);
    const r = autoroute(design, { layers: 'two' });
    expect(r.failed).toBe(0);
    const drc = runDrc(buildDesign(nl, r.layout));
    expect(drc.errors).toBe(0);
    expect(drc.unrouted).toBe(0);
  });

  it('keeps existing traces and power nets get the wider track', () => {
    const { nl, design } = exampleDesign('fade-led');
    const first = autoroute(design, { layers: 'two' });
    const gnd = first.layout.traces.filter((t) => t.net === 'GND');
    expect(gnd.length).toBeGreaterThan(0);
    expect(gnd.some((t) => t.width === design.layout.settings.powerWidth)).toBe(true);
    // Routing again changes nothing: everything is connected already.
    const again = autoroute(buildDesign(nl, first.layout));
    expect(again.routed).toBe(0);
    expect(again.layout.traces).toHaveLength(first.layout.traces.length);
  });

  it('reports what it cannot route instead of failing (single sided with an SMD part)', () => {
    const { nl, design } = exampleDesign('digital-mux-2to1');
    expect(design.pads.some((p) => p.drill === 0)).toBe(true);
    const r = autoroute(design, { layers: 'bottom' });
    // SMD pads are on the top copper only: those connections need jumpers.
    expect(r.failed).toBeGreaterThan(0);
    expect(r.jumpers).toBe(r.failed);
    const d = buildDesign(nl, r.layout);
    expect(runDrc(d).errors).toBe(0);
    expect(connectivity(d).unrouted).toBe(r.failed);
  });
});

describe('DRC', () => {
  it('catches a clearance violation and a short between nets', () => {
    const { nl, design } = exampleDesign('fade-led');
    const led = design.parts.find((p) => p.ref === 'LED1')!;
    const [k, a] = [led.pads.find((p) => p.number === '1')!, led.pads.find((p) => p.number === '2')!];
    expect(k.net).not.toBe(a.net);
    const near = k.x - k.w / 2 - 0.1 - 0.25; // track edge 0.1 mm from the pad
    const bad = {
      ...design.layout,
      traces: [
        { id: 'near', net: a.net, layer: 'B' as const, width: 0.5, pts: [[near, k.y - 4], [near, k.y + 4]] as [number, number][] },
        { id: 'short', net: a.net, layer: 'F' as const, width: 0.5, pts: [[k.x, k.y - 4], [k.x, k.y + 4]] as [number, number][] },
      ],
    };
    const drc = runDrc(buildDesign(nl, bad));
    const clearance = drc.issues.filter((i) => i.kind === 'clearance');
    const shorts = drc.issues.filter((i) => i.kind === 'short');
    expect(clearance.length).toBeGreaterThan(0);
    expect(clearance[0].message).toMatch(/0\.10 mm/);
    expect(shorts.length).toBeGreaterThan(0);
    expect(shorts.some((s) => s.nets.includes(k.net) && s.nets.includes(a.net))).toBe(true);
    // Issues carry a position to highlight.
    expect(Number.isFinite(shorts[0].x) && Number.isFinite(shorts[0].y)).toBe(true);
  });

  it('flags tracks outside the board and counts unrouted nets', () => {
    const { nl, design } = exampleDesign('fade-led');
    const out = {
      ...design.layout,
      traces: [{ id: 'o', net: 'GND', layer: 'B' as const, width: 0.5, pts: [[-5, 5], [10, 5]] as [number, number][] }],
    };
    const drc = runDrc(buildDesign(nl, out));
    expect(drc.issues.some((i) => i.kind === 'outside')).toBe(true);
    expect(drc.unrouted).toBe(connectivity(design).unrouted);
    expect(drc.issues.filter((i) => i.kind === 'unrouted')).toHaveLength(drc.unrouted);
  });
});

describe('forward annotation', () => {
  it('keeps placement and traces when a part is added, drops removed parts', () => {
    const ex = getExampleById('fade-led')!;
    const input = exampleToSchematicInput(ex);
    const nl = buildSchematicNetlist(input);
    const routed = autoroute(buildDesign(nl, autoPlace(nl))).layout;
    const before = { ...routed, board: { ...routed.board, auto: false } };

    // Add a second LED + resistor on D10.
    const grown = {
      ...input,
      components: [
        ...input.components,
        { id: 'led-new', metadataId: 'led', x: 0, y: 0, properties: {} },
        { id: 'r-new', metadataId: 'resistor', x: 0, y: 0, properties: { value: '220' } },
      ],
      wires: [
        ...input.wires,
        { id: 'n1', start: { componentId: 'r-new', pinName: '1' }, end: { componentId: input.boards[0].id, pinName: '10' } },
        { id: 'n2', start: { componentId: 'r-new', pinName: '2' }, end: { componentId: 'led-new', pinName: 'A' } },
        { id: 'n3', start: { componentId: 'led-new', pinName: 'C' }, end: { componentId: input.boards[0].id, pinName: 'GND.1' } },
      ],
    };
    const nl2 = buildSchematicNetlist(grown);
    const after = syncLayout(nl2, before);
    for (const [id, pl] of Object.entries(before.parts)) expect(after.parts[id]).toEqual(pl);
    expect(after.parts['led-new']).toBeDefined();
    expect(after.parts['r-new']).toBeDefined();
    expect(after.traces).toHaveLength(before.traces.length);
    const d2 = buildDesign(nl2, after);
    const newPart = d2.parts.find((p) => p.sourceId === 'led-new')!;
    for (const p of d2.parts) {
      if (p === newPart || p.footprint.shield) continue;
      expect(overlap(newPart.box, p.box), `new LED overlaps ${p.ref}`).toBe(false);
    }
    expect(newPart.box.x2).toBeLessThanOrEqual(before.board.w);
    expect(connectivity(d2).unrouted).toBe(3); // D10, R-LED, LED-GND

    // Remove the original LED: its placement goes, other parts stay.
    const ledId = input.components.find((c) => c.metadataId === 'led')!.id;
    const shrunk = { ...grown, components: grown.components.filter((c) => c.id !== ledId), wires: grown.wires.filter((w) => w.start.componentId !== ledId && w.end.componentId !== ledId) };
    const after2 = syncLayout(buildSchematicNetlist(shrunk), after);
    expect(after2.parts[ledId]).toBeUndefined();
    expect(after2.parts['led-new']).toEqual(after.parts['led-new']);
  });

  it('a fresh layout of every example places all parts', () => {
    for (const id of EXAMPLES) {
      const nl = exampleNetlist(id);
      const layout = syncLayout(nl, null);
      const { parts } = partSources(nl);
      for (const s of parts) {
        expect(layout.parts[s.sourceId], `${id} ${s.ref}`).toBeDefined();
        const b = placedBox(s.footprint, layout.parts[s.sourceId]);
        expect(b.x2).toBeLessThanOrEqual(layout.board.w);
      }
    }
  });
});
