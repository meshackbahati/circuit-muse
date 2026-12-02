// @vitest-environment jsdom
/**
 * The PCB layout is saved inside the project (.vlx `pcb` section) and comes
 * back on load; files without it still load (and clear the old layout).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { loadExample } from '../utils/loadExample';
import { exampleProjects } from '../data/examples';
import { buildVlxPayload, parseVlxText, applyProjectPayload } from '../utils/vlxFile';
import { usePcbStore, normalizePcbLayout } from '../pcb/store';
import { schematicInputFromStore } from '../schematic/fromStore';
import { buildSchematicNetlist } from '../schematic/netlist';
import { buildDesign, syncLayout } from '../pcb/design';
import { autoroute } from '../pcb/router';

function resetWorkspace() {
  const sim = useSimulatorStore.getState();
  for (const id of sim.boards.map((b) => b.id)) sim.removeBoard(id);
  sim.setComponents([]);
  sim.setWires([]);
  usePcbStore.getState().setLayout(null);
}

describe('PCB layout in the project file', () => {
  beforeEach(resetWorkspace);

  it('round-trips placement, traces and vias through .vlx', async () => {
    await loadExample(exampleProjects.find((e) => e.id === 'fade-led')!);
    expect(usePcbStore.getState().layout).toBeNull();
    const nl = buildSchematicNetlist(schematicInputFromStore());
    const placed = syncLayout(nl, null);
    // Move a part by hand, rotate another, then route.
    const ids = Object.keys(placed.parts);
    placed.parts[ids[1]] = { ...placed.parts[ids[1]], rot: 90 };
    const layout = autoroute(buildDesign(nl, syncLayout(nl, placed))).layout;
    usePcbStore.getState().setLayout(layout);

    const text = JSON.stringify(buildVlxPayload({ name: 'pcb test' }));
    expect(JSON.parse(text).pcb).toBeDefined();

    resetWorkspace();
    const payload = parseVlxText(text);
    applyProjectPayload(payload);
    expect(usePcbStore.getState().layout).toEqual(layout);
    // Reopening keeps the layout as is (nothing to forward-annotate).
    const nl2 = buildSchematicNetlist(schematicInputFromStore());
    expect(syncLayout(nl2, usePcbStore.getState().layout)).toEqual(layout);
  });

  it('older files without a pcb section load and clear the previous layout', async () => {
    await loadExample(exampleProjects.find((e) => e.id === 'fade-led')!);
    const text = JSON.stringify(buildVlxPayload({ name: 'no pcb' }));
    expect(JSON.parse(text).pcb).toBeUndefined();
    usePcbStore.getState().setLayout(syncLayout(buildSchematicNetlist(schematicInputFromStore()), null));
    applyProjectPayload(parseVlxText(text));
    expect(usePcbStore.getState().layout).toBeNull();
  });

  it('drops malformed entries instead of failing the load', () => {
    expect(normalizePcbLayout(null)).toBeNull();
    expect(normalizePcbLayout({ board: { w: -1, h: 2 }, parts: {} })).toBeNull();
    const l = normalizePcbLayout({
      board: { w: 50, h: 40 },
      parts: { a: { x: 1, y: 2, rot: 90 }, b: { x: 'no' } },
      traces: [{ id: 't', net: 'GND', layer: 'B', width: 0.5, pts: [[0, 0], [1, 1]] }, { net: 'X', layer: 'Q', pts: [] }],
      vias: [{ net: 'GND', x: 1, y: 1, size: 1.2, drill: 0.6 }],
      settings: { clearance: 0.4, grid: 'x' },
    })!;
    expect(Object.keys(l.parts)).toEqual(['a']);
    expect(l.traces).toHaveLength(1);
    expect(l.vias).toHaveLength(1);
    expect(l.settings.clearance).toBe(0.4);
    expect(l.settings.grid).toBe(0.635);
    expect(l.board.auto).toBe(true);
  });
});
