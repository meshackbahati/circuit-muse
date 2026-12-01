import { describe, it, expect } from 'vitest';
import { execFile, execSync } from 'child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { cpus, tmpdir } from 'os';
import { promisify } from 'util';
import { join } from 'path';
import { exampleProjects } from '../data/examples';
import { exportKicad, libSymbolSexpr } from '../schematic/kicad';
import { buildSchematicNetlist, type SchematicInput } from '../schematic/netlist';
import { GRID } from '../schematic/symbols';
import { exampleToSchematicInput, parseSExpr } from './schematic-helpers';

/**
 * Pin names of the in-app elements (pinInfo of the web components in
 * @wokwi/elements and src/components/circuit-components). Every one of them
 * must map onto exactly one pin of the dedicated symbol.
 */
const QUAD = ['1A', '1B', '1Y', '2A', '2B', '2Y', 'GND', '3Y', '3A', '3B', '4Y', '4A', '4B', 'VCC'];
const HEX = ['1A', '1Y', '2A', '2Y', '3A', '3Y', 'GND', '4Y', '4A', '5Y', '5A', '6Y', '6A', 'VCC'];
const ELEMENT_PINS: Record<string, { pins: string[]; libId: string; box?: boolean }> = {
  'rgb-led': { pins: ['R', 'COM', 'G', 'B'], libId: 'Device:LED_RKGB' },
  buzzer: { pins: ['1', '2'], libId: 'Device:Buzzer' },
  relay: { pins: ['COIL+', 'COIL-', 'NO', 'COM', 'NC'], libId: 'CircuitMuse:Relay_SPDT' },
  'photoresistor-sensor': { pins: ['VCC', 'GND', 'DO', 'AO'], libId: 'CircuitMuse:LDR_Module' },
  photodiode: { pins: ['A', 'C'], libId: 'Device:D_Photo' },
  'ntc-temperature-sensor': { pins: ['GND', 'VCC', 'OUT'], libId: 'CircuitMuse:NTC_Module' },
  'opamp-ideal': { pins: ['IN+', 'IN-', 'OUT'], libId: 'CircuitMuse:Opamp_Ideal' },
  'opamp-lm358': { pins: ['IN+', 'IN-', 'OUT'], libId: 'Amplifier_Operational:LM358' },
  'opamp-lm741': { pins: ['IN+', 'IN-', 'OUT'], libId: 'Amplifier_Operational:LM741' },
  'opamp-lm324': { pins: ['IN+', 'IN-', 'OUT'], libId: 'Amplifier_Operational:LM324' },
  'opamp-tl072': { pins: ['IN+', 'IN-', 'OUT'], libId: 'Amplifier_Operational:TL072' },
  'reg-7805': { pins: ['VIN', 'GND', 'VOUT'], libId: 'Regulator_Linear:L7805' },
  'reg-7812': { pins: ['VIN', 'GND', 'VOUT'], libId: 'Regulator_Linear:L7812' },
  'reg-7905': { pins: ['VIN', 'GND', 'VOUT'], libId: 'Regulator_Linear:L7905' },
  'reg-lm317': { pins: ['VIN', 'ADJ', 'VOUT'], libId: 'Regulator_Linear:LM317_TO-220' },
  // The real 4N25 has a base pin the app does not model: drawn from the full DIP-6 package.
  'opto-4n25': { pins: ['AN', 'CAT', 'COL', 'EMIT'], libId: 'CircuitMuse:opto-4n25', box: true },
  'opto-pc817': { pins: ['AN', 'CAT', 'COL', 'EMIT'], libId: 'Isolator:PC817' },
  'logic-gate-and': { pins: ['A', 'B', 'Y'], libId: 'CircuitMuse:AND2' },
  'logic-gate-and-3': { pins: ['A', 'B', 'C', 'Y'], libId: 'CircuitMuse:AND3' },
  'logic-gate-and-4': { pins: ['A', 'B', 'C', 'D', 'Y'], libId: 'CircuitMuse:AND4' },
  'logic-gate-nand': { pins: ['A', 'B', 'Y'], libId: 'CircuitMuse:NAND2' },
  'logic-gate-nand-3': { pins: ['A', 'B', 'C', 'Y'], libId: 'CircuitMuse:NAND3' },
  'logic-gate-nand-4': { pins: ['A', 'B', 'C', 'D', 'Y'], libId: 'CircuitMuse:NAND4' },
  'logic-gate-or': { pins: ['A', 'B', 'Y'], libId: 'CircuitMuse:OR2' },
  'logic-gate-or-3': { pins: ['A', 'B', 'C', 'Y'], libId: 'CircuitMuse:OR3' },
  'logic-gate-or-4': { pins: ['A', 'B', 'C', 'D', 'Y'], libId: 'CircuitMuse:OR4' },
  'logic-gate-nor': { pins: ['A', 'B', 'Y'], libId: 'CircuitMuse:NOR2' },
  'logic-gate-nor-3': { pins: ['A', 'B', 'C', 'Y'], libId: 'CircuitMuse:NOR3' },
  'logic-gate-nor-4': { pins: ['A', 'B', 'C', 'D', 'Y'], libId: 'CircuitMuse:NOR4' },
  'logic-gate-xor': { pins: ['A', 'B', 'Y'], libId: 'CircuitMuse:XOR2' },
  'logic-gate-xnor': { pins: ['A', 'B', 'Y'], libId: 'CircuitMuse:XNOR2' },
  'logic-gate-not': { pins: ['A', 'Y'], libId: 'CircuitMuse:NOT' },
  'flip-flop-d': { pins: ['D', 'CLK', 'Q', 'Qbar'], libId: '74xx:74LS74' },
  // The 74HC112 package has pins the T flip-flop does not model: full package.
  'flip-flop-t': { pins: ['T', 'CLK', 'Q', 'Qbar'], libId: 'CircuitMuse:flip-flop-t', box: true },
  'flip-flop-jk': { pins: ['J', 'K', 'CLK', 'Q', 'Qbar'], libId: 'CircuitMuse:JK_FF' },
  'ic-74hc00': { pins: QUAD, libId: '74xx:74HC00' },
  'ic-74hc02': { pins: QUAD, libId: 'CircuitMuse:74HC02' },
  'ic-74hc04': { pins: HEX, libId: '74xx:74HC04' },
  'ic-74hc08': { pins: QUAD, libId: '74xx:74HC08' },
  'ic-74hc14': { pins: HEX, libId: '74xx:74HC14' },
  'ic-74hc32': { pins: QUAD, libId: '74xx:74HC32' },
  'ic-74hc86': { pins: QUAD, libId: '74xx:74HC86' },
  '7segment': { pins: ['COM.1', 'COM.2', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'DP'], libId: 'CircuitMuse:7SEG_1DIGIT' },
  servo: { pins: ['GND', 'V+', 'PWM'], libId: 'CircuitMuse:Servo' },
  'stepper-motor': { pins: ['A-', 'A+', 'B+', 'B-'], libId: 'CircuitMuse:Stepper_Bipolar' },
  'tilt-switch': { pins: ['GND', 'VCC', 'OUT'], libId: 'CircuitMuse:Tilt_Switch_Module' },
  'dip-switch-8': {
    pins: ['1a', '2a', '3a', '4a', '5a', '6a', '7a', '8a', '8b', '7b', '6b', '5b', '4b', '3b', '2b', '1b'],
    libId: 'Switch:SW_DIP_x08',
  },
  'power-supply': { pins: ['SIG', 'GND'], libId: 'Simulation_SPICE:VDC' },
  'signal-generator': { pins: ['SIG', 'GND'], libId: 'Simulation_SPICE:VSIN' },
};

