import { describe, it, expect } from 'vitest';
import { execFile, execSync } from 'child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { cpus, tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import { basicExamples } from '../data/examples-basic';
import { exportKicad, libSymbolSexpr } from '../schematic/kicad';
import { buildSchematicNetlist, type SchematicInput } from '../schematic/netlist';
import { GRID } from '../schematic/symbols';
import { exampleToSchematicInput, parseSExpr } from './schematic-helpers';

/**
 * Basic circuits kit (BasicCircuitElements.ts): every part draws with its
 * KiCad library symbol, one symbol pin per element pin, + on pin 1 of
 * cells/batteries, a real footprint, and the examples pass KiCad ERC.
 */
const NEG = '−';
interface KitSpec {
  pins: string[];
  libId: string;
  /** Element pin name → KiCad symbol pin number (polarity / common). */
  numbers: Record<string, string>;
  value: string;
  /** Supply rail on the + pin with default properties. */
  rail?: string;
}
const KIT: Record<string, KitSpec> = {
  'cell-aa': { pins: [NEG, '+'], libId: 'Device:Battery_Cell', numbers: { '+': '1', [NEG]: '2' }, value: '1.5V AA', rail: '+1V5' },
  'cell-aaa': { pins: [NEG, '+'], libId: 'Device:Battery_Cell', numbers: { '+': '1', [NEG]: '2' }, value: '1.5V AAA', rail: '+1V5' },
  'cell-c': { pins: [NEG, '+'], libId: 'Device:Battery_Cell', numbers: { '+': '1', [NEG]: '2' }, value: '1.5V C', rail: '+1V5' },
  'cell-d': { pins: [NEG, '+'], libId: 'Device:Battery_Cell', numbers: { '+': '1', [NEG]: '2' }, value: '1.5V D', rail: '+1V5' },
  'cell-nimh': { pins: [NEG, '+'], libId: 'Device:Battery_Cell', numbers: { '+': '1', [NEG]: '2' }, value: '1.2V NiMH', rail: '+1V2' },
  'cell-cr2032': { pins: [NEG, '+'], libId: 'Device:Battery_Cell', numbers: { '+': '1', [NEG]: '2' }, value: '3V CR2032', rail: '+3V' },
  'cell-18650': { pins: [NEG, '+'], libId: 'Device:Battery_Cell', numbers: { '+': '1', [NEG]: '2' }, value: '3.7V 18650', rail: '+3V7' },
  'cell-pack': { pins: [NEG, '+'], libId: 'Device:Battery', numbers: { '+': '1', [NEG]: '2' }, value: '3V 2xAA', rail: '+3V' },
  'lead-acid-battery': { pins: [NEG, '+'], libId: 'Device:Battery', numbers: { '+': '1', [NEG]: '2' }, value: '6V lead-acid', rail: '+6V' },
  'bench-supply': { pins: ['+', NEG], libId: 'Simulation_SPICE:VDC', numbers: { '+': '1', [NEG]: '2' }, value: '3V DC 1A max', rail: '+3V' },
  'solar-cell': { pins: [NEG, '+'], libId: 'Device:Solar_Cell', numbers: { '+': '1', [NEG]: '2' }, value: 'Solar cell 2V' },
  bulb: { pins: ['1', '2'], libId: 'Device:Lamp', numbers: { '1': '1', '2': '2' }, value: '2.5V 0.5W' },
  'bulb-torch': { pins: ['1', '2'], libId: 'Device:Lamp', numbers: { '1': '1', '2': '2' }, value: '2.5V 0.3W' },
  'dc-motor': { pins: ['1', '2'], libId: 'Motor:Motor_DC', numbers: { '1': '1', '2': '2' }, value: 'DC motor 3V' },
  'buzzer-dc': { pins: ['+', NEG], libId: 'Device:Buzzer', numbers: { '+': '2', [NEG]: '1' }, value: 'Active buzzer' },
  heater: { pins: ['1', '2'], libId: 'Device:R', numbers: { '1': '1', '2': '2' }, value: '5Ω 2W heater' },
  'switch-spst': { pins: ['1', '2'], libId: 'Switch:SW_SPST', numbers: { '1': '1', '2': '2' }, value: 'Toggle switch' },
  'switch-knife': { pins: ['1', '2'], libId: 'Switch:SW_SPST', numbers: { '1': '1', '2': '2' }, value: 'Knife switch' },
  'push-make': { pins: ['1', '2'], libId: 'Switch:SW_Push', numbers: { '1': '1', '2': '2' }, value: 'Push-to-make' },
  'push-break': { pins: ['1', '2'], libId: 'Switch:SW_Push_Open', numbers: { '1': '1', '2': '2' }, value: 'Push-to-break' },
  'switch-spdt': { pins: ['COM', 'A', 'B'], libId: 'Switch:SW_SPDT', numbers: { COM: '2', A: '1', B: '3' }, value: 'Two-way switch' },
  fuse: { pins: ['1', '2'], libId: 'Device:Fuse', numbers: { '1': '1', '2': '2' }, value: '1A fuse' },
  rheostat: { pins: ['A', 'B', 'W'], libId: 'Device:R_Potentiometer', numbers: { A: '1', W: '2', B: '3' }, value: '50Ω rheostat' },
};

