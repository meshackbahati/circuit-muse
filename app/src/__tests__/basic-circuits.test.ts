/**
 * Basic-electricity kit — real ngspice solves, board-free.
 *
 * Covers every new part's electrical behaviour (bulb brightness / blow,
 * cell internal resistance + short flag, switches, fuse, rheostat, motor,
 * buzzer, heater, solar cell, bench-supply current limit, meters) and checks
 * that every Basic-circuits example converges with NO board.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { isSpiceMapped } from '../simulation/spice/componentToSpice';
import { runNetlist } from './helpers/testSolver';
import { basicExamples } from '../data/examples-basic';
import { exampleProjects } from '../data/examples';
import metadataJson from '../../public/components-metadata.json' with { type: 'json' };
import {
  bulbBrightness,
  bulbRating,
  bulbResistance,
  bulbShouldBlow,
  isShorted,
  motorSpeed,
  sourceParams,
  supplyParams,
  CELL_TYPES,
} from '../simulation/spice/basicCircuitModel';
import { clearLatches, setLatched } from '../simulation/spice/basicLatch';

type C = { id: string; metadataId: string; properties: Record<string, unknown> };
type Wd = [string, string, string, string];
const NEG = '−';

function circuit(components: C[], wires: Wd[]) {
  return buildNetlist({
    components,
    wires: wires.map(([a, ap, b, bp], i) => ({
      id: `w${i}`,
      start: { componentId: a, pinName: ap },
      end: { componentId: b, pinName: bp },
    })),
    boards: [],
    analysis: { kind: 'op' },
  });
}

async function solve(components: C[], wires: Wd[]) {
  const { netlist, pinNetMap } = circuit(components, wires);
  const r = await runNetlist(netlist);
  const v = (comp: string, pin: string) => {
    const net = pinNetMap.get(`${comp}:${pin}`);
    if (!net || net === '0') return 0;
    return r.dcValue(`v(${net})`);
  };
  const i = (src: string) => r.dcValue(`i(${src.toLowerCase()})`);
  return { v, i, netlist };
}

const cell = (id: string, kind = 'cell-aa', properties: Record<string, unknown> = {}): C => ({
  id,
  metadataId: kind,
  properties,
});
const bulb = (id: string, ratedVoltage = '3.5', ratedPower = 'auto'): C => ({
  id,
  metadataId: 'bulb',
  properties: { ratedVoltage, ratedPower },
});
const pack = (id: string, cells = '2'): C => ({ id, metadataId: 'cell-pack', properties: { cells } });

/** Bulb power from solved pin voltages. */
function bulbPower(s: Awaited<ReturnType<typeof solve>>, b: C) {
  const dv = s.v(b.id, '1') - s.v(b.id, '2');
  return (dv * dv) / bulbResistance(b.metadataId, b.properties);
}

const T = { timeout: 30_000 };

afterEach(() => clearLatches());

