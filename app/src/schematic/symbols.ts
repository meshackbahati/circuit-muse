/**
 * Schematic symbol geometry, shared by the in-app SVG view and the KiCad
 * `.kicad_sch` writer so both always draw the same thing.
 *
 * Coordinates are KiCad symbol coordinates: millimetres, Y axis pointing UP,
 * origin at the symbol anchor. A pin's (x, y) is its connection point (the
 * free end); `angle` is the direction from that point towards the body
 * (0 = right, 90 = up, 180 = left, 270 = down), exactly like KiCad.
 *
 * The primitive symbols (resistor, LED, ...) follow the shape and pin
 * numbering of the matching KiCad 8 standard-library symbols, so a part
 * placed as "Device:R" here keeps its pin numbers if the user later runs
 * "Update symbols from library" in KiCad.
 */

export type PinType =
  | 'passive'
  | 'input'
  | 'output'
  | 'bidirectional'
  | 'power_in'
  | 'power_out'
  | 'unspecified';

export type PinAngle = 0 | 90 | 180 | 270;

export interface SymPin {
  number: string;
  name: string;
  x: number;
  y: number;
  angle: PinAngle;
  length: number;
  type: PinType;
}

export type Fill = 'none' | 'outline' | 'background';

export type SymShape =
  | { kind: 'rect'; x1: number; y1: number; x2: number; y2: number; fill?: Fill; width?: number }
  | { kind: 'poly'; pts: Array<[number, number]>; fill?: Fill; width?: number }
  | { kind: 'circle'; cx: number; cy: number; r: number; fill?: Fill; width?: number };

export interface FieldPos {
  x: number;
  y: number;
  /** Text rotation in degrees (0 or 90). */
  angle: 0 | 90;
  justify?: 'left' | 'right';
  hide?: boolean;
}

export interface SymbolDef {
  /** Full KiCad lib id, e.g. "Device:R" or "CircuitMuse:arduino_uno". */
  libId: string;
  refPrefix: string;
  description: string;
  shapes: SymShape[];
  pins: SymPin[];
  showPinNames: boolean;
  showPinNumbers: boolean;
  /** KiCad `pin_names (offset N)`: 0 = names drawn along the pin. */
  pinNameOffset: number;
  power?: boolean;
  refField: FieldPos;
  valueField: FieldPos;
  /** Bounding box of body + pins in symbol coordinates (y up). */
  bbox: { x1: number; y1: number; x2: number; y2: number };
}

/**
 * Same drawing with pins renumbered (old number → new) and extra pins
 * added, e.g. to match a real package pinout. The library id changes to a
 * CircuitMuse one when the numbering no longer matches the KiCad library.
 */
export function adaptSymbol(
  sym: SymbolDef,
  renumber: Map<string, string>,
  extra: Array<{ number: string; name: string; role: 'VCC' | 'GND' }>,
): SymbolDef {
  const pins: SymPin[] = sym.pins.map((p) => ({ ...p, number: renumber.get(p.number) ?? p.number }));
  // Added supply pins keep the KiCad name (its library symbols carry them
  // in a power unit); only a renumbering makes the library id wrong.
  const changed = sym.pins.some((p) => (renumber.get(p.number) ?? p.number) !== p.number);
  const snap = (v: number) => Math.round(v / 2.54) * 2.54;
  const top = snap(sym.bbox.y2 + 2.54);
  const bottom = snap(sym.bbox.y1 - 2.54);
  const cx = snap((sym.bbox.x1 + sym.bbox.x2) / 2);
  let vcc = 0;
  let gnd = 0;
  for (const e of extra) {
    const i = e.role === 'VCC' ? vcc++ : gnd++;
    pins.push({
      number: e.number,
      name: e.name,
      x: cx + i * 2.54,
      y: e.role === 'VCC' ? top : bottom,
      angle: e.role === 'VCC' ? 270 : 90,
      length: 2.54,
      type: 'power_in',
    });
  }
  const libId =
    changed && !sym.libId.startsWith('CircuitMuse:')
      ? `CircuitMuse:${sym.libId.split(':')[1]}_pkg`
      : sym.libId;
  return { ...sym, libId, pins, bbox: computeBBox(sym.shapes, pins) };
}

/** Schematic grid. Pin ends are kept on multiples of this. */
export const GRID = 1.27;

function computeBBox(shapes: SymShape[], pins: SymPin[]): SymbolDef['bbox'] {
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  const add = (x: number, y: number) => {
    if (x < x1) x1 = x;
    if (x > x2) x2 = x;
    if (y < y1) y1 = y;
    if (y > y2) y2 = y;
  };
  for (const s of shapes) {
    if (s.kind === 'rect') {
      add(s.x1, s.y1);
      add(s.x2, s.y2);
    } else if (s.kind === 'poly') {
      for (const [x, y] of s.pts) add(x, y);
    } else {
      add(s.cx - s.r, s.cy - s.r);
      add(s.cx + s.r, s.cy + s.r);
    }
  }
  for (const p of pins) add(p.x, p.y);
  if (!Number.isFinite(x1)) return { x1: -2.54, y1: -2.54, x2: 2.54, y2: 2.54 };
  return { x1, y1, x2, y2 };
}

function def(d: Omit<SymbolDef, 'bbox'>): SymbolDef {
  return { ...d, bbox: computeBBox(d.shapes, d.pins) };
}

/** Body end of a pin (where it meets the symbol outline). */
export function pinInnerEnd(p: SymPin): [number, number] {
  switch (p.angle) {
    case 0:
      return [p.x + p.length, p.y];
    case 180:
      return [p.x - p.length, p.y];
    case 90:
      return [p.x, p.y + p.length];
    default:
      return [p.x, p.y - p.length];
  }
}

/** Direction pointing AWAY from the body at the pin's free end (angle). */
export function pinOutwardAngle(p: SymPin): PinAngle {
  return ((p.angle + 180) % 360) as PinAngle;
}

// ── Vertical two-pin parts (pins 1 top, 2 bottom) ────────────────────────

const VERT_REF: FieldPos = { x: 2.54, y: 1.27, angle: 0, justify: 'left' };
const VERT_VAL: FieldPos = { x: 2.54, y: -1.27, angle: 0, justify: 'left' };

function vertPins(len: number, names: [string, string] = ['~', '~'], half = 3.81): SymPin[] {
  return [
    { number: '1', name: names[0], x: 0, y: half, angle: 270, length: len, type: 'passive' },
    { number: '2', name: names[1], x: 0, y: -half, angle: 90, length: len, type: 'passive' },
  ];
}

export function resistorSymbol(): SymbolDef {
  return def({
    libId: 'Device:R',
    refPrefix: 'R',
    description: 'Resistor',
    shapes: [{ kind: 'rect', x1: -1.016, y1: -2.54, x2: 1.016, y2: 2.54, width: 0.254 }],
    pins: vertPins(1.27),
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 0,
    refField: VERT_REF,
    valueField: VERT_VAL,
  });
}

export function capacitorSymbol(): SymbolDef {
  return def({
    libId: 'Device:C',
    refPrefix: 'C',
    description: 'Unpolarized capacitor',
    shapes: [
      { kind: 'poly', pts: [[-2.032, -0.762], [2.032, -0.762]], width: 0.508 },
      { kind: 'poly', pts: [[-2.032, 0.762], [2.032, 0.762]], width: 0.508 },
    ],
    pins: vertPins(2.794),
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 0.254,
    refField: { x: 3.048, y: 1.27, angle: 0, justify: 'left' },
    valueField: { x: 3.048, y: -1.27, angle: 0, justify: 'left' },
  });
}

export function polarizedCapacitorSymbol(): SymbolDef {
  return def({
    libId: 'Device:C_Polarized',
    refPrefix: 'C',
    description: 'Polarized capacitor',
    shapes: [
      { kind: 'rect', x1: -2.286, y1: 0.508, x2: 2.286, y2: 1.016, width: 0.254 },
      { kind: 'rect', x1: -2.286, y1: -1.016, x2: 2.286, y2: -0.508, width: 0.254, fill: 'outline' },
      { kind: 'poly', pts: [[-1.778, 2.286], [-0.762, 2.286]], width: 0.2 },
      { kind: 'poly', pts: [[-1.27, 2.794], [-1.27, 1.778]], width: 0.2 },
    ],
    pins: [
      { number: '1', name: '+', x: 0, y: 3.81, angle: 270, length: 2.794, type: 'passive' },
      { number: '2', name: '-', x: 0, y: -3.81, angle: 90, length: 2.794, type: 'passive' },
    ],
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 0.254,
    refField: { x: 3.048, y: 1.27, angle: 0, justify: 'left' },
    valueField: { x: 3.048, y: -1.27, angle: 0, justify: 'left' },
  });
}

