/**
 * In-app schematic wires. Pins on the same signal net must be visibly joined,
 * and no route may pass through a part (a straight line across two parts made
 * TRIG look connected to 3V3).
 */
import { describe, expect, it } from 'vitest';
import { exampleProjects, getExampleById } from '../data/examples';
import { buildSchematicNetlist } from '../schematic/netlist';
import { layoutSchematic, netWires, type NetWire } from '../schematic/layout';
import { exampleToSchematicInput } from './schematic-helpers';

function inside(x: number, y: number, b: { x1: number; y1: number; x2: number; y2: number }) {
  return x > b.x1 + 1e-6 && x < b.x2 - 1e-6 && y > b.y1 + 1e-6 && y < b.y2 - 1e-6;
}

function onSegment(x: number, y: number, [x1, y1]: [number, number], [x2, y2]: [number, number]) {
  const e = 1e-6;
  return x > Math.min(x1, x2) - e && x < Math.max(x1, x2) + e && y > Math.min(y1, y2) - e && y < Math.max(y1, y2) + e;
}

/** Number of separate pieces the net's wires form (1 = all joined). */
function pieces(wires: NetWire[]): number {
  const parent = wires.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const touches = (a: NetWire, b: NetWire) =>
    a.points.some(([x, y]) => b.points.some((p, i) => i > 0 && onSegment(x, y, b.points[i - 1], p)));
  for (let i = 0; i < wires.length; i++) {
    for (let j = i + 1; j < wires.length; j++) {
      if (touches(wires[i], wires[j]) || touches(wires[j], wires[i])) parent[find(i)] = find(j);
    }
  }
  return new Set(wires.map((_, i) => find(i))).size;
}

describe('schematic wires', () => {
  it('joins every pin of a multi-pin signal net into one connected wire, on any example', () => {
    for (const id of exampleProjects.map((e) => e.id)) {
      const layout = layoutSchematic(buildSchematicNetlist(exampleToSchematicInput(getExampleById(id)! as any)));
      const wires = netWires(layout);
      const labelsByNet = new Map<string, typeof layout.labels>();
      for (const l of layout.labels) labelsByNet.set(l.net, [...(labelsByNet.get(l.net) ?? []), l]);
      for (const [net, labels] of labelsByNet) {
        const mine = wires.filter((w) => w.net === net);
        if (labels.length < 2) {
          expect(mine, `${id} ${net}`).toHaveLength(0);
          continue;
        }
        // Every pin of the net starts a wire, and the net's wires form one piece.
        for (const l of labels) {
          expect(
            mine.some((w) => w.points[0][0] === l.x && w.points[0][1] === l.y),
            `${id} ${net} pin at ${l.x},${l.y}`,
          ).toBe(true);
        }
        expect(pieces(mine), `${id} ${net}`).toBe(1);
      }
    }
    // TRIG and ECHO are each joined to the board.
    const hc = netWires(layoutSchematic(buildSchematicNetlist(exampleToSchematicInput(getExampleById('esp32-hcsr04')! as any))));
    expect(hc.some((w) => w.trunk && /18/.test(w.net))).toBe(true);
    expect(hc.some((w) => w.trunk && /19/.test(w.net))).toBe(true);
  });

  it('never routes a wire segment through a part, on any example', () => {
    const problems: string[] = [];
    for (const ex of exampleProjects) {
      const layout = layoutSchematic(buildSchematicNetlist(exampleToSchematicInput(ex as any)));
      for (const w of netWires(layout)) {
        // A part's bounds include its own stubs and label area (labels are
        // hidden when wires show); a pin's wire may leave through its own part.
        const own = w.trunk || w.bus ? null : layout.parts.find((pp) => inside(w.points[0][0], w.points[0][1], pp.bounds));
        for (let i = 1; i < w.points.length; i++) {
          const [x1, y1] = w.points[i - 1];
          const [x2, y2] = w.points[i];
          // Sample the segment; endpoints sit on pins/tracks, so skip them.
          for (const t of [0.25, 0.5, 0.75]) {
            const x = x1 + (x2 - x1) * t;
            const y = y1 + (y2 - y1) * t;
            for (const pp of layout.parts) {
              if (pp !== own && inside(x, y, pp.bounds)) problems.push(`${ex.id} ${w.net} crosses ${pp.part.ref}`);
            }
          }
        }
      }
    }
    expect(problems.slice(0, 20)).toEqual([]);
  }, 120_000);
});