describe('bulb', () => {
  it('R = V²/P and brightness = P / Prated', () => {
    expect(bulbResistance('bulb', { ratedVoltage: '2.5', ratedPower: '0.5' })).toBeCloseTo(12.5);
    expect(bulbRating('bulb', { ratedVoltage: '6' }).p).toBe(3);
    expect(bulbRating('bulb-torch', {}).p).toBe(0.3);
    expect(bulbBrightness(0.5, 0.5)).toBeCloseTo(1);
  });

  it('full brightness at rated voltage, quarter at half voltage, blown at 2×', T, async () => {
    const results: number[] = [];
    for (const supply of ['2.5', '1.25', '5']) {
      const b = bulb('b', '2.5', '0.5');
      const s = await solve(
        [{ id: 'psu', metadataId: 'bench-supply', properties: { voltage: supply, currentLimit: '5' } }, b],
        [
          ['psu', '+', 'b', '1'],
          ['b', '2', 'psu', NEG],
        ],
      );
      results.push(bulbPower(s, b) / 0.5);
    }
    const [rated, half, double] = results;
    expect(rated).toBeGreaterThan(0.95);
    expect(rated).toBeLessThan(1.05);
    expect(half).toBeGreaterThan(0.2);
    expect(half).toBeLessThan(0.3);
    expect(bulbShouldBlow(double * 0.5, 0.5)).toBe(true);
    expect(bulbShouldBlow(rated * 0.5, 0.5)).toBe(false);
  });

  it('a blown bulb is an open circuit', T, async () => {
    setLatched('b');
    const s = await solve(
      [pack('bat'), bulb('b')],
      [
        ['bat', '+', 'b', '1'],
        ['b', '2', 'bat', NEG],
      ],
    );
    expect(Math.abs(s.i('v_bat'))).toBeLessThan(1e-6);
  });

  it('series bulbs are dimmer than a single bulb; parallel bulbs are equal', T, async () => {
    const single = bulb('s');
    const one = await solve(
      [pack('bat'), single],
      [
        ['bat', '+', 's', '1'],
        ['s', '2', 'bat', NEG],
      ],
    );
    const pSingle = bulbPower(one, single);

    const b1 = bulb('b1');
    const b2 = bulb('b2');
    const ser = await solve(
      [pack('bat'), b1, b2],
      [
        ['bat', '+', 'b1', '1'],
        ['b1', '2', 'b2', '1'],
        ['b2', '2', 'bat', NEG],
      ],
    );
    expect(bulbPower(ser, b1)).toBeLessThan(pSingle * 0.3);
    expect(bulbPower(ser, b1)).toBeCloseTo(bulbPower(ser, b2), 6);

    const par = await solve(
      [pack('bat'), b1, b2],
      [
        ['bat', '+', 'b1', '1'],
        ['bat', '+', 'b2', '1'],
        ['b1', '2', 'bat', NEG],
        ['b2', '2', 'bat', NEG],
      ],
    );
    expect(bulbPower(par, b1) / pSingle).toBeGreaterThan(0.95);
    expect(bulbPower(par, b2) / pSingle).toBeGreaterThan(0.95);
  });
});

describe('cells and batteries', () => {
  it('all cell types have the right EMF and internal resistance', () => {
    expect(sourceParams('cell-aa', {})).toEqual({ emf: 1.5, r: 0.1 });
    expect(sourceParams('cell-aaa', {})!.r).toBe(0.15);
    expect(sourceParams('cell-c', {})!.r).toBe(0.08);
    expect(sourceParams('cell-d', {})!.r).toBe(0.05);
    expect(sourceParams('cell-nimh', {})!.emf).toBe(1.2);
    expect(sourceParams('cell-cr2032', {})).toEqual({ emf: 3, r: 15 });
    expect(sourceParams('cell-18650', {})!.emf).toBe(3.7);
    expect(sourceParams('cell-pack', { cells: '4' })).toEqual({ emf: 6, r: 0.4 });
    expect(sourceParams('lead-acid-battery', { voltage: '12' })!.emf).toBe(12);
    expect(sourceParams('cell-aa', { voltage: '1.6', internalResistance: '0.3' })).toEqual({ emf: 1.6, r: 0.3 });
  });

  it('a shorted cell delivers V/r and raises the short flag', T, async () => {
    for (const kind of Object.keys(CELL_TYPES)) {
      const { emf, r } = sourceParams(kind, {})!;
      const s = await solve(
        [cell('c', kind), { id: 'sw', metadataId: 'switch-spst', properties: { value: 1 } }],
        [
          ['c', '+', 'sw', '1'],
          ['sw', '2', 'c', NEG],
        ],
      );
      const amps = Math.abs(s.i('v_c'));
      expect(amps, kind).toBeCloseTo(emf / (r + 0.01), 1);
      expect(isShorted(amps, emf, r), kind).toBe(true);
    }
  });

  it('a normal load does not raise the short flag; terminal V = EMF − I·r', T, async () => {
    const b = bulb('b', '1.5');
    const s = await solve(
      [cell('c', 'cell-aa'), b],
      [
        ['c', '+', 'b', '1'],
        ['b', '2', 'c', NEG],
      ],
    );
    const amps = Math.abs(s.i('v_c'));
    expect(isShorted(amps, 1.5, 0.1)).toBe(false);
    // Board-less: the cell's − terminal becomes the 0 V reference.
    const { pinNetMap } = circuit([cell('c', 'cell-aa'), b], [['c', '+', 'b', '1'], ['b', '2', 'c', NEG]]);
    expect(pinNetMap.get(`c:${NEG}`)).toBe('0');
    expect(s.v('c', '+') - s.v('c', NEG)).toBeCloseTo(1.5 - amps * 0.1, 4);
  });

  it('cells in series add, cells in parallel do not', T, async () => {
    const ser = await solve(
      [cell('a'), cell('b'), { id: 'r', metadataId: 'resistor', properties: { value: '1000' } }],
      [
        ['a', '+', 'b', NEG],
        ['b', '+', 'r', '1'],
        ['r', '2', 'a', NEG],
      ],
    );
    expect(ser.v('b', '+') - ser.v('a', NEG)).toBeCloseTo(3, 2);
    const par = await solve(
      [cell('a'), cell('b'), { id: 'r', metadataId: 'resistor', properties: { value: '1000' } }],
      [
        ['a', '+', 'b', '+'],
        ['a', NEG, 'b', NEG],
        ['a', '+', 'r', '1'],
        ['r', '2', 'a', NEG],
      ],
    );
    expect(par.v('a', '+') - par.v('a', NEG)).toBeCloseTo(1.5, 2);
  });

  it('each separate board-less circuit gets its own 0 V reference', () => {
    const { pinNetMap } = circuit(
      [cell('a'), cell('b'), bulb('x'), cell('p'), bulb('y')],
      [
        ['a', '+', 'b', NEG],
        ['b', '+', 'x', '1'],
        ['x', '2', 'a', NEG],
        ['p', '+', 'y', '1'],
        ['y', '2', 'p', NEG],
      ],
    );
    expect(pinNetMap.get(`a:${NEG}`)).toBe('0');
    expect(pinNetMap.get(`b:${NEG}`)).not.toBe('0'); // series cell is NOT shorted to ground
    expect(pinNetMap.get(`p:${NEG}`)).toBe('0');
  });
});