export function inductorSymbol(): SymbolDef {
  // Four half-circle bumps drawn as a polyline (no arcs needed).
  const pts: Array<[number, number]> = [];
  const r = 0.635;
  for (let i = 0; i < 4; i++) {
    const cy = 1.905 - i * 1.27;
    for (let k = 0; k <= 6; k++) {
      const a = Math.PI / 2 - (Math.PI * k) / 6;
      pts.push([+(r * Math.cos(a)).toFixed(4), +(cy + r * Math.sin(a)).toFixed(4)]);
    }
  }
  return def({
    libId: 'Device:L',
    refPrefix: 'L',
    description: 'Inductor',
    shapes: [{ kind: 'poly', pts, width: 0.254 }],
    pins: vertPins(1.27),
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 1.016,
    refField: VERT_REF,
    valueField: VERT_VAL,
  });
}

export function batterySymbol(): SymbolDef {
  return def({
    libId: 'Device:Battery',
    refPrefix: 'BT',
    description: 'Multiple-cell battery',
    shapes: [
      { kind: 'rect', x1: -2.286, y1: 1.778, x2: 2.286, y2: 1.524, fill: 'outline', width: 0 },
      { kind: 'rect', x1: -1.524, y1: 1.016, x2: 1.524, y2: 0.508, fill: 'outline', width: 0 },
      { kind: 'rect', x1: -2.286, y1: -0.508, x2: 2.286, y2: -0.762, fill: 'outline', width: 0 },
      { kind: 'rect', x1: -1.524, y1: -1.27, x2: 1.524, y2: -1.778, fill: 'outline', width: 0 },
      { kind: 'poly', pts: [[0, 1.778], [0, 2.54]], width: 0 },
      { kind: 'poly', pts: [[0, -1.778], [0, -2.54]], width: 0 },
      { kind: 'poly', pts: [[0.762, 3.048], [1.778, 3.048]], width: 0.254 },
      { kind: 'poly', pts: [[1.27, 3.556], [1.27, 2.54]], width: 0.254 },
    ],
    pins: [
      { number: '1', name: '+', x: 0, y: 5.08, angle: 270, length: 2.54, type: 'passive' },
      { number: '2', name: '-', x: 0, y: -5.08, angle: 90, length: 2.54, type: 'passive' },
    ],
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 0.762,
    refField: { x: 3.048, y: 1.27, angle: 0, justify: 'left' },
    valueField: { x: 3.048, y: -1.27, angle: 0, justify: 'left' },
  });
}

export function potentiometerSymbol(): SymbolDef {
  return def({
    libId: 'Device:R_Potentiometer',
    refPrefix: 'RV',
    description: 'Potentiometer',
    shapes: [
      { kind: 'rect', x1: -1.016, y1: -2.54, x2: 1.016, y2: 2.54, width: 0.254 },
      { kind: 'poly', pts: [[2.54, 0], [1.524, 0]], width: 0 },
      { kind: 'poly', pts: [[1.143, 0], [2.286, 0.508], [2.286, -0.508], [1.143, 0]], fill: 'outline', width: 0 },
    ],
    pins: [
      { number: '1', name: '1', x: 0, y: 3.81, angle: 270, length: 1.27, type: 'passive' },
      { number: '2', name: '2', x: 3.81, y: 0, angle: 180, length: 1.27, type: 'passive' },
      { number: '3', name: '3', x: 0, y: -3.81, angle: 90, length: 1.27, type: 'passive' },
    ],
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 1.016,
    refField: { x: -4.445, y: 1.27, angle: 0, justify: 'right' },
    valueField: { x: -4.445, y: -1.27, angle: 0, justify: 'right' },
  });
}

// ── Horizontal parts ──────────────────────────────────────────────────────

function diodeBody(extra: SymShape[], bar: Array<[number, number]>): SymShape[] {
  return [
    { kind: 'poly', pts: [[1.27, 0], [-1.27, 0]], width: 0 },
    { kind: 'poly', pts: bar, width: 0.254 },
    { kind: 'poly', pts: [[1.27, 1.27], [1.27, -1.27], [-1.27, 0], [1.27, 1.27]], width: 0.254 },
    ...extra,
  ];
}

const DIODE_PINS: SymPin[] = [
  { number: '1', name: 'K', x: -3.81, y: 0, angle: 0, length: 2.54, type: 'passive' },
  { number: '2', name: 'A', x: 3.81, y: 0, angle: 180, length: 2.54, type: 'passive' },
];

export function diodeSymbol(variant: 'D' | 'D_Zener' | 'D_Schottky' = 'D'): SymbolDef {
  let bar: Array<[number, number]> = [[-1.27, 1.27], [-1.27, -1.27]];
  if (variant === 'D_Zener') bar = [[-0.762, 1.27], [-1.27, 1.27], [-1.27, -1.27], [-1.778, -1.27]];
  if (variant === 'D_Schottky')
    bar = [[-0.635, 1.016], [-0.635, 1.27], [-1.27, 1.27], [-1.27, -1.27], [-1.905, -1.27], [-1.905, -1.016]];
  return def({
    libId: `Device:${variant}`,
    refPrefix: 'D',
    description: variant === 'D' ? 'Diode' : variant === 'D_Zener' ? 'Zener diode' : 'Schottky diode',
    shapes: diodeBody([], bar),
    pins: DIODE_PINS,
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 1.016,
    refField: { x: 0, y: 2.54, angle: 0 },
    valueField: { x: 0, y: -2.54, angle: 0 },
  });
}

export function ledSymbol(): SymbolDef {
  const arrows: SymShape[] = [
    { kind: 'poly', pts: [[-3.048, -0.762], [-4.572, -2.286], [-3.81, -2.286], [-4.572, -2.286], [-4.572, -1.524]], width: 0 },
    { kind: 'poly', pts: [[-1.778, -0.762], [-3.302, -2.286], [-2.54, -2.286], [-3.302, -2.286], [-3.302, -1.524]], width: 0 },
  ];
  return def({
    libId: 'Device:LED',
    refPrefix: 'D',
    description: 'Light emitting diode',
    shapes: diodeBody(arrows, [[-1.27, -1.27], [-1.27, 1.27]]),
    pins: DIODE_PINS,
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 1.016,
    refField: { x: 0, y: 2.54, angle: 0 },
    valueField: { x: 0, y: -3.81, angle: 0 },
  });
}

export function pushButtonSymbol(): SymbolDef {
  return def({
    libId: 'Switch:SW_Push',
    refPrefix: 'SW',
    description: 'Push button switch, normally open',
    shapes: [
      { kind: 'circle', cx: -2.032, cy: 0, r: 0.508, width: 0 },
      { kind: 'circle', cx: 2.032, cy: 0, r: 0.508, width: 0 },
      { kind: 'poly', pts: [[0, 1.27], [0, 3.048]], width: 0 },
      { kind: 'poly', pts: [[2.54, 1.27], [-2.54, 1.27]], width: 0 },
    ],
    pins: [
      { number: '1', name: '1', x: -5.08, y: 0, angle: 0, length: 2.54, type: 'passive' },
      { number: '2', name: '2', x: 5.08, y: 0, angle: 180, length: 2.54, type: 'passive' },
    ],
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 1.016,
    refField: { x: 0, y: 5.08, angle: 0 },
    valueField: { x: 0, y: -2.54, angle: 0 },
  });
}

export function spdtSymbol(): SymbolDef {
  return def({
    libId: 'Switch:SW_SPDT',
    refPrefix: 'SW',
    description: 'Switch, single pole double throw',
    shapes: [
      { kind: 'circle', cx: -2.032, cy: 0, r: 0.508, width: 0 },
      { kind: 'circle', cx: 2.032, cy: 2.54, r: 0.508, width: 0 },
      { kind: 'circle', cx: 2.032, cy: -2.54, r: 0.508, width: 0 },
      { kind: 'poly', pts: [[-1.524, 0.254], [1.524, 2.286]], width: 0 },
    ],
    pins: [
      { number: '1', name: 'A', x: 5.08, y: 2.54, angle: 180, length: 2.54, type: 'passive' },
      { number: '2', name: 'B', x: -5.08, y: 0, angle: 0, length: 2.54, type: 'passive' },
      { number: '3', name: 'C', x: 5.08, y: -2.54, angle: 180, length: 2.54, type: 'passive' },
    ],
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 0,
    refField: { x: 0, y: 5.08, angle: 0 },
    valueField: { x: 0, y: -5.08, angle: 0 },
  });
}

/** `order` is the package pin order, pad 1 first (e.g. 'EBC' for a TO-92
 *  2N2222), matching KiCad's Device:Q_NPN_<order> symbols. */