/** Default properties from components-metadata.json. */
const DEFAULTS: Record<string, Record<string, unknown>> = {
  'cell-pack': { cells: '2' },
  'lead-acid-battery': { voltage: '6', internalResistance: '0.02' },
  'bench-supply': { voltage: '3', currentLimit: '1' },
  bulb: { ratedVoltage: '2.5', ratedPower: 'auto' },
  'bulb-torch': { ratedVoltage: '2.5', ratedPower: '0.3' },
  'dc-motor': { ratedVoltage: '3', resistance: '10' },
  heater: { resistance: '5', ratedPower: '2' },
  fuse: { rating: '1' },
  rheostat: { resistance: '50', position: '50' },
};

/** Parts in one loop: a D cell, then every pin of each part through its
 *  own resistor back to the cell's negative terminal. */
function circuitWith(metas: string[]): SchematicInput {
  const input: SchematicInput = {
    boards: [],
    components: [{ id: 'src', metadataId: 'cell-d', properties: { voltage: '1.5' } }],
    wires: [],
  };
  let r = 0;
  metas.forEach((meta, i) => {
    const id = `p${i}`;
    input.components.push({ id, metadataId: meta, properties: DEFAULTS[meta] ?? {} });
    for (const pin of KIT[meta].pins) {
      const rid = `r${r++}`;
      input.components.push({ id: rid, metadataId: 'resistor', properties: { value: '1000' } });
      input.wires.push({ start: { componentId: id, pinName: pin }, end: { componentId: rid, pinName: '1' } });
      input.wires.push({ start: { componentId: rid, pinName: '2' }, end: { componentId: 'src', pinName: i % 2 ? '+' : NEG } });
    }
  });
  return input;
}

const onGrid = (v: number) => Math.abs(v / GRID - Math.round(v / GRID)) < 1e-6;