describe('meters in a cell + bulb circuit', () => {
  it('ammeter reads the series current and voltmeter the bulb voltage', T, async () => {
    const b = bulb('b');
    const s = await solve(
      [
        pack('bat'),
        b,
        { id: 'am', metadataId: 'instr-ammeter', properties: {} },
        { id: 'vm', metadataId: 'instr-voltmeter', properties: {} },
      ],
      [
        ['bat', '+', 'am', 'A+'],
        ['am', 'A-', 'b', '1'],
        ['b', '2', 'bat', NEG],
        ['b', '1', 'vm', 'V+'],
        ['b', '2', 'vm', 'V-'],
      ],
    );
    const r = bulbResistance('bulb', b.properties); // 17.5 Ω
    const expected = 3 / (r + 0.2 + 0.001);
    expect(s.i('v_am_sense')).toBeCloseTo(expected, 3);
    const vBulb = s.v('vm', 'V+') - s.v('vm', 'V-');
    expect(vBulb).toBeCloseTo(expected * r, 2);
  });
});

describe('switches, fuse, rheostat', () => {
  const loop = (sw: C, pins: [string, string] = ['1', '2']) =>
    solve(
      [pack('bat'), sw, bulb('b')],
      [
        ['bat', '+', sw.id, pins[0]],
        [sw.id, pins[1], 'b', '1'],
        ['b', '2', 'bat', NEG],
      ],
    );

  it('SPST, knife and push buttons conduct only when they should', T, async () => {
    const cases: Array<[string, Record<string, unknown>, boolean]> = [
      ['switch-spst', { value: 1 }, true],
      ['switch-spst', { value: 0 }, false],
      ['switch-knife', { value: '1' }, true],
      ['push-make', { pressed: false }, false],
      ['push-make', { pressed: true }, true],
      ['push-break', { pressed: false }, true],
      ['push-break', { pressed: true }, false],
    ];
    for (const [kind, props, conducts] of cases) {
      const s = await loop({ id: 'sw', metadataId: kind, properties: props });
      const amps = Math.abs(s.i('v_bat'));
      expect(amps > 0.1, `${kind} ${JSON.stringify(props)}`).toBe(conducts);
    }
  });

  it('SPDT staircase: lamp on when both switches match', T, async () => {
    for (const [a, b, lit] of [
      [0, 0, true],
      [1, 0, false],
      [0, 1, false],
      [1, 1, true],
    ] as const) {
      const s = await solve(
        [
          pack('bat', '4'),
          { id: 's1', metadataId: 'switch-spdt', properties: { value: a } },
          { id: 's2', metadataId: 'switch-spdt', properties: { value: b } },
          bulb('l', '6'),
        ],
        [
          ['bat', '+', 's1', 'COM'],
          ['s1', 'A', 's2', 'A'],
          ['s1', 'B', 's2', 'B'],
          ['s2', 'COM', 'l', '1'],
          ['l', '2', 'bat', NEG],
        ],
      );
      expect(Math.abs(s.i('v_bat')) > 0.1, `${a}/${b}`).toBe(lit);
    }
  });

  it('fuse passes normal current and opens once latched as blown', T, async () => {
    const fuse: C = { id: 'f', metadataId: 'fuse', properties: { rating: '0.5' } };
    const ok = await loop(fuse);
    const normal = Math.abs(ok.i('v_f_sense'));
    expect(normal).toBeGreaterThan(0.1);
    expect(normal).toBeLessThan(0.5);
    // Short the bulb: current far above the rating → the part handler latches it.
    const shorted = await solve(
      [pack('bat'), fuse, { id: 'x', metadataId: 'switch-spst', properties: { value: 1 } }],
      [
        ['bat', '+', 'f', '1'],
        ['f', '2', 'x', '1'],
        ['x', '2', 'bat', NEG],
      ],
    );
    expect(Math.abs(shorted.i('v_f_sense'))).toBeGreaterThan(5);
    setLatched('f');
    const blown = await loop(fuse);
    expect(Math.abs(blown.i('v_f_sense'))).toBeLessThan(1e-6);
  });

  it('rheostat: more resistance, less current', T, async () => {
    const amps: number[] = [];
    for (const position of ['0', '50', '100']) {
      const s = await solve(
        [pack('bat'), { id: 'rh', metadataId: 'rheostat', properties: { resistance: '50', position } }, bulb('b')],
        [
          ['bat', '+', 'rh', 'A'],
          ['rh', 'W', 'b', '1'],
          ['b', '2', 'bat', NEG],
        ],
      );
      amps.push(Math.abs(s.i('v_bat')));
    }
    expect(amps[0]).toBeGreaterThan(amps[1]);
    expect(amps[1]).toBeGreaterThan(amps[2]);
    expect(amps[2]).toBeCloseTo(3 / (17.5 + 50 + 0.2), 3);
  });
});