export function bjtSymbol(pnp: boolean, order = 'BCE'): SymbolDef {
  const num = (l: string) => String(order.indexOf(l) + 1);
  const arrow: SymShape = pnp
    ? { kind: 'poly', pts: [[1.524, -2.286], [1.016, -1.27], [2.032, -1.778], [1.524, -2.286]], fill: 'outline', width: 0 }
    : { kind: 'poly', pts: [[1.651, -1.651], [2.159, -2.159], [1.651, -2.159], [1.651, -1.651]], fill: 'outline', width: 0 };
  return def({
    libId: `Device:Q_${pnp ? 'PNP' : 'NPN'}_${order}`,
    refPrefix: 'Q',
    description: `${pnp ? 'PNP' : 'NPN'} transistor, pins ${order.split('').join('/')}`,
    shapes: [
      { kind: 'circle', cx: 1.27, cy: 0, r: 2.8194, width: 0.254 },
      { kind: 'poly', pts: [[0.635, 1.905], [0.635, -1.905]], width: 0.508 },
      { kind: 'poly', pts: [[0.635, 0.635], [2.54, 2.54]], width: 0 },
      { kind: 'poly', pts: [[0.635, -0.635], [2.54, -2.54]], width: 0 },
      arrow,
    ],
    pins: [
      { number: num('B'), name: 'B', x: -5.08, y: 0, angle: 0, length: 5.715, type: 'input' },
      { number: num('C'), name: 'C', x: 2.54, y: 5.08, angle: 270, length: 2.54, type: 'passive' },
      { number: num('E'), name: 'E', x: 2.54, y: -5.08, angle: 90, length: 2.54, type: 'passive' },
    ],
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 0,
    refField: { x: 5.08, y: 1.27, angle: 0, justify: 'left' },
    valueField: { x: 5.08, y: -1.27, angle: 0, justify: 'left' },
  });
}

/** `order` is the package pin order, pad 1 first ('GDS' for TO-220
 *  power MOSFETs, 'SGD' for a TO-92 2N7000). */
export function mosfetSymbol(pmos: boolean, order = 'GDS'): SymbolDef {
  const num = (l: string) => String(order.indexOf(l) + 1);
  const arrow: SymShape = pmos
    ? { kind: 'poly', pts: [[2.286, 0], [1.27, 0.381], [1.27, -0.381], [2.286, 0]], fill: 'outline', width: 0 }
    : { kind: 'poly', pts: [[0.762, 0], [1.778, 0.381], [1.778, -0.381], [0.762, 0]], fill: 'outline', width: 0 };
  return def({
    libId: `Device:Q_${pmos ? 'PMOS' : 'NMOS'}_${order}`,
    refPrefix: 'Q',
    description: `${pmos ? 'P' : 'N'}-MOSFET transistor, pins ${order.split('').join('/')}`,
    shapes: [
      { kind: 'circle', cx: 1.651, cy: 0, r: 2.794, width: 0.254 },
      { kind: 'poly', pts: [[0.254, 1.905], [0.254, -1.905]], width: 0.254 },
      { kind: 'poly', pts: [[0.762, 2.286], [0.762, 1.27]], width: 0.254 },
      { kind: 'poly', pts: [[0.762, 0.508], [0.762, -0.508]], width: 0.254 },
      { kind: 'poly', pts: [[0.762, -1.27], [0.762, -2.286]], width: 0.254 },
      { kind: 'poly', pts: [[0.762, 1.778], [2.54, 1.778], [2.54, 2.54]], width: 0 },
      { kind: 'poly', pts: [[0.762, -1.778], [2.54, -1.778], [2.54, -2.54]], width: 0 },
      { kind: 'poly', pts: [[0.762, 0], [2.54, 0], [2.54, -1.778]], width: 0 },
      arrow,
    ],
    pins: [
      { number: num('G'), name: 'G', x: -5.08, y: 0, angle: 0, length: 5.334, type: 'input' },
      { number: num('D'), name: 'D', x: 2.54, y: 5.08, angle: 270, length: 2.54, type: 'passive' },
      { number: num('S'), name: 'S', x: 2.54, y: -5.08, angle: 90, length: 2.54, type: 'passive' },
    ],
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 0,
    refField: { x: 5.08, y: 1.27, angle: 0, justify: 'left' },
    valueField: { x: 5.08, y: -1.27, angle: 0, justify: 'left' },
  });
}

// ── Common parts: sensors, actuators, analog ICs, logic ──────────────────
//
// Pin numbers follow the real package (and the matching KiCad library
// symbol) when the lib id names a KiCad symbol; symbols under
// "CircuitMuse:" number their pins in the in-app element's pin order.
// Only the pins the in-app element has are drawn (op-amp and gate supply
// pins are implicit in the simulator), so every unit is a single unit.

const r4 = (v: number) => +v.toFixed(4);

/** Polyline points on a circular arc, angles in degrees (y up). */
function arcPts(cx: number, cy: number, r: number, a0: number, a1: number, steps = 12): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  for (let k = 0; k <= steps; k++) {
    const a = ((a0 + ((a1 - a0) * k) / steps) * Math.PI) / 180;
    pts.push([r4(cx + r * Math.cos(a)), r4(cy + r * Math.sin(a))]);
  }
  return pts;
}

/** Quadratic Bézier sampled as a polyline. */
function quadPts(p0: [number, number], p1: [number, number], p2: [number, number], steps = 10): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  for (let k = 0; k <= steps; k++) {
    const t = k / steps;
    const u = 1 - t;
    pts.push([r4(u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0]), r4(u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1])]);
  }
  return pts;
}

/** Small "light" arrow pointing from (x0,y0) to (x1,y1) (open head). */
function lightArrow(x0: number, y0: number, x1: number, y1: number): SymShape[] {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const l = Math.hypot(dx, dy) || 1;
  const ux = dx / l;
  const uy = dy / l;
  const h = 0.508;
  const bx = x1 - ux * h;
  const by = y1 - uy * h;
  const px = -uy * h * 0.6;
  const py = ux * h * 0.6;
  return [
    { kind: 'poly', pts: [[r4(x0), r4(y0)], [r4(x1), r4(y1)]], width: 0 },
    { kind: 'poly', pts: [[r4(bx + px), r4(by + py)], [r4(x1), r4(y1)], [r4(bx - px), r4(by - py)]], width: 0 },
  ];
}

/** Vertical resistor glyph (body only), centred at (cx, cy). */
function resistorGlyph(cx: number, cy: number): SymShape {
  return { kind: 'rect', x1: r4(cx - 0.635), y1: r4(cy - 1.778), x2: r4(cx + 0.635), y2: r4(cy + 1.778), width: 0.254 };
}

export function photodiodeSymbol(): SymbolDef {
  return def({
    libId: 'Device:D_Photo',
    refPrefix: 'D',
    description: 'Photodiode',
    shapes: diodeBody(
      [...lightArrow(2.54, 3.302, 0.762, 1.524), ...lightArrow(3.556, 2.286, 1.778, 0.508)],
      [[-1.27, 1.27], [-1.27, -1.27]],
    ),
    pins: DIODE_PINS,
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 1.016,
    refField: { x: 0, y: -2.54, angle: 0 },
    valueField: { x: 0, y: -5.08, angle: 0 },
  });
}

/** Common-cathode RGB LED (in-app pin order R, COM, G, B). */
export function rgbLedSymbol(): SymbolDef {
  const shapes: SymShape[] = [{ kind: 'rect', x1: -3.81, y1: -3.81, x2: 3.81, y2: 3.81, width: 0.254, fill: 'background' }];
  for (const y of [2.54, 0, -2.54]) {
    shapes.push(
      { kind: 'poly', pts: [[1.27, y + 0.889], [1.27, y - 0.889], [-0.508, y], [1.27, y + 0.889]], width: 0.1524, fill: 'outline' },
      { kind: 'poly', pts: [[-0.508, y + 0.889], [-0.508, y - 0.889]], width: 0.1524 },
      { kind: 'poly', pts: [[1.27, y], [3.81, y]], width: 0 },
      { kind: 'poly', pts: [[-0.508, y], [-2.54, y]], width: 0 },
    );
  }
  shapes.push(
    { kind: 'poly', pts: [[-2.54, 2.54], [-2.54, -2.54]], width: 0 },
    { kind: 'poly', pts: [[-2.54, 0], [-3.81, 0]], width: 0 },
  );
  return def({
    libId: 'Device:LED_RKGB',
    refPrefix: 'D',
    description: 'RGB LED, common cathode (R, K, G, B)',
    shapes,
    pins: [
      { number: '1', name: 'R', x: 6.35, y: 2.54, angle: 180, length: 2.54, type: 'passive' },
      { number: '2', name: 'COM', x: -6.35, y: 0, angle: 0, length: 2.54, type: 'passive' },
      { number: '3', name: 'G', x: 6.35, y: 0, angle: 180, length: 2.54, type: 'passive' },
      { number: '4', name: 'B', x: 6.35, y: -2.54, angle: 180, length: 2.54, type: 'passive' },
    ],
    showPinNames: false,
    showPinNumbers: true,
    pinNameOffset: 0,
    refField: { x: -3.81, y: 5.08, angle: 0, justify: 'left' },
    valueField: { x: -3.81, y: -5.08, angle: 0, justify: 'left' },
  });
}

