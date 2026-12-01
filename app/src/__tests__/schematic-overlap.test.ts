/**
 * In-app schematic wires must never look shorted: two different nets may
 * cross, but never run along the same line, never touch at a bend, and a
 * junction dot is only drawn where a net really branches, never on another
 * net's wire. Also: big circuits must lay out and route quickly.
 */
import { describe, expect, it } from 'vitest';
import { exampleProjects } from '../data/examples';
import { buildSchematicNetlist, type SchematicInput } from '../schematic/netlist';
import { junctionDots, layoutSchematic, netWires, type NetWire } from '../schematic/layout';
import { exampleToSchematicInput } from './schematic-helpers';

const EPS = 1e-6;

interface Seg {
  net: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

function segments(wires: NetWire[]): Seg[] {
  const out: Seg[] = [];
  for (const w of wires) {
    for (let i = 1; i < w.points.length; i++) {
      const [x1, y1] = w.points[i - 1];
      const [x2, y2] = w.points[i];
      if (Math.abs(x1 - x2) < EPS && Math.abs(y1 - y2) < EPS) continue;
      out.push({ net: w.net, x1: Math.min(x1, x2), y1: Math.min(y1, y2), x2: Math.max(x1, x2), y2: Math.max(y1, y2) });
    }
  }
  return out;
}

const vertical = (s: Seg) => Math.abs(s.x1 - s.x2) < EPS;

function onSeg(x: number, y: number, s: Seg): boolean {
  return x > s.x1 - EPS && x < s.x2 + EPS && y > s.y1 - EPS && y < s.y2 + EPS;
}

function collinearOverlap(a: Seg, b: Seg): boolean {
  if (vertical(a) && vertical(b) && Math.abs(a.x1 - b.x1) < EPS) return Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1) > EPS;
  if (!vertical(a) && !vertical(b) && Math.abs(a.y1 - b.y1) < EPS) return Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1) > EPS;
  return false;
}

describe('schematic wires never look shorted', () => {
  it('has no shared lines, touching bends or foreign junction dots, on any example', () => {
    const problems: string[] = [];
    for (const ex of exampleProjects) {
      const layout = layoutSchematic(buildSchematicNetlist(exampleToSchematicInput(ex as any)));
      const wires = netWires(layout);
      const segs = segments(wires);
      for (let i = 0; i < segs.length; i++) {
        for (let j = i + 1; j < segs.length; j++) {
          const a = segs[i];
          const b = segs[j];
          if (a.net === b.net) continue;
          if (collinearOverlap(a, b)) problems.push(`${ex.id}: ${a.net} overlaps ${b.net}`);
        }
      }
      // Bends and ends of one net must not sit on another net's wire.
      for (const w of wires) {
        for (const [x, y] of w.points) {
          const hit = segs.find((s) => s.net !== w.net && onSeg(x, y, s));
          if (hit) problems.push(`${ex.id}: ${w.net} touches ${hit.net} at ${x},${y}`);
        }
      }
      for (const d of junctionDots(wires)) {
        const hit = segs.find((s) => s.net !== d.net && onSeg(d.x, d.y, s));
        if (hit) problems.push(`${ex.id}: ${d.net} junction on ${hit.net}`);
        // A dot marks a real branch of its own net (three or more ends meet).
        const own = segs.filter((s) => s.net === d.net && onSeg(d.x, d.y, s)).length;
        if (own < 2) problems.push(`${ex.id}: ${d.net} dot without a branch`);
      }
    }
    expect(problems.slice(0, 20)).toEqual([]);
  }, 120_000);

  it('lays out and routes a ~300-part circuit in well under two seconds', () => {
    const boards: SchematicInput['boards'] = [
      { id: 'arduino-mega', boardKind: 'arduino-mega' },
      { id: 'arduino-uno', boardKind: 'arduino-uno' },
    ];
    const components: SchematicInput['components'] = [];
    const wires: SchematicInput['wires'] = [];
    for (let i = 0; i < 150; i++) {
      components.push({ id: `r${i}`, metadataId: 'resistor', properties: { value: '220' } });
      components.push({ id: `led${i}`, metadataId: 'led' });
      const board = i % 3 === 0 ? 'arduino-uno' : 'arduino-mega';
      wires.push({ start: { componentId: board, pinName: String(2 + (i % 12)) }, end: { componentId: `r${i}`, pinName: '1' } });
      wires.push({ start: { componentId: `r${i}`, pinName: '2' }, end: { componentId: `led${i}`, pinName: 'A' } });
      wires.push({ start: { componentId: `led${i}`, pinName: 'C' }, end: { componentId: board, pinName: 'GND' } });
    }
    const t0 = performance.now();
    const nl = buildSchematicNetlist({ boards, components, wires });
    const layout = layoutSchematic(nl);
    const routed = netWires(layout);
    const ms = performance.now() - t0;
    expect(nl.parts.length).toBeGreaterThanOrEqual(300);
    expect(routed.length).toBeGreaterThan(300);
    expect(ms).toBeLessThan(1500);
    // Nothing falls off the sheet.
    expect(layout.bounds.x2).toBeLessThanOrEqual(layout.sheet.width);
    expect(layout.bounds.y2).toBeLessThanOrEqual(layout.sheet.height);
  }, 30_000);
});