/** One part with every pin wired through its own resistor to GND (pins
 *  named GND go straight to the board's GND). */
function circuitWith(metadataIds: string[]): SchematicInput {
  const input: SchematicInput = {
    boards: [{ id: 'arduino-uno', boardKind: 'arduino-uno' }],
    components: [],
    wires: [],
  };
  let r = 0;
  metadataIds.forEach((meta, i) => {
    const id = `p${i}`;
    input.components.push({ id, metadataId: meta, properties: {} });
    for (const pin of ELEMENT_PINS[meta].pins) {
      if (/^gnd$/i.test(pin)) {
        input.wires.push({ start: { componentId: id, pinName: pin }, end: { componentId: 'arduino-uno', pinName: 'GND.1' } });
        continue;
      }
      const rid = `r${r++}`;
      input.components.push({ id: rid, metadataId: 'resistor', properties: { value: '1000' } });
      input.wires.push({ start: { componentId: id, pinName: pin }, end: { componentId: rid, pinName: '1' } });
      input.wires.push({ start: { componentId: rid, pinName: '2' }, end: { componentId: 'arduino-uno', pinName: 'GND.1' } });
    }
  });
  return input;
}

const onGrid = (v: number) => Math.abs(v / GRID - Math.round(v / GRID)) < 1e-6;