export function buzzerSymbol(): SymbolDef {
  return def({
    libId: 'Device:Buzzer',
    refPrefix: 'BZ',
    description: 'Buzzer, polarized',
    shapes: [
      { kind: 'rect', x1: -2.54, y1: -3.81, x2: 0, y2: 3.81, width: 0.254, fill: 'background' },
      { kind: 'poly', pts: arcPts(0, 0, 3.81, 90, -90), width: 0.254 },
      { kind: 'poly', pts: [[-1.778, 2.54], [-0.762, 2.54]], width: 0 },
      { kind: 'poly', pts: [[-1.27, 3.048], [-1.27, 2.032]], width: 0 },
    ],
    pins: [
      { number: '1', name: '-', x: -5.08, y: -2.54, angle: 0, length: 2.54, type: 'passive' },
      { number: '2', name: '+', x: -5.08, y: 2.54, angle: 0, length: 2.54, type: 'passive' },
    ],
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 0.254,
    refField: { x: 5.08, y: 1.27, angle: 0, justify: 'left' },
    valueField: { x: 5.08, y: -1.27, angle: 0, justify: 'left' },
  });
}

/** SPDT relay: coil (COIL+, COIL-) and a changeover contact (NO, COM, NC). */
export function relaySymbol(): SymbolDef {
  return def({
    libId: 'CircuitMuse:Relay_SPDT',
    refPrefix: 'K',
    description: 'Relay, SPDT (coil, NO, COM, NC)',
    shapes: [
      { kind: 'rect', x1: -6.35, y1: -6.35, x2: 7.62, y2: 6.35, width: 0.254, fill: 'background' },
      { kind: 'rect', x1: -5.715, y1: -1.524, x2: -1.905, y2: 1.524, width: 0.254 },
      { kind: 'poly', pts: [[-5.715, -1.524], [-1.905, 1.524]], width: 0 },
      { kind: 'poly', pts: [[-3.81, 1.524], [-3.81, 3.81]], width: 0 },
      { kind: 'poly', pts: [[-3.81, -1.524], [-3.81, -3.81]], width: 0 },
      // Contacts: NC at x=1.27 (touching the lever), NO at x=6.35.
      { kind: 'poly', pts: [[1.27, 3.81], [1.27, 1.524]], width: 0 },
      { kind: 'poly', pts: [[6.35, 3.81], [6.35, 1.524], [5.588, 1.524]], width: 0 },
      { kind: 'poly', pts: [[3.81, -3.81], [3.81, -2.54], [1.27, 1.524]], width: 0.254 },
      { kind: 'circle', cx: 3.81, cy: -2.54, r: 0.254, width: 0, fill: 'outline' },
      // Mechanical link coil → lever.
      { kind: 'poly', pts: [[-1.905, 0], [-1.016, 0]], width: 0 },
      { kind: 'poly', pts: [[-0.508, 0], [0.381, 0]], width: 0 },
      { kind: 'poly', pts: [[0.889, 0], [2.159, 0]], width: 0 },
    ],
    pins: [
      { number: '1', name: 'COIL+', x: -3.81, y: 8.89, angle: 270, length: 5.08, type: 'passive' },
      { number: '2', name: 'COIL-', x: -3.81, y: -8.89, angle: 90, length: 5.08, type: 'passive' },
      { number: '3', name: 'NO', x: 6.35, y: 8.89, angle: 270, length: 5.08, type: 'passive' },
      { number: '4', name: 'COM', x: 3.81, y: -8.89, angle: 90, length: 5.08, type: 'passive' },
      { number: '5', name: 'NC', x: 1.27, y: 8.89, angle: 270, length: 5.08, type: 'passive' },
    ],
    showPinNames: false,
    showPinNumbers: true,
    pinNameOffset: 0,
    refField: { x: 8.89, y: 1.27, angle: 0, justify: 'left' },
    valueField: { x: 8.89, y: -1.27, angle: 0, justify: 'left' },
  });
}

/** Three/four-pin sensor or switch module: a box with the sensing element
 *  drawn inside, VCC on top, GND at the bottom, outputs on the right. */
function moduleSymbol(
  libId: string,
  refPrefix: string,
  description: string,
  glyph: SymShape[],
  pins: Array<{ number: string; name: string; side: 'top' | 'bottom' | 'right'; y?: number }>,
): SymbolDef {
  return def({
    libId,
    refPrefix,
    description,
    shapes: [{ kind: 'rect', x1: -5.08, y1: -5.08, x2: 5.08, y2: 5.08, width: 0.254, fill: 'background' }, ...glyph],
    pins: pins.map((p): SymPin => {
      if (p.side === 'top') return { number: p.number, name: p.name, x: 0, y: 7.62, angle: 270, length: 2.54, type: 'passive' };
      if (p.side === 'bottom') return { number: p.number, name: p.name, x: 0, y: -7.62, angle: 90, length: 2.54, type: 'passive' };
      return { number: p.number, name: p.name, x: 7.62, y: p.y ?? 0, angle: 180, length: 2.54, type: 'passive' };
    }),
    showPinNames: true,
    showPinNumbers: false,
    pinNameOffset: 0.762,
    refField: { x: -5.08, y: 8.89, angle: 0, justify: 'left' },
    valueField: { x: -5.08, y: -8.89, angle: 0, justify: 'left' },
  });
}

/** Photoresistor (LDR) breakout: VCC, GND, DO, AO. */
export function ldrModuleSymbol(): SymbolDef {
  return moduleSymbol(
    'CircuitMuse:LDR_Module',
    'U',
    'Photoresistor (LDR) sensor module',
    [resistorGlyph(-2.54, 0), ...lightArrow(-0.254, 2.794, -1.524, 1.524), ...lightArrow(0.508, 2.032, -0.762, 0.762)],
    [
      { number: '1', name: 'VCC', side: 'top' },
      { number: '2', name: 'GND', side: 'bottom' },
      { number: '3', name: 'DO', side: 'right', y: -2.54 },
      { number: '4', name: 'AO', side: 'right', y: 2.54 },
    ],
  );
}

/** NTC thermistor breakout: GND, VCC, OUT. */
export function ntcModuleSymbol(): SymbolDef {
  return moduleSymbol(
    'CircuitMuse:NTC_Module',
    'U',
    'NTC thermistor temperature sensor module',
    [
      resistorGlyph(-2.54, 0),
      { kind: 'poly', pts: [[-4.064, -2.032], [-3.556, -2.032], [-1.016, 2.032]], width: 0 },
    ],
    [
      { number: '1', name: 'GND', side: 'bottom' },
      { number: '2', name: 'VCC', side: 'top' },
      { number: '3', name: 'OUT', side: 'right' },
    ],
  );
}

/** Tilt (ball) switch breakout: GND, VCC, OUT. */
export function tiltModuleSymbol(): SymbolDef {
  return moduleSymbol(
    'CircuitMuse:Tilt_Switch_Module',
    'SW',
    'Tilt switch module',
    [
      { kind: 'circle', cx: -2.54, cy: 1.778, r: 0.381, width: 0 },
      { kind: 'circle', cx: -2.54, cy: -1.778, r: 0.381, width: 0 },
      { kind: 'poly', pts: [[-2.794, -1.397], [-1.27, 1.524]], width: 0 },
      { kind: 'circle', cx: -1.016, cy: 0, r: 0.508, width: 0, fill: 'outline' },
    ],
    [
      { number: '1', name: 'GND', side: 'bottom' },
      { number: '2', name: 'VCC', side: 'top' },
      { number: '3', name: 'OUT', side: 'right' },
    ],
  );
}

/** Op-amp triangle. `numbers` = pin numbers for [IN+, IN-, OUT]. */
export function opampSymbol(libId: string, description: string, numbers: [string, string, string]): SymbolDef {
  return def({
    libId,
    refPrefix: 'U',
    description,
    shapes: [{ kind: 'poly', pts: [[-5.08, 5.08], [5.08, 0], [-5.08, -5.08], [-5.08, 5.08]], width: 0.254, fill: 'background' }],
    pins: [
      { number: numbers[0], name: 'IN+', x: -7.62, y: 2.54, angle: 0, length: 2.54, type: 'input' },
      { number: numbers[1], name: 'IN-', x: -7.62, y: -2.54, angle: 0, length: 2.54, type: 'input' },
      { number: numbers[2], name: 'OUT', x: 7.62, y: 0, angle: 180, length: 2.54, type: 'output' },
    ],
    showPinNames: true,
    showPinNumbers: true,
    pinNameOffset: 0.508,
    refField: { x: 0, y: 6.35, angle: 0, justify: 'left' },
    valueField: { x: 0, y: -6.35, angle: 0, justify: 'left' },
  });
}

