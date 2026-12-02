/**
 * Basic circuits — school physics examples with NO microcontroller.
 *
 * Cells, bulbs, switches, fuse, rheostat, motor, meters. Every example is
 * board-less (`boardFilter: 'basic'`), solves with a plain .op analysis and
 * is covered by __tests__/basic-circuits.test.ts.
 */
import type { ExampleProject } from './examples';

const SKETCH = '// Basic circuit: no microcontroller needed.\n// Press Run, then click the switches.\n';
const RED = '#d32f2f';
const BLACK = '#78909c'; // negative leads: slate, readable on the dark canvas
const BLUE = '#1e88e5';
const GREEN = '#2e7d32';

type Comp = ExampleProject['components'][number];
type W = ExampleProject['wires'][number];

function w(id: string, from: [string, string], to: [string, string], color = BLUE): W {
  return {
    id,
    start: { componentId: from[0], pinName: from[1] },
    end: { componentId: to[0], pinName: to[1] },
    color,
  };
}

const part = (kind: string, id: string, x: number, y: number, properties: Record<string, unknown> = {}): Comp => ({
  type: `circuit-muse-${kind}`,
  id,
  x,
  y,
  properties,
});
const ammeter = (id: string, x: number, y: number): Comp => part('instr-ammeter', id, x, y);
const voltmeter = (id: string, x: number, y: number): Comp => part('instr-voltmeter', id, x, y);

const NEG = '−';

function basic(
  id: string,
  title: string,
  description: string,
  components: Comp[],
  wires: W[],
  difficulty: ExampleProject['difficulty'] = 'beginner',
): ExampleProject {
  return {
    id,
    title,
    description,
    category: 'circuits',
    difficulty,
    boardFilter: 'basic',
    tags: ['basic circuits', 'physics', 'no board'],
    code: SKETCH,
    components,
    wires,
  };
}