describe('schematic symbols — common parts', () => {
  for (const [meta, spec] of Object.entries(ELEMENT_PINS)) {
    it(`${meta} draws as ${spec.libId}`, () => {
      const nl = buildSchematicNetlist(circuitWith([meta]));
      expect(nl.warnings).toEqual([]);
      const part = nl.parts.find((p) => p.sourceId === 'p0')!;
      expect(part.libId).toBe(spec.libId);
      if (!spec.box) expect(part.kicadSymbol).not.toMatch(/^Connector_Generic:/);
      // Pin count matches the element plus the package's supply pins (VCC /
      // GND added so a PCB powers the chip); every element pin owns exactly
      // one symbol pin and is on a net.
      const added = part.symbol.pins.filter((p) => p.type === 'power_in' && !spec.pins.includes(p.name)).length;
      if (!spec.box) expect(part.symbol.pins.length - added).toBe(spec.pins.length);
      expect(part.pins.map((p) => p.number)).toEqual(part.symbol.pins.map((p) => p.number));
      expect(new Set(part.symbol.pins.map((p) => p.number)).size).toBe(part.symbol.pins.length);
      for (const pin of spec.pins) {
        const owners = part.pins.filter((p) => p.circuitPins.includes(pin));
        // A full package can tie one element pin to two pads (T flip-flop on a 74HC112: J and K).
        if (spec.box) expect(owners.length, `${meta}.${pin}`).toBeGreaterThanOrEqual(1);
        else expect(owners.length, `${meta}.${pin}`).toBe(1);
        expect(owners[0].net, `${meta}.${pin}`).toBeTruthy();
      }
      // Pin ends on the 1.27 mm grid; the lib symbol is a valid S-expression.
      for (const p of part.symbol.pins) expect(onGrid(p.x) && onGrid(p.y), `${meta} pin ${p.number}`).toBe(true);
      expect(() => parseSExpr(libSymbolSexpr(part.symbol))).not.toThrow();
    });
  }

  it('uses real package pin numbers for KiCad library parts', () => {
    const pin = (meta: string, name: string) => {
      const nl = buildSchematicNetlist(circuitWith([meta]));
      return nl.parts.find((p) => p.sourceId === 'p0')!.pins.find((p) => p.circuitPins.includes(name))!.number;
    };
    expect([pin('opamp-lm358', 'OUT'), pin('opamp-lm358', 'IN-'), pin('opamp-lm358', 'IN+')]).toEqual(['1', '2', '3']);
    expect([pin('opamp-lm741', 'IN-'), pin('opamp-lm741', 'IN+'), pin('opamp-lm741', 'OUT')]).toEqual(['2', '3', '6']);
    expect([pin('reg-7805', 'VIN'), pin('reg-7805', 'GND'), pin('reg-7805', 'VOUT')]).toEqual(['1', '2', '3']);
    expect([pin('reg-7905', 'GND'), pin('reg-7905', 'VIN'), pin('reg-7905', 'VOUT')]).toEqual(['1', '2', '3']);
    expect([pin('reg-lm317', 'ADJ'), pin('reg-lm317', 'VOUT'), pin('reg-lm317', 'VIN')]).toEqual(['1', '2', '3']);
    expect([pin('opto-4n25', 'AN'), pin('opto-4n25', 'CAT'), pin('opto-4n25', 'EMIT'), pin('opto-4n25', 'COL')]).toEqual([
      '1',
      '2',
      '4',
      '5',
    ]);
    expect([pin('opto-pc817', 'EMIT'), pin('opto-pc817', 'COL')]).toEqual(['3', '4']);
    expect([pin('ic-74hc00', '1Y'), pin('ic-74hc00', 'GND'), pin('ic-74hc00', 'VCC')]).toEqual(['3', '7', '14']);
    expect([pin('dip-switch-8', '1a'), pin('dip-switch-8', '1b'), pin('dip-switch-8', '8b')]).toEqual(['1', '16', '9']);
    expect([pin('7segment', 'A'), pin('7segment', 'COM.1'), pin('7segment', 'COM.2')]).toEqual(['7', '3', '8']);
    expect([pin('flip-flop-d', 'D'), pin('flip-flop-d', 'CLK'), pin('flip-flop-d', 'Q'), pin('flip-flop-d', 'Qbar')]).toEqual([
      '2',
      '3',
      '5',
      '6',
    ]);
  });

  it('keeps the examples’ wired pin names (7-segment COM, source SIG/GND)', () => {
    const nl = buildSchematicNetlist({
      boards: [],
      components: [
        { id: 's', metadataId: '7segment' },
        { id: 'g', metadataId: 'signal-generator', properties: { waveform: 'square', amplitude: 2, frequency: 500 } },
        { id: 'v', metadataId: 'power-supply', properties: { voltage: 12 } },
      ],
      wires: [
        { start: { componentId: 's', pinName: 'COM' }, end: { componentId: 'g', pinName: 'GND' } },
        { start: { componentId: 'g', pinName: 'SIG' }, end: { componentId: 's', pinName: 'A' } },
        { start: { componentId: 'v', pinName: '+' }, end: { componentId: 's', pinName: 'B' } },
        { start: { componentId: 'v', pinName: '−' }, end: { componentId: 'g', pinName: 'GND' } },
      ],
    });
    expect(nl.warnings).toEqual([]);
    const byId = (id: string) => nl.parts.find((p) => p.sourceId === id)!;
    expect(byId('s').pins.find((p) => p.number === '3')!.net).toBe('GND');
    expect(byId('g').value).toBe('Square 2V 500Hz');
    expect(byId('g').ref).toBe('V1');
    expect(byId('v').value).toBe('12V DC');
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

interface ErcViolation {
  type: string;
  severity: string;
  description: string;
  items?: Array<{ description: string }>;
}

const execFileP = promisify(execFile);

async function ercErrors(dir: string, name: string, input: SchematicInput): Promise<string[]> {
  const b = exportKicad(input, { projectName: name, date: '2026-01-01T00:00:00Z' });
  const sch = join(dir, `${name}.kicad_sch`);
  writeFileSync(sch, b.schematic);
  writeFileSync(join(dir, `${name}.kicad_pro`), b.project);
  const out = join(dir, `${name}.erc.json`);
  await execFileP(kicadCli, ['sch', 'erc', '--format', 'json', '--severity-error', '-o', out, sch]);
  const report = JSON.parse(readFileSync(out, 'utf8')) as { sheets: Array<{ violations: ErcViolation[] }> };
  return report.sheets
    .flatMap((s) => s.violations)
    .filter((v) => v.severity === 'error')
    .map((v) => `${name}: ${v.type} ${v.description} [${(v.items ?? []).map((i) => i.description).join('; ')}]`);
}

const COVERED = new Set(Object.keys(ELEMENT_PINS));

describe.skipIf(!kicadCli)('kicad-cli ERC with the new symbols', () => {
  it('a circuit using every newly covered part has 0 ERC errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-erc-'));
    expect(await ercErrors(dir, 'all_parts', circuitWith([...COVERED]))).toEqual([]);
  }, 60_000);

  it('every example that uses a newly covered part has 0 ERC errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-erc-ex-'));
    const jobs = exampleProjects
      .map((ex) => ({ name: ex.id.replace(/[^A-Za-z0-9_-]/g, '_'), input: exampleToSchematicInput(ex) }))
      .filter((j) => j.input.components.some((c) => COVERED.has(c.metadataId)));
    expect(jobs.length).toBeGreaterThan(50);
    // kicad-cli takes a few seconds per file: run them in parallel.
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
  }, 900_000);
});