/** Three-terminal linear regulator. `pins` = [name, number] for VIN, middle (GND/ADJ), VOUT. */
export function regulatorSymbol(
  libId: string,
  description: string,
  pins: { vin: string; mid: string; vout: string },
  midName: 'GND' | 'ADJ',
): SymbolDef {
  return def({
    libId,
    refPrefix: 'U',
    description,
    shapes: [{ kind: 'rect', x1: -5.08, y1: -2.54, x2: 5.08, y2: 2.54, width: 0.254, fill: 'background' }],
    pins: [
      { number: pins.vin, name: 'VIN', x: -7.62, y: 0, angle: 0, length: 2.54, type: 'passive' },
      { number: pins.mid, name: midName, x: 0, y: -5.08, angle: 90, length: 2.54, type: 'passive' },
      { number: pins.vout, name: 'VOUT', x: 7.62, y: 0, angle: 180, length: 2.54, type: 'passive' },
    ],
    showPinNames: true,
    showPinNumbers: true,
    pinNameOffset: 0.254,
    refField: { x: -5.08, y: 3.81, angle: 0, justify: 'left' },
    valueField: { x: 0, y: 3.81, angle: 0, justify: 'left' },
  });
}

/** Optocoupler: LED (AN, CAT) + NPN phototransistor (COL, EMIT). */
export function optoSymbol(libId: string, description: string, n: { an: string; cat: string; col: string; emit: string }): SymbolDef {
  return def({
    libId,
    refPrefix: 'U',
    description,
    shapes: [
      { kind: 'rect', x1: -5.08, y1: -5.08, x2: 5.08, y2: 5.08, width: 0.254, fill: 'background' },
      // LED, anode on top.
      { kind: 'poly', pts: [[-5.08, 2.54], [-3.175, 2.54], [-3.175, 0.635]], width: 0 },
      { kind: 'poly', pts: [[-3.81, 0.635], [-2.54, 0.635], [-3.175, -0.635], [-3.81, 0.635]], width: 0.254, fill: 'outline' },
      { kind: 'poly', pts: [[-3.81, -0.635], [-2.54, -0.635]], width: 0.254 },
      { kind: 'poly', pts: [[-3.175, -0.635], [-3.175, -2.54], [-5.08, -2.54]], width: 0 },
      ...lightArrow(-2.032, 0.508, -0.254, 0.508),
      ...lightArrow(-2.032, -0.508, -0.254, -0.508),
      // Phototransistor.
      { kind: 'poly', pts: [[1.27, 1.778], [1.27, -1.778]], width: 0.508 },
      { kind: 'poly', pts: [[1.27, 0.635], [3.81, 2.54], [5.08, 2.54]], width: 0 },
      { kind: 'poly', pts: [[1.27, -0.635], [3.81, -2.54], [5.08, -2.54]], width: 0 },
      { kind: 'poly', pts: [[3.302, -2.413], [3.81, -2.54], [3.556, -1.905], [3.302, -2.413]], width: 0, fill: 'outline' },
    ],
    pins: [
      { number: n.an, name: 'AN', x: -7.62, y: 2.54, angle: 0, length: 2.54, type: 'passive' },
      { number: n.cat, name: 'CAT', x: -7.62, y: -2.54, angle: 0, length: 2.54, type: 'passive' },
      { number: n.col, name: 'COL', x: 7.62, y: 2.54, angle: 180, length: 2.54, type: 'passive' },
      { number: n.emit, name: 'EMIT', x: 7.62, y: -2.54, angle: 180, length: 2.54, type: 'passive' },
    ],
    showPinNames: false,
    showPinNumbers: true,
    pinNameOffset: 0,
    refField: { x: -5.08, y: 6.35, angle: 0, justify: 'left' },
    valueField: { x: -5.08, y: -6.35, angle: 0, justify: 'left' },
  });
}

// ── Logic gates ──────────────────────────────────────────────────────────

export type GateKind = 'AND' | 'NAND' | 'OR' | 'NOR' | 'XOR' | 'XNOR' | 'NOT';

/** Distinctive-shape gate with `inputs` inputs (A, B, C, D) and output Y.
 *  Pins are numbered in the in-app element order (inputs, then Y). */
export function gateSymbol(kind: GateKind, inputs: number): SymbolDef {
  const n = kind === 'NOT' ? 1 : Math.max(2, Math.min(4, inputs));
  const invert = kind === 'NAND' || kind === 'NOR' || kind === 'XNOR' || kind === 'NOT';
  const orLike = kind === 'OR' || kind === 'NOR' || kind === 'XOR' || kind === 'XNOR';
  const xor = kind === 'XOR' || kind === 'XNOR';
  const h = kind === 'NOT' ? 3.175 : n <= 2 ? 3.81 : 5.08;
  const left = -5.08;
  const tip = 3.81;
  const back = 1.27; // OR back-curve depth
  const backX = (y: number) => left + back * (1 - (y / h) ** 2);
  const shapes: SymShape[] = [];
  if (kind === 'NOT') {
    shapes.push({ kind: 'poly', pts: [[left, h], [tip, 0], [left, -h], [left, h]], width: 0.254, fill: 'background' });
  } else if (orLike) {
    const backPts: Array<[number, number]> = [];
    for (let k = 0; k <= 12; k++) {
      const y = -h + (2 * h * k) / 12;
      backPts.push([r4(backX(y)), r4(y)]);
    }
    const top = quadPts([left, h], [0, h], [tip, 0]);
    const bottom = quadPts([tip, 0], [0, -h], [left, -h]);
    shapes.push({ kind: 'poly', pts: [...top, ...bottom.slice(1), ...backPts.slice(1)], width: 0.254, fill: 'background' });
    if (xor) shapes.push({ kind: 'poly', pts: backPts.map(([x, y]) => [r4(x - 1.016), y]), width: 0.254 });
  } else {
    const xs = tip - h;
    shapes.push({
      kind: 'poly',
      pts: [[left, -h], [left, h], [r4(xs), h], ...arcPts(xs, 0, h, 90, -90, 16).slice(1), [left, -h]],
      width: 0.254,
      fill: 'background',
    });
  }
  if (invert) shapes.push({ kind: 'circle', cx: tip + 0.635, cy: 0, r: 0.635, width: 0.254 });

  const names = ['A', 'B', 'C', 'D'];
  const pins: SymPin[] = [];
  for (let i = 0; i < n; i++) {
    const y = r4((n - 1) * 1.27 - i * 2.54);
    const inner = kind === 'NOT' ? left : orLike ? backX(y) - (xor ? 1.016 : 0) : left;
    pins.push({ number: String(i + 1), name: names[i], x: -7.62, y, angle: 0, length: r4(inner + 7.62), type: 'input' });
  }
  pins.push({
    number: String(n + 1),
    name: 'Y',
    x: 7.62,
    y: 0,
    angle: 180,
    length: invert ? 2.54 : 3.81,
    type: 'output',
  });
  const libName = kind === 'NOT' ? 'NOT' : `${kind}${n}`;
  return def({
    libId: `CircuitMuse:${libName}`,
    refPrefix: 'U',
    description: kind === 'NOT' ? 'Logic inverter (NOT gate)' : `${n}-input ${kind} gate`,
    shapes,
    pins,
    showPinNames: false,
    showPinNumbers: true,
    pinNameOffset: 0,
    refField: { x: -5.08, y: h + 1.27, angle: 0, justify: 'left' },
    valueField: { x: -5.08, y: -h - 1.27, angle: 0, justify: 'left' },
  });
}