export const basicExamples: ExampleProject[] = [
  basic(
    'bc-cell-bulb-switch',
    'Cell, Bulb and Switch',
    'The simplest circuit: one 1.5 V cell lights a 1.5 V bulb when the switch is closed. Click the switch to turn the bulb on and off.',
    [
      part('cell-d', 'cell', 120, 300),
      part('switch-spst', 'sw', 120, 120, { value: 1 }),
      part('bulb', 'bulb', 340, 100, { ratedVoltage: '1.5', ratedPower: 'auto' }),
    ],
    [
      w('w1', ['cell', '+'], ['bulb', '2'], RED),
      w('w2', ['bulb', '1'], ['sw', '2']),
      w('w3', ['sw', '1'], ['cell', NEG], BLACK),
    ],
  ),

  basic(
    'bc-torch',
    'Torch Circuit',
    'Two AA cells in series (3 V) drive a torch bulb through a switch, exactly like a pocket torch.',
    [
      part('cell-aa', 'c1', 100, 300),
      part('cell-aa', 'c2', 200, 300),
      part('switch-spst', 'sw', 110, 120, { value: 1 }),
      part('bulb-torch', 'bulb', 330, 110),
    ],
    [
      w('w1', ['c1', '+'], ['c2', NEG], RED),
      w('w2', ['c2', '+'], ['bulb', '2'], RED),
      w('w3', ['bulb', '1'], ['sw', '2']),
      w('w4', ['sw', '1'], ['c1', NEG], BLACK),
    ],
  ),

  basic(
    'bc-series-bulbs',
    'Two Bulbs in Series',
    'Two identical bulbs share the 3 V of the battery one after the other, so each gets half the voltage and glows much dimmer than a single bulb.',
    [
      part('cell-pack', 'bat', 160, 300, { cells: '2' }),
      part('bulb', 'b1', 100, 80, { ratedVoltage: '3.5' }),
      part('bulb', 'b2', 300, 80, { ratedVoltage: '3.5' }),
    ],
    [
      w('w1', ['bat', '+'], ['b2', '2'], RED),
      w('w2', ['b2', '1'], ['b1', '2']),
      w('w3', ['b1', '1'], ['bat', NEG], BLACK),
    ],
  ),

  basic(
    'bc-parallel-bulbs',
    'Two Bulbs in Parallel',
    'Each bulb gets the full 3 V of the battery on its own branch, so both glow at full brightness. The battery supplies twice the current.',
    [
      part('cell-pack', 'bat', 120, 320, { cells: '2' }),
      part('bulb', 'b1', 120, 60, { ratedVoltage: '3.5' }),
      part('bulb', 'b2', 320, 60, { ratedVoltage: '3.5' }),
    ],
    [
      w('w1', ['bat', '+'], ['b1', '2'], RED),
      w('w2', ['bat', '+'], ['b2', '2'], RED),
      w('w3', ['b1', '1'], ['bat', NEG], BLACK),
      w('w4', ['b2', '1'], ['bat', NEG], BLACK),
    ],
  ),

  basic(
    'bc-ammeter',
    'Measuring Current with an Ammeter',
    'An ammeter is connected IN SERIES so the current has to flow through it. Close the switch and read the current through the bulb.',
    [
      part('cell-pack', 'bat', 100, 300, { cells: '2' }),
      part('switch-spst', 'sw', 90, 100, { value: 1 }),
      ammeter('am', 220, 80),
      part('bulb', 'bulb', 420, 180, { ratedVoltage: '3.5' }),
    ],
    [
      w('w1', ['bat', '+'], ['sw', '1'], RED),
      w('w2', ['sw', '2'], ['am', 'A+'], RED),
      w('w3', ['am', 'A-'], ['bulb', '1']),
      w('w4', ['bulb', '2'], ['bat', NEG], BLACK),
    ],
  ),

  basic(
    'bc-voltmeter',
    'Measuring Voltage with a Voltmeter',
    'A voltmeter is connected IN PARALLEL, across the part you are measuring. Here it reads the voltage across the bulb, a little less than the battery because of its internal resistance.',
    [
      part('cell-pack', 'bat', 100, 300, { cells: '2' }),
      part('bulb', 'bulb', 140, 80, { ratedVoltage: '3.5' }),
      voltmeter('vm', 360, 80),
    ],
    [
      w('w1', ['bat', '+'], ['bulb', '2'], RED),
      w('w2', ['bulb', '1'], ['bat', NEG], BLACK),
      w('w3', ['bulb', '2'], ['vm', 'V+'], RED),
      w('w4', ['bulb', '1'], ['vm', 'V-'], BLACK),
    ],
  ),

  basic(
    'bc-cells-series-parallel',
    'Cells in Series vs Parallel',
    'Left: two cells in series add up to 3 V and the bulb is bright. Right: two cells in parallel still give 1.5 V (but last twice as long), so the same bulb is dim.',
    [
      part('cell-aa', 's1', 60, 300),
      part('cell-aa', 's2', 160, 300),
      part('bulb', 'bs', 110, 80, { ratedVoltage: '3.5' }),
      voltmeter('vs', 60, 400),
      part('cell-aa', 'p1', 420, 280),
      part('cell-aa', 'p2', 420, 340),
      part('bulb', 'bp', 440, 80, { ratedVoltage: '3.5' }),
      voltmeter('vp', 600, 300),
    ],
    [
      w('s-w1', ['s1', '+'], ['s2', NEG], RED),
      w('s-w2', ['s2', '+'], ['bs', '2'], RED),
      w('s-w3', ['bs', '1'], ['s1', NEG], BLACK),
      w('s-w4', ['s2', '+'], ['vs', 'V+'], RED),
      w('s-w5', ['s1', NEG], ['vs', 'V-'], BLACK),
      w('p-w1', ['p1', '+'], ['p2', '+'], RED),
      w('p-w2', ['p1', NEG], ['p2', NEG], BLACK),
      w('p-w3', ['p1', '+'], ['bp', '2'], RED),
      w('p-w4', ['bp', '1'], ['p1', NEG], BLACK),
      w('p-w5', ['p2', '+'], ['vp', 'V+'], RED),
      w('p-w6', ['p2', NEG], ['vp', 'V-'], BLACK),
    ],
  ),

  basic(
    'bc-short-circuit',
    'Short Circuit Warning',
    'The closed switch connects the cell terminals together with almost no resistance: a short circuit. A huge current flows, the cell shows a warning and the bulb gets nothing. Open the switch to fix it.',
    [
      part('cell-d', 'cell', 120, 300),
      part('switch-spst', 'short', 140, 160, { value: 1 }),
      part('bulb', 'bulb', 360, 100, { ratedVoltage: '1.5' }),
    ],
    [
      w('w1', ['cell', '+'], ['bulb', '2'], RED),
      w('w2', ['bulb', '1'], ['cell', NEG], BLACK),
      w('w3', ['short', '1'], ['cell', NEG], BLACK),
      w('w4', ['short', '2'], ['cell', '+'], RED),
    ],
  ),

  basic(
    'bc-fuse',
    'Fuse Protection',
    'A 0.5 A fuse protects the circuit. Press and hold the red button to short the bulb: the current jumps far above 0.5 A and the fuse blows, breaking the circuit. Stop and Run again to fit a new fuse.',
    [
      part('cell-pack', 'bat', 100, 320, { cells: '2' }),
      part('fuse', 'fuse', 110, 120, { rating: '0.5' }),
      part('bulb', 'bulb', 330, 60, { ratedVoltage: '3.5' }),
      part('push-make', 'btn', 330, 220),
    ],
    [
      w('w1', ['bat', '+'], ['fuse', '1'], RED),
      w('w2', ['fuse', '2'], ['bulb', '1']),
      w('w3', ['bulb', '2'], ['bat', NEG], BLACK),
      w('w4', ['btn', '1'], ['bulb', '1']),
      w('w5', ['btn', '2'], ['bulb', '2'], BLACK),
    ],
    'intermediate',
  ),

  basic(
    'bc-rheostat-dimmer',
    'Rheostat Dimmer',
    'A rheostat (variable resistor) in series controls the current. Click it while running and move the slider: more resistance means less current and a dimmer bulb.',
    [
      part('cell-pack', 'bat', 100, 320, { cells: '2' }),
      part('rheostat', 'rh', 90, 110, { resistance: '50', position: '30' }),
      ammeter('am', 300, 220),
      part('bulb', 'bulb', 420, 60, { ratedVoltage: '3.5' }),
    ],
    [
      w('w1', ['bat', '+'], ['rh', 'A'], RED),
      w('w2', ['rh', 'W'], ['bulb', '2']),
      w('w3', ['bulb', '1'], ['am', 'A+']),
      w('w4', ['am', 'A-'], ['bat', NEG], BLACK),
    ],
    'intermediate',
  ),

  basic(
    'bc-motor-switch',
    'Motor and Knife Switch',
    'A small DC motor spins when the knife switch is closed. Swap the battery wires and it spins the other way.',
    [
      part('cell-pack', 'bat', 100, 320, { cells: '2' }),
      part('switch-knife', 'sw', 100, 120, { value: 1 }),
      part('dc-motor', 'motor', 340, 130),
    ],
    [
      w('w1', ['bat', '+'], ['sw', '1'], RED),
      w('w2', ['sw', '2'], ['motor', '1']),
      w('w3', ['motor', '2'], ['bat', NEG], BLACK),
    ],
  ),

  basic(
    'bc-staircase-switch',
    'Two-Way (Staircase) Switch',
    'Two two-way switches control one lamp from either end of a staircase. Flip either switch to change the lamp: on when both point the same way, off when they differ.',
    [
      part('cell-pack', 'bat', 220, 340, { cells: '4' }),
      part('switch-spdt', 'sw1', 80, 120),
      part('switch-spdt', 'sw2', 400, 120),
      part('bulb', 'bulb', 250, 200, { ratedVoltage: '6' }),
    ],
    [
      w('w1', ['bat', '+'], ['sw1', 'COM'], RED),
      w('w2', ['sw1', 'A'], ['sw2', 'A'], GREEN),
      w('w3', ['sw1', 'B'], ['sw2', 'B'], '#f9a825'),
      w('w4', ['sw2', 'COM'], ['bulb', '2']),
      w('w5', ['bulb', '1'], ['bat', NEG], BLACK),
    ],
    'intermediate',
  ),

  basic(
    'bc-doorbell-buzzer',
    'Push-Button Buzzer',
    'A push-to-make button and a buzzer: the buzzer sounds only while you hold the button down, like a doorbell.',
    [
      part('cell-pack', 'bat', 100, 300, { cells: '2' }),
      part('push-make', 'btn', 110, 120),
      part('buzzer-dc', 'bz', 340, 140),
    ],
    [
      w('w1', ['bat', '+'], ['btn', '1'], RED),
      w('w2', ['btn', '2'], ['bz', '+'], RED),
      w('w3', ['bz', NEG], ['bat', NEG], BLACK),
    ],
  ),

  basic(
    'bc-solar-motor',
    'Solar Cell and Motor',
    'A small solar panel powers a motor. Click the panel while running and change the light level: less light, less voltage, slower motor.',
    [
      part('solar-cell', 'pv', 100, 200, { light: 100 }),
      part('dc-motor', 'motor', 380, 120, { ratedVoltage: '2' }),
      voltmeter('vm', 380, 260),
    ],
    [
      w('w1', ['pv', '+'], ['motor', '1'], RED),
      w('w2', ['motor', '2'], ['pv', NEG], BLACK),
      w('w3', ['pv', '+'], ['vm', 'V+'], RED),
      w('w4', ['pv', NEG], ['vm', 'V-'], BLACK),
    ],
  ),

  basic(
    'bc-bench-supply-limit',
    'Power Supply Current Limit',
    'A bench power supply set to 6 V with a 0.2 A current limit. The 6 V bulb wants 0.5 A, so the supply limits the current (CC mode), its voltage drops and the bulb is dim. Raise the limit to light it fully.',
    [
      part('bench-supply', 'psu', 80, 140, { voltage: '6', currentLimit: '0.2' }),
      ammeter('am', 260, 300),
      part('bulb', 'bulb', 440, 120, { ratedVoltage: '6' }),
    ],
    [
      w('w1', ['psu', '+'], ['am', 'A+'], RED),
      w('w2', ['am', 'A-'], ['bulb', '1']),
      w('w3', ['bulb', '2'], ['psu', NEG], BLACK),
    ],
    'intermediate',
  ),
];