describe('motor, buzzer, heater, solar cell, bench supply', () => {
  it('motor draws current and its speed follows the voltage', T, async () => {
    const s = await solve(
      [pack('bat'), { id: 'm', metadataId: 'dc-motor', properties: {} }],
      [
        ['bat', '+', 'm', '1'],
        ['m', '2', 'bat', NEG],
      ],
    );
    const vm = s.v('m', '1') - s.v('m', '2');
    expect(Math.abs(s.i('v_bat'))).toBeCloseTo(3 / 10.2, 3);
    expect(motorSpeed(vm, 3)).toBeGreaterThan(0.9);
    expect(motorSpeed(-vm, 3)).toBeLessThan(-0.9);
    expect(motorSpeed(0.1, 3)).toBe(0);
  });

  it('buzzer and heater are resistive loads', T, async () => {
    const s = await solve(
      [
        pack('bat'),
        { id: 'bz', metadataId: 'buzzer-dc', properties: {} },
        { id: 'h', metadataId: 'heater', properties: { resistance: '5' } },
      ],
      [
        ['bat', '+', 'bz', '+'],
        ['bz', NEG, 'bat', NEG],
        ['bat', '+', 'h', '1'],
        ['h', '2', 'bat', NEG],
      ],
    );
    expect(s.v('bz', '+') - s.v('bz', NEG)).toBeGreaterThan(2.5);
    expect(Math.abs(s.i('v_bat'))).toBeGreaterThan(0.5);
  });

  it('solar cell: voltage and current fall with the light level', T, async () => {
    const volts: number[] = [];
    for (const light of [100, 20, 0]) {
      const s = await solve(
        [
          { id: 'pv', metadataId: 'solar-cell', properties: { light } },
          { id: 'r', metadataId: 'resistor', properties: { value: '1000' } },
        ],
        [
          ['pv', '+', 'r', '1'],
          ['r', '2', 'pv', NEG],
        ],
      );
      volts.push(s.v('pv', '+') - s.v('pv', NEG));
    }
    expect(volts[0]).toBeGreaterThan(1.8);
    expect(volts[0]).toBeLessThan(2.3);
    expect(volts[1]).toBeLessThan(volts[0]);
    expect(volts[2]).toBeCloseTo(0, 3);
  });

  it('bench supply holds its voltage, then limits current (CC mode)', T, async () => {
    expect(supplyParams({ voltage: '6', currentLimit: '0.2' })).toEqual({ v: 6, limit: 0.2 });
    const run = (limit: string) =>
      solve(
        [
          { id: 'psu', metadataId: 'bench-supply', properties: { voltage: '6', currentLimit: limit } },
          bulb('b', '6'),
        ],
        [
          ['psu', '+', 'b', '1'],
          ['b', '2', 'psu', NEG],
        ],
      );
    const cv = await run('2');
    expect(cv.v('psu', '+') - cv.v('psu', NEG)).toBeCloseTo(6, 1);
    const cc = await run('0.2');
    const vOut = cc.v('psu', '+') - cc.v('psu', NEG);
    expect(vOut / 12).toBeCloseTo(0.2, 2); // bulb is 12 Ω → I = limit
    expect(Math.abs(cc.i('v_psu'))).toBeLessThan(1e-3); // clamp off in CC mode
  });
});