describe('schematic symbols — basic circuits kit', () => {
  for (const [meta, spec] of Object.entries(KIT)) {
    it(`${meta} draws as ${spec.libId}`, () => {
      const nl = buildSchematicNetlist(circuitWith([meta]));
      expect(nl.warnings).toEqual([]);
      const part = nl.parts.find((p) => p.sourceId === 'p0')!;
      expect(part.libId).toBe(spec.libId);
      expect(part.kicadSymbol).toBe(spec.libId);
      expect(part.value).toBe(spec.value);
      expect(part.footprint).toMatch(/^[A-Za-z0-9_.-]+:\S+$/);
      expect(part.symbol.pins.length).toBe(spec.pins.length);
      for (const pin of spec.pins) {
        const owners = part.pins.filter((p) => p.circuitPins.includes(pin));
        expect(owners.length, `${meta}.${pin}`).toBe(1);
        expect(owners[0].number, `${meta}.${pin}`).toBe(spec.numbers[pin]);
        expect(owners[0].net, `${meta}.${pin}`).toBeTruthy();
      }
      for (const p of part.symbol.pins) expect(onGrid(p.x) && onGrid(p.y), `${meta} pin ${p.number}`).toBe(true);
      expect(() => parseSExpr(libSymbolSexpr(part.symbol))).not.toThrow();
    });
  }

  for (const [meta, spec] of Object.entries(KIT)) {
    if (!spec.rail) continue;
    it(`${meta} + terminal is the ${spec.rail} rail`, () => {
      const nl = buildSchematicNetlist({
        boards: [],
        components: [
          { id: 's', metadataId: meta, properties: DEFAULTS[meta] ?? {} },
          { id: 'b', metadataId: 'bulb', properties: {} },
        ],
        wires: [
          { start: { componentId: 's', pinName: '+' }, end: { componentId: 'b', pinName: '2' } },
          { start: { componentId: 'b', pinName: '1' }, end: { componentId: 's', pinName: NEG } },
        ],
      });
      const src = nl.parts.find((p) => p.sourceId === 's')!;
      const plus = src.pins.find((p) => p.circuitPins.includes('+'))!;
      expect(plus.number).toBe('1');
      expect(plus.net).toBe(spec.rail);
      expect(nl.nets.find((n) => n.name === spec.rail)!.power).toBe(spec.rail);
    });
  }

  it('rails follow the part properties (4 AA pack, 12 V lead-acid, 9 V supply)', () => {
    const rail = (meta: string, props: Record<string, unknown>) => {
      const nl = buildSchematicNetlist({
        boards: [],
        components: [
          { id: 's', metadataId: meta, properties: props },
          { id: 'b', metadataId: 'bulb', properties: {} },
        ],
        wires: [
          { start: { componentId: 's', pinName: '+' }, end: { componentId: 'b', pinName: '2' } },
          { start: { componentId: 'b', pinName: '1' }, end: { componentId: 's', pinName: NEG } },
        ],
      });
      return nl.parts.find((p) => p.sourceId === 's')!.pins.find((p) => p.circuitPins.includes('+'))!.net;
    };
    expect(rail('cell-pack', { cells: '3' })).toBe('+4V5');
    expect(rail('cell-pack', { cells: '4' })).toBe('+6V');
    expect(rail('lead-acid-battery', { voltage: '12' })).toBe('+12V');
    expect(rail('bench-supply', { voltage: '9' })).toBe('+9V');
  });

  it('every Basic circuits example draws its kit parts with library symbols', () => {
    expect(basicExamples.length).toBeGreaterThanOrEqual(15);
    for (const ex of basicExamples) {
      const nl = buildSchematicNetlist(exampleToSchematicInput(ex));
      expect(nl.warnings, ex.id).toEqual([]);
      for (const part of nl.parts) {
        if (KIT[part.type]) expect(part.libId, `${ex.id} ${part.ref}`).toBe(KIT[part.type].libId);
      }
    }
  });
});

// ── KiCad ERC ─────────────────────────────────────────────────────────────

const kicadCli = (() => {
  try {
    return execSync('command -v kicad-cli', { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
})();

const execFileP = promisify(execFile);

async function ercErrors(dir: string, name: string, input: SchematicInput): Promise<string[]> {
  const b = exportKicad(input, { projectName: name, date: '2026-01-01T00:00:00Z' });
  const sch = join(dir, `${name}.kicad_sch`);
  writeFileSync(sch, b.schematic);
  writeFileSync(join(dir, `${name}.kicad_pro`), b.project);
  const out = join(dir, `${name}.erc.json`);
  await execFileP(kicadCli, ['sch', 'erc', '--format', 'json', '--severity-error', '-o', out, sch]);
  const report = JSON.parse(readFileSync(out, 'utf8')) as {
    sheets: Array<{ violations: Array<{ type: string; severity: string; description: string; items?: Array<{ description: string }> }> }>;
  };
  return report.sheets
    .flatMap((s) => s.violations)
    .filter((v) => v.severity === 'error')
    .map((v) => `${name}: ${v.type} ${v.description} [${(v.items ?? []).map((i) => i.description).join('; ')}]`);
}

describe.skipIf(!kicadCli)('kicad-cli ERC — basic circuits kit', () => {
  it('a circuit with every kit part and every Basic circuits example have 0 ERC errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-erc-kit-'));
    const jobs = [
      { name: 'all_kit_parts', input: circuitWith(Object.keys(KIT)) },
      ...basicExamples.map((ex) => ({ name: ex.id.replace(/[^A-Za-z0-9_-]/g, '_'), input: exampleToSchematicInput(ex) })),
    ];
    const errors: string[] = [];
    let next = 0;
    const worker = async () => {
      while (next < jobs.length) {
        const j = jobs[next++];
        errors.push(...(await ercErrors(dir, j.name, j.input)));
      }
    };
    await Promise.all(Array.from({ length: Math.max(2, Math.min(8, cpus().length)) }, worker));
    expect(errors.sort()).toEqual([]);
  }, 300_000);
});