/** Flip-flop box with a clock wedge on CLK. Pins as [number, name, side]. */
export function flipFlopSymbol(
  libId: string,
  description: string,
  pins: Array<{ number: string; name: string; side: 'left' | 'right' }>,
): SymbolDef {
  const left = pins.filter((p) => p.side === 'left');
  const right = pins.filter((p) => p.side === 'right');
  const rows = Math.max(left.length, right.length);
  const top = r4((rows - 1) * 1.27);
  const halfW = 5.08;
  const shapes: SymShape[] = [
    { kind: 'rect', x1: -halfW, y1: r4(top - rows * 2.54), x2: halfW, y2: r4(top + 2.54), width: 0.254, fill: 'background' },
  ];
  const symPins: SymPin[] = [];
  left.forEach((p, i) => {
    const y = r4(top - i * 2.54);
    symPins.push({ number: p.number, name: p.name, x: -7.62, y, angle: 0, length: 2.54, type: 'input' });
    if (p.name === 'CLK') {
      shapes.push({ kind: 'poly', pts: [[-halfW, y + 0.635], [-halfW + 1.016, y], [-halfW, y - 0.635]], width: 0 });
    }
  });
  right.forEach((p, i) => {
    symPins.push({ number: p.number, name: p.name, x: 7.62, y: r4(top - i * 2.54), angle: 180, length: 2.54, type: 'output' });
  });
  return def({
    libId,
    refPrefix: 'U',
    description,
    shapes,
    pins: symPins,
    showPinNames: true,
    showPinNumbers: true,
    pinNameOffset: 1.27,
    refField: { x: -halfW, y: r4(top + 3.81), angle: 0, justify: 'left' },
    valueField: { x: -halfW, y: r4(top - rows * 2.54 - 1.27), angle: 0, justify: 'left' },
  });
}

/** DIP logic IC drawn as one box: inputs left, outputs right, VCC on top,
 *  GND at the bottom. `rows` places left/right pins per row (null = gap). */
export function logicIcSymbol(
  libId: string,
  description: string,
  rows: Array<{ left: [string, string] | null; right: [string, string] | null }>,
  vcc: string,
  gnd: string,
): SymbolDef {
  const n = rows.length;
  const top = r4(Math.ceil((n - 1) / 2) * 2.54);
  const bodyTop = r4(top + 2.54);
  const bodyBottom = r4(top - n * 2.54);
  const halfW = 5.08;
  const pins: SymPin[] = [];
  rows.forEach((r, i) => {
    const y = r4(top - i * 2.54);
    if (r.left) pins.push({ number: r.left[0], name: r.left[1], x: -7.62, y, angle: 0, length: 2.54, type: 'input' });
    if (r.right) pins.push({ number: r.right[0], name: r.right[1], x: 7.62, y, angle: 180, length: 2.54, type: 'output' });
  });
  pins.push(
    { number: vcc, name: 'VCC', x: 0, y: r4(bodyTop + 2.54), angle: 270, length: 2.54, type: 'passive' },
    { number: gnd, name: 'GND', x: 0, y: r4(bodyBottom - 2.54), angle: 90, length: 2.54, type: 'passive' },
  );
  return def({
    libId,
    refPrefix: 'U',
    description,
    shapes: [{ kind: 'rect', x1: -halfW, y1: bodyBottom, x2: halfW, y2: bodyTop, width: 0.254, fill: 'background' }],
    pins,
    showPinNames: true,
    showPinNumbers: true,
    pinNameOffset: 0.762,
    refField: { x: 1.27, y: r4(bodyTop + 1.27), angle: 0, justify: 'left' },
    valueField: { x: 1.27, y: r4(bodyBottom - 1.27), angle: 0, justify: 'left' },
  });
}

/** Single-digit 7-segment display (5611-style pinout, 10 pins). */
export function sevenSegmentSymbol(): SymbolDef {
  // A "8." drawn inside: segments as short polylines.
  const sx = 1.27;
  const segs: SymShape[] = [
    { kind: 'poly', pts: [[sx - 1.27, 2.54], [sx + 1.27, 2.54]], width: 0.254 }, // a
    { kind: 'poly', pts: [[sx + 1.27, 2.54], [sx + 1.27, 0]], width: 0.254 }, // b
    { kind: 'poly', pts: [[sx + 1.27, 0], [sx + 1.27, -2.54]], width: 0.254 }, // c
    { kind: 'poly', pts: [[sx - 1.27, -2.54], [sx + 1.27, -2.54]], width: 0.254 }, // d
    { kind: 'poly', pts: [[sx - 1.27, 0], [sx - 1.27, -2.54]], width: 0.254 }, // e
    { kind: 'poly', pts: [[sx - 1.27, 2.54], [sx - 1.27, 0]], width: 0.254 }, // f
    { kind: 'poly', pts: [[sx - 1.27, 0], [sx + 1.27, 0]], width: 0.254 }, // g
    { kind: 'circle', cx: sx + 2.032, cy: -2.54, r: 0.254, width: 0, fill: 'outline' }, // dp
  ];
  const seg = (number: string, name: string, y: number): SymPin => ({
    number,
    name,
    x: -10.16,
    y,
    angle: 0,
    length: 2.54,
    type: 'passive',
  });
  return def({
    libId: 'CircuitMuse:7SEG_1DIGIT',
    refPrefix: 'U',
    description: '7-segment display, one digit (pins: a=7 b=6 c=4 d=2 e=1 f=9 g=10 dp=5 com=3,8)',
    shapes: [{ kind: 'rect', x1: -7.62, y1: -11.43, x2: 5.08, y2: 8.89, width: 0.254, fill: 'background' }, ...segs],
    pins: [
      seg('7', 'A', 7.62),
      seg('6', 'B', 5.08),
      seg('4', 'C', 2.54),
      seg('2', 'D', 0),
      seg('1', 'E', -2.54),
      seg('9', 'F', -5.08),
      seg('10', 'G', -7.62),
      seg('5', 'DP', -10.16),
      { number: '3', name: 'COM', x: 7.62, y: -7.62, angle: 180, length: 2.54, type: 'passive' },
      { number: '8', name: 'COM', x: 7.62, y: -10.16, angle: 180, length: 2.54, type: 'passive' },
    ],
    showPinNames: true,
    showPinNumbers: true,
    pinNameOffset: 0.762,
    refField: { x: -7.62, y: 10.16, angle: 0, justify: 'left' },
    valueField: { x: -7.62, y: -12.7, angle: 0, justify: 'left' },
  });
}

/** Hobby servo: PWM, V+, GND (in-app pin order GND=1, V+=2, PWM=3). */
export function servoSymbol(): SymbolDef {
  return def({
    libId: 'CircuitMuse:Servo',
    refPrefix: 'M',
    description: 'Hobby servo motor (GND, V+, PWM)',
    shapes: [
      { kind: 'rect', x1: -5.08, y1: -3.81, x2: 2.54, y2: 3.81, width: 0.254, fill: 'background' },
      { kind: 'circle', cx: 0, cy: 0, r: 1.778, width: 0.254 },
      { kind: 'poly', pts: [[0, 0], [4.064, 1.524]], width: 0.254 },
      { kind: 'circle', cx: 0, cy: 0, r: 0.381, width: 0, fill: 'outline' },
    ],
    pins: [
      { number: '3', name: 'PWM', x: -7.62, y: 2.54, angle: 0, length: 2.54, type: 'passive' },
      { number: '2', name: 'V+', x: -7.62, y: 0, angle: 0, length: 2.54, type: 'passive' },
      { number: '1', name: 'GND', x: -7.62, y: -2.54, angle: 0, length: 2.54, type: 'passive' },
    ],
    showPinNames: false,
    showPinNumbers: true,
    pinNameOffset: 0,
    refField: { x: 3.81, y: 1.27, angle: 0, justify: 'left' },
    valueField: { x: 3.81, y: -1.27, angle: 0, justify: 'left' },
  });
}

/** Two-coil bipolar stepper (in-app pin order A-, A+, B+, B-). */
export function stepperSymbol(): SymbolDef {
  const bumpsV: Array<[number, number]> = [];
  for (let i = 0; i < 4; i++) bumpsV.push(...arcPts(-5.08, 1.905 - i * 1.27, 0.635, 90, -90, 6).slice(i === 0 ? 0 : 1));
  const bumpsH: Array<[number, number]> = [];
  for (let i = 0; i < 4; i++) bumpsH.push(...arcPts(-1.905 + i * 1.27, -5.08, 0.635, 180, 0, 6).slice(i === 0 ? 0 : 1));
  return def({
    libId: 'CircuitMuse:Stepper_Bipolar',
    refPrefix: 'M',
    description: 'Bipolar stepper motor (coil A: A+/A-, coil B: B+/B-)',
    shapes: [
      { kind: 'circle', cx: 0, cy: 0, r: 2.54, width: 0.254 },
      { kind: 'poly', pts: bumpsV, width: 0.254 },
      { kind: 'poly', pts: bumpsH, width: 0.254 },
    ],
    pins: [
      { number: '1', name: 'A-', x: -7.62, y: -2.54, angle: 0, length: 2.54, type: 'passive' },
      { number: '2', name: 'A+', x: -7.62, y: 2.54, angle: 0, length: 2.54, type: 'passive' },
      { number: '3', name: 'B+', x: -2.54, y: -7.62, angle: 90, length: 2.54, type: 'passive' },
      { number: '4', name: 'B-', x: 2.54, y: -7.62, angle: 90, length: 2.54, type: 'passive' },
    ],
    showPinNames: true,
    showPinNumbers: false,
    pinNameOffset: 0.508,
    refField: { x: 3.81, y: 2.54, angle: 0, justify: 'left' },
    valueField: { x: 3.81, y: 0, angle: 0, justify: 'left' },
  });
}

