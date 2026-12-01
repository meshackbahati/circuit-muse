/**
 * The KiCad export must be usable for PCB layout as is: every part has a
 * real footprint (in the .net and in the .kicad_sch), box parts with a known
 * package are numbered like the footprint pads, and supply rails from
 * batteries / supplies get named power nets.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync, execSync } from 'child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { exampleProjects, getExampleById } from '../data/examples';
import { exportKicad } from '../schematic/kicad';
import { buildSchematicNetlist, railName, type SchematicInput } from '../schematic/netlist';
import { BOARD_PINOUTS, headerFootprint, matchPads, partPinout } from '../schematic/footprints';
import { exampleToSchematicInput, parseSExpr, children, child, type SExpr } from './schematic-helpers';

const str = (e: SExpr | undefined, i: number): string => (Array.isArray(e) ? String(e[i]) : '');

function schematicFootprints(text: string): Map<string, string> {
  const root = parseSExpr(text);
  const out = new Map<string, string>();
  for (const sym of children(root, 'symbol')) {
    const props = children(sym, 'property');
    const ref = str(props.find((p) => p[1] === 'Reference'), 2);
    if (ref.startsWith('#')) continue;
    out.set(ref, str(props.find((p) => p[1] === 'Footprint'), 2));
  }
  return out;
}

function netlistFootprints(text: string): Map<string, string> {
  const root = parseSExpr(text);
  const out = new Map<string, string>();
  for (const comp of children(child(root, 'components')!, 'comp')) {
    out.set(str(child(comp, 'ref'), 1), str(child(comp, 'footprint'), 1));
  }
  return out;
}

describe('KiCad export is PCB ready — every example', () => {
  it('every part has a footprint in both the .net and the .kicad_sch', () => {
    let n = 0;
    for (const ex of exampleProjects) {
      const b = exportKicad(exampleToSchematicInput(ex), { projectName: ex.id, date: 'd' });
      const sch = schematicFootprints(b.schematic);
      const net = netlistFootprints(b.netlist);
      for (const part of b.data.parts) {
        expect(part.footprint, `${ex.id} ${part.ref} (${part.type})`).toMatch(/^[A-Za-z0-9_.-]+:\S+$/);
        expect(sch.get(part.ref), `${ex.id} ${part.ref} in .kicad_sch`).toBe(part.footprint);
        expect(net.get(part.ref), `${ex.id} ${part.ref} in .net`).toBe(part.footprint);
      }
      n++;
    }
    expect(n).toBeGreaterThan(200);
  }, 180_000);

  it('box parts with a known package use its full pin order; others a stable header', () => {
    for (const ex of exampleProjects) {
      const input = exampleToSchematicInput(ex);
      const nl = buildSchematicNetlist(input);
      for (const part of nl.parts) {
        if (!part.libId.startsWith('CircuitMuse:')) continue;
        const pinout = part.kind === 'board' ? BOARD_PINOUTS[part.type] : partPinout(part.type);
        const wired = part.pins.flatMap((p) => p.circuitPins);
        const byNumber = [...part.pins].sort((a, b) => Number(a.number) - Number(b.number));
        if (pinout && part.symbol && !part.libId.startsWith(`CircuitMuse:${part.type}`) && part.kind !== 'board') {
          // A drawn symbol (gate, op-amp…) numbered like the package pads.
          expect(part.footprint, `${ex.id} ${part.ref}`).toBe(pinout.footprint);
          for (const p of part.pins) {
            const pad = pinout.pads.find((x) => x.number === p.number);
            expect(pad, `${ex.id} ${part.ref} pin ${p.number}`).toBeTruthy();
          }
        } else if (pinout && matchPads(pinout, wired)) {
          expect(part.footprint, `${ex.id} ${part.ref}`).toBe(pinout.footprint);
          expect(byNumber.map((p) => `${p.number}:${p.name}`), `${ex.id} ${part.ref}`).toEqual(
            pinout.pads.map((pad) => `${pad.number}:${pad.name}`),
          );
        } else {
          expect(part.footprint, `${ex.id} ${part.ref}`).toBe(headerFootprint(part.pins.length));
          if (part.symbol && !part.libId.startsWith(`CircuitMuse:${part.type}`)) {
            // A drawn symbol with its own fixed numbering (e.g. a 7-segment's
            // real pinout) on a header: numbers 1..n, each used once.
            const nums = part.pins.map((p) => Number(p.number)).sort((a, b) => a - b);
            expect(nums, `${ex.id} ${part.ref}`).toEqual(part.pins.map((_, i) => i + 1));
            continue;
          }
          expect(part.pins.map((p) => p.number), `${ex.id} ${part.ref} ${part.type} ${part.libId}`).toEqual(part.pins.map((_, i) => String(i + 1)));
        }
      }
    }
  });

  it('every component type used by the examples has a real package pinout', () => {
    const missing = new Set<string>();
    for (const ex of exampleProjects) {
      for (const part of buildSchematicNetlist(exampleToSchematicInput(ex)).parts) {
        if (!part.libId.startsWith('CircuitMuse:') || part.kind !== 'component') continue;
        if (!partPinout(part.type)) missing.add(part.type);
      }
    }
    // Free-form parts with no fixed package.
    for (const t of ['custom-chip', '7segment', 'logic-gate-xnor']) missing.delete(t);
    expect([...missing].sort()).toEqual([]);
  });
});

describe('KiCad export is PCB ready — pin numbering', () => {
  const ic: SchematicInput = {
    boards: [],
    components: [
      { id: 'u1', metadataId: 'ic-74hc00' },
      { id: 'r1', metadataId: 'resistor' },
    ],
    wires: [
      // Wired out of pin order on purpose.
      { start: { componentId: 'u1', pinName: '3Y' }, end: { componentId: 'r1', pinName: '1' } },
      { start: { componentId: 'u1', pinName: '1A' }, end: { componentId: 'u1', pinName: '1B' } },
    ],
  };

  it('numbers a 74HC00 like the DIP-14 datasheet, wired or not', () => {
    const nl = buildSchematicNetlist(ic);
    const u = nl.parts.find((p) => p.sourceId === 'u1')!;
    expect(u.footprint).toBe('Package_DIP:DIP-14_W7.62mm');
    expect([...u.pins].sort((a, b) => Number(a.number) - Number(b.number)).map((p) => p.name)).toEqual([
      '1A', '1B', '1Y', '2A', '2B', '2Y', 'GND', '3Y', '3A', '3B', '4Y', '4A', '4B', 'VCC',
    ]);
    expect(u.pins.find((p) => p.name === '3Y')!.net).toBe(nl.parts.find((p) => p.sourceId === 'r1')!.pins[0].net);
    // Unwired supply pins are tied to the rails; unused gates stay open.
    expect(u.pins.find((p) => p.number === '7')!.net).toBe('GND');
    expect(u.pins.find((p) => p.number === '14')!.net).toBe('+5V');
    expect(u.pins.find((p) => p.number === '11')!.net).toBeNull();
  });

  it('numbering does not depend on wire order', () => {
    const a = buildSchematicNetlist(ic);
    const b = buildSchematicNetlist({ ...ic, wires: [...ic.wires].reverse() });
    const pins = (nl: typeof a) => nl.parts.map((p) => p.pins.map((x) => `${x.number}:${x.name}:${x.net}`));
    expect(pins(b)).toEqual(pins(a));
  });

  it('numbers an Arduino Uno like Module:Arduino_UNO_R3', () => {
    const ex = getExampleById('traffic-light')!;
    const nl = buildSchematicNetlist(exampleToSchematicInput(ex));
    const uno = nl.parts.find((p) => p.kind === 'board')!;
    expect(uno.footprint).toBe('Module:Arduino_UNO_R3');
    expect(uno.pins).toHaveLength(32);
    expect(uno.pins.find((p) => p.number === '28')!.name).toBe('D13');
    expect(uno.pins.find((p) => p.number === '6')!.name).toBe('GND');
  });

  it('a generic part without a known package gets a header in natural pin order', () => {
    const nl = buildSchematicNetlist({
      boards: [],
      components: [{ id: 'x', metadataId: 'custom-chip' }, { id: 'r', metadataId: 'resistor' }],
      wires: [
        { start: { componentId: 'x', pinName: 'P10' }, end: { componentId: 'r', pinName: '1' } },
        { start: { componentId: 'x', pinName: 'P2' }, end: { componentId: 'r', pinName: '2' } },
      ],
    });
    const x = nl.parts.find((p) => p.sourceId === 'x')!;
    expect(x.pins.map((p) => `${p.number}:${p.name}`)).toEqual(['1:P2', '2:P10']);
    expect(x.footprint).toBe('Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical');
  });
});

describe('KiCad export is PCB ready — supply rails', () => {
  it('formats rail names like the KiCad power library', () => {
    expect(railName(9)).toBe('+9V');
    expect(railName(12)).toBe('+12V');
    expect(railName(3.3)).toBe('+3V3');
    expect(railName(1.5)).toBe('+1V5');
    expect(railName(-5)).toBe('-5V');
  });

  it('names a battery rail +9V and gives it a power symbol and PWR_FLAG', () => {
    const input: SchematicInput = {
      boards: [],
      components: [
        { id: 'bt', metadataId: 'battery-9v' },
        { id: 'r', metadataId: 'resistor' },
        { id: 'd', metadataId: 'led' },
      ],
      wires: [
        { start: { componentId: 'bt', pinName: '+' }, end: { componentId: 'r', pinName: '1' } },
        { start: { componentId: 'r', pinName: '2' }, end: { componentId: 'd', pinName: 'A' } },
        { start: { componentId: 'd', pinName: 'C' }, end: { componentId: 'bt', pinName: '−' } },
      ],
    };
    const b = exportKicad(input, { projectName: 'bat' });
    const rail = b.data.nets.find((n) => n.nodes.some((x) => x.ref === 'BT1' && x.pin === '1'))!;
    expect(rail.name).toBe('+9V');
    expect(rail.power).toBe('+9V');
    expect(b.schematic).toContain('(symbol "power:+9V" (power)');
    expect(b.schematic).toMatch(/\(property "Value" "PWR_FLAG"[^\n]*\n/);
    expect(b.data.parts.find((p) => p.ref === 'BT1')!.footprint).toBe('Battery:BatteryHolder_MPD_BA9VPC_1xPP3');
  });

  it('two separate batteries do not share one global rail name', () => {
    const nl = buildSchematicNetlist({
      boards: [],
      components: [
        { id: 'b1', metadataId: 'battery-9v' },
        { id: 'b2', metadataId: 'battery-9v' },
        { id: 'r1', metadataId: 'resistor' },
        { id: 'r2', metadataId: 'resistor' },
      ],
      wires: [
        { start: { componentId: 'b1', pinName: '+' }, end: { componentId: 'r1', pinName: '1' } },
        { start: { componentId: 'b2', pinName: '+' }, end: { componentId: 'r2', pinName: '1' } },
      ],
    });
    const names = nl.nets.map((n) => n.name);
    expect(names.filter((n) => n === '+9V')).toHaveLength(1);
    expect(new Set(names).size).toBe(names.length);
  });
});

// ERC with KiCad itself when kicad-cli is installed: 0 errors for every example.
const kicadCli = (() => {
  try {
    return execSync('command -v kicad-cli', { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
})();

describe.skipIf(!kicadCli)('kicad-cli ERC', () => {
  // All ~230 examples take ~11 min; by default every 10th one runs
  // (CM_KICAD_ERC_ALL=1 runs them all).
  const all = process.env.CM_KICAD_ERC_ALL === '1';
  it(`reports no ERC errors for ${all ? 'every' : 'a sample of'} example(s)`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-erc-'));
    const failures: string[] = [];
    for (const ex of exampleProjects.filter((_, i) => all || i % 10 === 0)) {
      const b = exportKicad(exampleToSchematicInput(ex), { projectName: 'p', date: 'd' });
      const sch = join(dir, 'p.kicad_sch');
      const rpt = join(dir, 'erc.json');
      writeFileSync(sch, b.schematic);
      writeFileSync(join(dir, 'p.kicad_pro'), b.project);
      try {
        execFileSync(kicadCli, ['sch', 'erc', '--format', 'json', '--severity-error', '-o', rpt, sch], { stdio: 'pipe' });
      } catch {
        // Non-zero exit only with --exit-code-violations; read the report either way.
      }
      const report = JSON.parse(readFileSync(rpt, 'utf8')) as {
        sheets: Array<{ violations: Array<{ type: string; description: string; severity: string }> }>;
      };
      const errors = report.sheets.flatMap((s) => s.violations).filter((v) => v.severity === 'error');
      if (errors.length) failures.push(`${ex.id}: ${errors.map((e) => `${e.type} ${e.description}`).join('; ')}`);
    }
    expect(failures).toEqual([]);
  }, 900_000);
});