describe('Basic circuits examples', () => {
  const ids = new Set((metadataJson as { components: Array<{ id: string; category: string; tags: string[] }> }).components.map((c) => c.id));

  it('are listed in the gallery and use only mapped, catalogued parts', () => {
    expect(basicExamples.length).toBeGreaterThanOrEqual(12);
    for (const ex of basicExamples) {
      expect(exampleProjects.some((e) => e.id === ex.id), ex.id).toBe(true);
      expect(ex.boardFilter).toBe('basic');
      for (const c of ex.components) {
        const id = c.type.replace(/^(wokwi|circuit-muse)-/, '');
        expect(isSpiceMapped(id), `${ex.id}:${id}`).toBe(true);
        if (!id.startsWith('instr-')) expect(ids.has(id), `${id} missing from metadata`).toBe(true);
      }
    }
  });

  for (const ex of basicExamples) {
    it(`${ex.id} converges board-free`, T, async () => {
      const comps = ex.components.map((c) => ({
        id: c.id,
        metadataId: c.type.replace(/^(wokwi|circuit-muse)-/, ''),
        properties: (c.properties ?? {}) as Record<string, unknown>,
      }));
      const wires: Wd[] = ex.wires.map((wr) => [
        wr.start.componentId,
        wr.start.pinName,
        wr.end.componentId,
        wr.end.pinName,
      ]);
      const s = await solve(comps, wires);
      // Every component must emit at least one card.
      for (const c of comps) expect(s.netlist, `${ex.id}:${c.id}`).toMatch(new RegExp(`^[RVDI]_${c.id}`, 'm'));
      const sources = comps.filter(
        (c) => /cell|battery|supply/.test(c.metadataId) && c.metadataId !== 'solar-cell',
      );
      for (const src of sources) expect(Number.isFinite(s.i(`v_${src.id}`)), `${ex.id}:${src.id}`).toBe(true);
    });
  }

  it('discoverable in the picker by search words', () => {
    const entries = (metadataJson as { components: Array<{ id: string; name: string; category: string; tags: string[] }> }).components;
    for (const word of ['bulb', 'lamp', 'cell', 'battery', 'switch', 'fuse', 'rheostat', 'motor', 'buzzer']) {
      const hit = entries.some(
        (e) => e.category === 'basic' && (e.name.toLowerCase().includes(word) || e.tags.includes(word)),
      );
      expect(hit, word).toBe(true);
    }
  });
});