/** 8-way DIP switch (KiCad Switch:SW_DIP_x08: switch k joins pins k and 17-k). */
export function dipSwitch8Symbol(): SymbolDef {
  const shapes: SymShape[] = [{ kind: 'rect', x1: -5.08, y1: -11.43, x2: 5.08, y2: 11.43, width: 0.254, fill: 'background' }];
  const pins: SymPin[] = [];
  for (let k = 1; k <= 8; k++) {
    const y = r4(8.89 - (k - 1) * 2.54);
    shapes.push(
      { kind: 'poly', pts: [[-5.08, y], [-2.54, y]], width: 0 },
      { kind: 'poly', pts: [[2.54, y], [5.08, y]], width: 0 },
      { kind: 'circle', cx: -2.032, cy: y, r: 0.508, width: 0 },
      { kind: 'circle', cx: 2.032, cy: y, r: 0.508, width: 0 },
      { kind: 'poly', pts: [[-1.524, r4(y + 0.254)], [1.778, r4(y + 1.016)]], width: 0 },
    );
    pins.push(
      { number: String(k), name: `${k}a`, x: -7.62, y, angle: 0, length: 2.54, type: 'passive' },
      { number: String(17 - k), name: `${k}b`, x: 7.62, y, angle: 180, length: 2.54, type: 'passive' },
    );
  }
  return def({
    libId: 'Switch:SW_DIP_x08',
    refPrefix: 'SW',
    description: '8x DIP switch, single pole single throw',
    shapes,
    pins,
    showPinNames: false,
    showPinNumbers: true,
    pinNameOffset: 0,
    refField: { x: -5.08, y: 12.7, angle: 0, justify: 'left' },
    valueField: { x: -5.08, y: -12.7, angle: 0, justify: 'left' },
  });
}

/** Bench source: DC supply (Simulation_SPICE:VDC) or function generator
 *  (Simulation_SPICE:VSIN). Pin 1 = +, pin 2 = −. */
export function sourceSymbol(kind: 'dc' | 'sine'): SymbolDef {
  const shapes: SymShape[] = [{ kind: 'circle', cx: 0, cy: 0, r: 2.54, width: 0.254, fill: 'background' }];
  if (kind === 'dc') {
    shapes.push(
      { kind: 'poly', pts: [[-0.635, 1.27], [0.635, 1.27]], width: 0 },
      { kind: 'poly', pts: [[0, 1.905], [0, 0.635]], width: 0 },
      { kind: 'poly', pts: [[-0.635, -1.27], [0.635, -1.27]], width: 0 },
    );
  } else {
    const pts: Array<[number, number]> = [];
    for (let k = 0; k <= 16; k++) {
      const x = -1.524 + (3.048 * k) / 16;
      pts.push([r4(x), r4(0.889 * Math.sin((2 * Math.PI * k) / 16))]);
    }
    shapes.push({ kind: 'poly', pts, width: 0 }, { kind: 'poly', pts: [[1.27, 1.905], [1.27, 1.143]], width: 0 }, {
      kind: 'poly',
      pts: [[0.889, 1.524], [1.651, 1.524]],
      width: 0,
    });
  }
  return def({
    libId: kind === 'dc' ? 'Simulation_SPICE:VDC' : 'Simulation_SPICE:VSIN',
    refPrefix: 'V',
    description: kind === 'dc' ? 'DC voltage source (bench power supply)' : 'Signal generator (sine/square/DC source)',
    shapes,
    pins: [
      { number: '1', name: '+', x: 0, y: 5.08, angle: 270, length: 2.54, type: 'passive' },
      { number: '2', name: '-', x: 0, y: -5.08, angle: 90, length: 2.54, type: 'passive' },
    ],
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 0,
    refField: { x: 3.81, y: 1.27, angle: 0, justify: 'left' },
    valueField: { x: 3.81, y: -1.27, angle: 0, justify: 'left' },
  });
}

// ── Basic circuits kit (school physics parts) ─────────────────────────────
//
// Shapes and pin numbers copied from the KiCad standard library (v5 .lib
// coordinates in mils × 0.0254).

const SIDE_REF: FieldPos = { x: 3.81, y: 1.27, angle: 0, justify: 'left' };
const SIDE_VAL: FieldPos = { x: 3.81, y: -1.27, angle: 0, justify: 'left' };

/** Device:Lamp — pin 1 bottom, pin 2 top (unpolarised filament). */
export function lampSymbol(): SymbolDef {
  return def({
    libId: 'Device:Lamp',
    refPrefix: 'LA',
    description: 'Lamp (filament bulb)',
    shapes: [
      { kind: 'circle', cx: 0, cy: 0, r: 2.54, width: 0.254, fill: 'background' },
      { kind: 'poly', pts: [[-1.778, 1.778], [1.778, -1.778]], width: 0 },
      { kind: 'poly', pts: [[1.778, 1.778], [-1.778, -1.778]], width: 0 },
    ],
    pins: [
      { number: '1', name: '~', x: 0, y: -5.08, angle: 90, length: 2.54, type: 'passive' },
      { number: '2', name: '~', x: 0, y: 5.08, angle: 270, length: 2.54, type: 'passive' },
    ],
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 1.27,
    refField: SIDE_REF,
    valueField: SIDE_VAL,
  });
}

/** Single-cell plates (long + plate on top) and the + mark. */
function cellPlates(): SymShape[] {
  return [
    { kind: 'rect', x1: -2.286, y1: 1.778, x2: 2.286, y2: 1.524, fill: 'outline', width: 0 },
    { kind: 'rect', x1: -1.524, y1: 1.194, x2: 1.524, y2: 0.686, fill: 'outline', width: 0 },
    { kind: 'poly', pts: [[0, 0.762], [0, 0]], width: 0 },
    { kind: 'poly', pts: [[0, 1.778], [0, 2.54]], width: 0 },
    { kind: 'poly', pts: [[0.508, 3.429], [1.524, 3.429]], width: 0.254 },
    { kind: 'poly', pts: [[1.016, 3.937], [1.016, 2.921]], width: 0.254 },
  ];
}

const CELL_PINS: SymPin[] = [
  { number: '1', name: '+', x: 0, y: 5.08, angle: 270, length: 2.54, type: 'passive' },
  { number: '2', name: '-', x: 0, y: -2.54, angle: 90, length: 2.54, type: 'passive' },
];

/** Device:Battery_Cell — pin 1 = +, pin 2 = −. */
export function batteryCellSymbol(): SymbolDef {
  return def({
    libId: 'Device:Battery_Cell',
    refPrefix: 'BT',
    description: 'Single-cell battery',
    shapes: cellPlates(),
    pins: CELL_PINS,
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 0,
    refField: { x: 2.54, y: 2.54, angle: 0, justify: 'left' },
    valueField: { x: 2.54, y: 0, angle: 0, justify: 'left' },
  });
}

/** Device:Solar_Cell — a cell with two light arrows; pin 1 = +, pin 2 = −. */
export function solarCellSymbol(): SymbolDef {
  return def({
    libId: 'Device:Solar_Cell',
    refPrefix: 'SC',
    description: 'Solar cell',
    shapes: [
      ...cellPlates(),
      { kind: 'poly', pts: [[-2.032, 2.286], [-3.556, 3.81]], width: 0 },
      { kind: 'poly', pts: [[-0.762, 2.794], [-2.286, 4.318]], width: 0 },
      { kind: 'poly', pts: [[-2.032, 3.048], [-2.032, 2.286], [-2.794, 2.286]], width: 0 },
      { kind: 'poly', pts: [[-0.762, 3.556], [-0.762, 2.794], [-1.524, 2.794]], width: 0 },
    ],
    pins: CELL_PINS,
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 0,
    refField: { x: 2.54, y: 2.54, angle: 0, justify: 'left' },
    valueField: { x: 2.54, y: 0, angle: 0, justify: 'left' },
  });
}

/** Device:Fuse — vertical, pin 1 top. */
export function fuseSymbol(): SymbolDef {
  return def({
    libId: 'Device:Fuse',
    refPrefix: 'F',
    description: 'Fuse',
    shapes: [
      { kind: 'rect', x1: -0.762, y1: -2.54, x2: 0.762, y2: 2.54, width: 0.254 },
      { kind: 'poly', pts: [[0, 2.54], [0, -2.54]], width: 0 },
    ],
    pins: vertPins(1.27),
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 0,
    refField: VERT_REF,
    valueField: VERT_VAL,
  });
}

/** Motor:Motor_DC — pin 1 = + (top), pin 2 = − (bottom). */
export function motorDcSymbol(): SymbolDef {
  return def({
    libId: 'Motor:Motor_DC',
    refPrefix: 'M',
    description: 'DC motor',
    shapes: [
      { kind: 'circle', cx: 0, cy: -1.524, r: 3.2512, width: 0.254, fill: 'background' },
      { kind: 'poly', pts: [[0, 2.54], [0, 1.7272]], width: 0 },
      { kind: 'poly', pts: [[0, -5.08], [0, -4.7752]], width: 0 },
      // "M" drawn as a polyline.
      { kind: 'poly', pts: [[-1.27, -2.794], [-1.27, -0.254], [0, -1.524], [1.27, -0.254], [1.27, -2.794]], width: 0.254 },
      { kind: 'poly', pts: [[0.762, 3.302], [1.778, 3.302]], width: 0.254 },
      { kind: 'poly', pts: [[1.27, 3.81], [1.27, 2.794]], width: 0.254 },
    ],
    pins: [
      { number: '1', name: '+', x: 0, y: 5.08, angle: 270, length: 2.54, type: 'passive' },
      { number: '2', name: '-', x: 0, y: -7.62, angle: 90, length: 2.54, type: 'passive' },
    ],
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 0,
    refField: { x: 5.08, y: 0, angle: 0, justify: 'left' },
    valueField: { x: 5.08, y: -2.54, angle: 0, justify: 'left' },
  });
}

const SW_PINS: SymPin[] = [
  { number: '1', name: 'A', x: -5.08, y: 0, angle: 0, length: 2.54, type: 'passive' },
  { number: '2', name: 'B', x: 5.08, y: 0, angle: 180, length: 2.54, type: 'passive' },
];

/** Switch:SW_SPST — toggle / knife switch. */
export function spstSymbol(): SymbolDef {
  return def({
    libId: 'Switch:SW_SPST',
    refPrefix: 'SW',
    description: 'Single pole single throw (SPST) switch',
    shapes: [
      { kind: 'circle', cx: -2.032, cy: 0, r: 0.508, width: 0 },
      { kind: 'circle', cx: 2.032, cy: 0, r: 0.508, width: 0 },
      { kind: 'poly', pts: [[-1.524, 0.254], [1.524, 1.778]], width: 0 },
    ],
    pins: SW_PINS,
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 0,
    refField: { x: 0, y: 3.175, angle: 0 },
    valueField: { x: 0, y: -2.54, angle: 0 },
  });
}

/** Switch:SW_Push_Open — push button, normally closed (push to break). */
export function pushOpenSymbol(): SymbolDef {
  return def({
    libId: 'Switch:SW_Push_Open',
    refPrefix: 'SW',
    description: 'Push button switch, normally closed (push to break)',
    shapes: [
      { kind: 'circle', cx: -2.032, cy: 0, r: 0.508, width: 0 },
      { kind: 'circle', cx: 2.032, cy: 0, r: 0.508, width: 0 },
      { kind: 'poly', pts: [[-2.54, -0.635], [2.54, -0.635]], width: 0 },
      { kind: 'poly', pts: [[0, -0.635], [0, 1.27]], width: 0 },
    ],
    pins: SW_PINS,
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 1.016,
    refField: { x: 0, y: 2.54, angle: 0 },
    valueField: { x: 0, y: -2.54, angle: 0 },
  });
}

// ── Generic box (boards, modules, unknown parts) ──────────────────────────

export interface BoxPinSpec {
  number: string;
  name: string;
  side: 'left' | 'right';
  type?: PinType;
}

/** Approximate rendered width of KiCad's 1.27 mm default font, per char. */
export const CHAR_W = 1.05;

export function boxSymbol(libId: string, refPrefix: string, description: string, pins: BoxPinSpec[]): SymbolDef {
  const left = pins.filter((p) => p.side === 'left');
  const right = pins.filter((p) => p.side === 'right');
  const rows = Math.max(left.length, right.length, 1);
  const pitch = 2.54;
  const maxLeft = Math.max(0, ...left.map((p) => p.name.length));
  const maxRight = Math.max(0, ...right.map((p) => p.name.length));
  // Body wide enough for both columns of pin names plus a gap; multiple of 2*2.54.
  const rawW = Math.max(10.16, (maxLeft + maxRight) * CHAR_W + 5.08);
  const halfW = Math.ceil(rawW / 2 / 2.54) * 2.54;
  // Pin rows on the 2.54 grid, centred around y=0.
  const top = +(Math.ceil((rows - 1) / 2) * pitch).toFixed(4);
  const bodyTop = top + 2.54;
  const bodyBottom = top - rows * pitch;
  const pinLen = 2.54;
  const symPins: SymPin[] = [];
  left.forEach((p, i) => {
    symPins.push({
      number: p.number,
      name: p.name,
      x: -halfW - pinLen,
      y: +(top - i * pitch).toFixed(4),
      angle: 0,
      length: pinLen,
      type: p.type ?? 'passive',
    });
  });
  right.forEach((p, i) => {
    symPins.push({
      number: p.number,
      name: p.name,
      x: halfW + pinLen,
      y: +(top - i * pitch).toFixed(4),
      angle: 180,
      length: pinLen,
      type: p.type ?? 'passive',
    });
  });
  return def({
    libId,
    refPrefix,
    description,
    shapes: [{ kind: 'rect', x1: -halfW, y1: bodyBottom, x2: halfW, y2: bodyTop, width: 0.254, fill: 'background' }],
    pins: symPins,
    showPinNames: true,
    showPinNumbers: true,
    pinNameOffset: 1.016,
    refField: { x: -halfW, y: bodyTop + 1.27, angle: 0, justify: 'left' },
    valueField: { x: -halfW, y: bodyBottom - 1.27, angle: 0, justify: 'left' },
  });
}

// ── Power symbols ────────────────────────────────────────────────────────

// Rails from parts ("+9V", "+12V", "VIN") are allowed besides the three board rails.
export type PowerNet = 'GND' | '+5V' | '+3V3' | (string & {});

export function powerSymbol(net: PowerNet): SymbolDef {
  if (net === 'GND') {
    return def({
      libId: 'power:GND',
      refPrefix: '#PWR',
      description: 'Power symbol creates a global label with name "GND" , ground',
      shapes: [
        { kind: 'poly', pts: [[0, 0], [0, -1.27], [1.27, -1.27], [0, -2.54], [-1.27, -1.27], [0, -1.27]], width: 0 },
      ],
      pins: [{ number: '1', name: 'GND', x: 0, y: 0, angle: 270, length: 0, type: 'power_in' }],
      showPinNames: false,
      showPinNumbers: false,
      pinNameOffset: 0,
      power: true,
      refField: { x: 0, y: -6.35, angle: 0, hide: true },
      valueField: { x: 0, y: -3.81, angle: 0 },
    });
  }
  return def({
    libId: `power:${net}`,
    refPrefix: '#PWR',
    description: `Power symbol creates a global label with name "${net}"`,
    shapes: [
      { kind: 'poly', pts: [[-0.762, 1.27], [0, 2.54]], width: 0 },
      { kind: 'poly', pts: [[0, 0], [0, 2.54]], width: 0 },
      { kind: 'poly', pts: [[0, 2.54], [0.762, 1.27]], width: 0 },
    ],
    pins: [{ number: '1', name: net, x: 0, y: 0, angle: 90, length: 0, type: 'power_in' }],
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 0,
    power: true,
    refField: { x: 0, y: -3.81, angle: 0, hide: true },
    valueField: { x: 0, y: 3.556, angle: 0 },
  });
}

/** Direction (screen angle, y up) the power symbol's graphic points to at rotation 0. */
export function powerBaseAngle(net: PowerNet): PinAngle {
  return net === 'GND' ? 270 : 90;
}

/** KiCad's power:PWR_FLAG. Marks a power net as driven so ERC does not
 *  report "power pin not driven" for GND and the supply rails. */
export function pwrFlagSymbol(): SymbolDef {
  return def({
    libId: 'power:PWR_FLAG',
    refPrefix: '#FLG',
    description: 'Special symbol for telling ERC where power comes from',
    shapes: [
      { kind: 'poly', pts: [[0, 0], [0, 1.27], [-1.016, 1.905], [0, 2.54], [1.016, 1.905], [0, 1.27]], width: 0 },
    ],
    pins: [{ number: '1', name: 'pwr', x: 0, y: 0, angle: 90, length: 0, type: 'power_out' }],
    showPinNames: false,
    showPinNumbers: false,
    pinNameOffset: 0,
    power: true,
    refField: { x: 0, y: 1.905, angle: 0, hide: true },
    valueField: { x: 0, y: 3.81, angle: 0 },
  });
}
