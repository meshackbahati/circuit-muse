/**
 * Circuit → schematic netlist.
 *
 * One pure function, `buildSchematicNetlist`, turns the breadboard circuit
 * (boards + components + wires, exactly as the simulator store holds them)
 * into parts with KiCad-style references and named nets. The in-app
 * schematic view and both KiCad exports are generated from this result, so
 * they always describe the same circuit as the canvas.
 *
 * Connectivity uses the simulator's Union-Find (`simulation/spice/unionFind`)
 * and the same ground rules as `NetlistBuilder` (board GND pins from
 * `BOARD_PIN_GROUPS` + the shared `GROUND_PIN_RE`), so every GND pin on every
 * board lands in one GND net. Differences from the SPICE netlist, on purpose:
 *   - Supply pins are split by voltage (+5V, +3V3) instead of one `vcc_rail`.
 *   - A push button's paired legs (1.l/1.r, 2.l/2.r) are one schematic pin
 *     each, as on the real part.
 */
import { UnionFind } from '../simulation/spice/unionFind';
import { GROUND_PIN_RE } from '../simulation/spice/NetlistBuilder';
import { BOARD_PIN_GROUPS } from '../simulation/spice/boardPinGroups';
import { bulbRating } from '../simulation/spice/basicCircuitModel';
import { BOARD_KIND_LABELS, type BoardKind } from '../types/board';
import {
  type BoxPinSpec,
  type PinType,
  type PowerNet,
  type SymbolDef,
  batterySymbol,
  bjtSymbol,
  boxSymbol,
  capacitorSymbol,
  diodeSymbol,
  inductorSymbol,
  ledSymbol,
  mosfetSymbol,
  polarizedCapacitorSymbol,
  potentiometerSymbol,
  pushButtonSymbol,
  resistorSymbol,
  spdtSymbol,
  batteryCellSymbol,
  fuseSymbol,
  lampSymbol,
  motorDcSymbol,
  pushOpenSymbol,
  solarCellSymbol,
  spstSymbol,
  adaptSymbol,
} from './symbols';
import {
  BOARD_PINOUTS,
  type Pinout,
  type SupplyRole,
  headerFootprint,
  matchPads,
  partPinout,
  powerFamily,
} from './footprints';

// ── Input ─────────────────────────────────────────────────────────────────

export interface SchematicInput {
  boards: Array<{ id: string; boardKind: string; name?: string; x?: number; y?: number }>;
  components: Array<{
    id: string;
    metadataId: string;
    properties?: Record<string, unknown>;
    x?: number;
    y?: number;
  }>;
  wires: Array<{
    id?: string;
    start: { componentId: string; pinName: string };
    end: { componentId: string; pinName: string };
  }>;
  /** Optional metadataId → display name (from the component catalogue). When
   *  given, types missing from it are treated as unknown parts. */
  componentNames?: Record<string, string>;
}

// ── Output ────────────────────────────────────────────────────────────────

export interface SchPin {
  number: string;
  name: string;
  type: PinType;
  /** Net name, or null when nothing is wired to this pin. */
  net: string | null;
  /** Breadboard pin names (as used by wires) that map onto this pin. */
  circuitPins: string[];
}

export type PartKind = 'board' | 'component' | 'unknown';

export interface SchPart {
  ref: string;
  value: string;
  footprint: string;
  /** Library footprint that fits the real part, when we cannot assign it
   *  directly (board symbols use our own pin numbering). */
  footprintHint: string;
  /** Closest real KiCad library symbol (e.g. "MCU_Module:Arduino_UNO_R3"). */
  kicadSymbol: string;
  /** lib id actually written to the files; its definition is `symbol`. */
  libId: string;
  symbol: SymbolDef;
  kind: PartKind;
  /** Board id or component id on the canvas. */
  sourceId: string;
  /** Board kind or component metadataId. */
  type: string;
  description: string;
  inBom: boolean;
  pins: SchPin[];
  /** Canvas position, used to keep layout roughly familiar. */
  canvas: { x: number; y: number };
}

export interface SchNode {
  ref: string;
  pin: string;
  pinName: string;
  pinType: PinType;
}

export interface SchNet {
  code: number;
  name: string;
  power: PowerNet | null;
  nodes: SchNode[];
}

export interface SchematicNetlist {
  parts: SchPart[];
  nets: SchNet[];
  /** "componentId:pinName" (wire endpoint) → net name. */
  endpointNet: Map<string, string>;
  warnings: string[];
}

// ── Part classification ───────────────────────────────────────────────────

interface PinAlias {
  number: string;
  aliases: string[];
  /** Supply pad added from the package: tied to this rail when unwired. */
  implicit?: SupplyRole;
}

interface PrimitiveSpec {
  symbol: () => SymbolDef;
  pins: PinAlias[];
  ref: string;
  footprint: string;
  value: (props: Record<string, unknown>, metadataId: string) => string;
}

const RESISTOR_FP = 'Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P10.16mm_Horizontal';
const CAP_FP = 'Capacitor_THT:C_Disc_D5.0mm_W2.5mm_P5.00mm';
const CP_FP = 'Capacitor_THT:CP_Radial_D5.0mm_P2.00mm';
const IND_FP = 'Inductor_THT:L_Axial_L5.3mm_D2.2mm_P10.16mm_Horizontal_Vishay_IM-1';
const LED_FP = 'LED_THT:LED_D5.0mm';
const DIODE_FP = 'Diode_THT:D_DO-41_SOD81_P10.16mm_Horizontal';
const BUTTON_FP = 'Button_Switch_THT:SW_PUSH_6mm';
const TO92_FP = 'Package_TO_SOT_THT:TO-92_Inline';
const TO220_FP = 'Package_TO_SOT_THT:TO-220-3_Vertical';
const TO3_FP = 'Package_TO_SOT_THT:TO-3';
const SLIDE_SWITCH_FP = 'Button_Switch_THT:SW_Slide_SPDT_Straight_CK_OS102011MS2Q';
const BATTERY_FP: Record<string, string> = {
  'battery-9v': 'Battery:BatteryHolder_MPD_BA9VPC_1xPP3',
  'battery-aa': 'Battery:BatteryHolder_Keystone_2460_1xAA',
  'battery-coin-cell': 'Battery:BatteryHolder_Keystone_3034_1x20mm',
};

function prefixOf(metadataId: string, presetPrefix: RegExp): string {
  return presetPrefix.test(metadataId) ? metadataId : '';
}

/** Turn "10k", 10000, "4.7uF" into a compact KiCad value. */
export function formatValue(raw: unknown, unit: '' | 'F' | 'H', fallback: string): string {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return engineering(raw) + (unit === '' ? '' : unit);
  }
  const s = String(raw).trim();
  if (/^-?\d+(\.\d+)?(e-?\d+)?$/i.test(s)) {
    return engineering(Number(s)) + (unit === '' ? '' : unit);
  }
  return s.replace(/\s*(ohms?|Ω)$/i, '');
}

function engineering(v: number): string {
  if (v === 0) return '0';
  const steps: Array<[number, string]> = [
    [1e9, 'G'],
    [1e6, 'M'],
    [1e3, 'k'],
    [1, ''],
    [1e-3, 'm'],
    [1e-6, 'u'],
    [1e-9, 'n'],
    [1e-12, 'p'],
  ];
  const a = Math.abs(v);
  for (const [scale, sym] of steps) {
    if (a >= scale * 0.999) {
      const n = +(v / scale).toPrecision(3);
      return `${n}${sym}`;
    }
  }
  return `${+(v / 1e-12).toPrecision(3)}p`;
}

/** Value from a preset id such as resistor-4k7 / cap-100n / ind-1m. */
function presetValue(metadataId: string): string | null {
  const m = metadataId.match(/-(\d+[kmunpKMU]?\d*)$/);
  return m ? m[1] : null;
}

/**
 * A drawn symbol (gate, op-amp, regulator…) and a real package pinout can
 * both exist for a part. The symbol only has the pins the app models; the
 * package has every pad. Keep the drawing but number its pins like the
 * package pads, add the package's supply pads (VCC/GND, tied to the rails
 * when unwired, as the simulator powers chips implicitly) and use the
 * package footprint, so the export is readable and PCB-correct. If a symbol
 * pin has no matching pad, the part is drawn from the full package instead.
 * A symbol with no package and no footprint gets a pin header of its size.
 */
function choosePrimitive(prim: PrimitiveSpec | null, pkg: Pinout | undefined): PrimitiveSpec | null {
  if (!prim) return null;
  if (!pkg) return prim.footprint ? prim : { ...prim, footprint: headerFootprint(prim.pins.length) };
  const renumber = new Map<string, string>();
  const used = new Set<string>();
  for (const pin of prim.pins) {
    const pad = pkg.pads.find((p) => !used.has(p.number) && p.aliases.some((a) => pin.aliases.includes(a)));
    if (!pad) return null;
    used.add(pad.number);
    renumber.set(pin.number, pad.number);
  }
  const extra = pkg.pads
    .filter((p) => !used.has(p.number) && p.supply)
    .map((p) => ({ number: p.number, name: p.name, role: p.supply as SupplyRole }));
  // A pad that is neither modelled nor a supply/no-connect: the drawing
  // would leave a real pin floating, so use the full package.
  if (pkg.pads.some((p) => !used.has(p.number) && !p.supply && !p.nc)) return null;
  const supplyOf = (n: string) => pkg.pads.find((p) => p.number === n)?.supply;
  // Already matching (numbers, nothing to add): keep the library symbol as is.
  const same = extra.length === 0 && prim.pins.every((p) => renumber.get(p.number) === p.number);
  if (same) {
    return {
      ...prim,
      footprint: pkg.footprint,
      pins: prim.pins.map((p) => ({ ...p, implicit: supplyOf(p.number) })),
    };
  }
  return {
    ...prim,
    footprint: pkg.footprint,
    symbol: () => adaptSymbol(prim.symbol(), renumber, extra),
    pins: [
      ...prim.pins.map((p) => ({ ...p, number: renumber.get(p.number)!, implicit: supplyOf(renumber.get(p.number)!) })),
      ...extra.map((e) => ({ number: e.number, aliases: [e.name], implicit: e.role })),
    ],
  };
}

function primitiveFor(metadataId: string): PrimitiveSpec | null {
  const id = metadataId.toLowerCase();
  const two = (a: string[], b: string[]): PinAlias[] => [
    { number: '1', aliases: a },
    { number: '2', aliases: b },
  ];

  if (id === 'resistor' || id === 'resistor-us' || id === 'analog-resistor' || prefixOf(id, /^resistor-\d/)) {
    return {
      symbol: resistorSymbol,
      pins: two(['1', 'A'], ['2', 'B']),
      ref: 'R',
      footprint: RESISTOR_FP,
      value: (p, m) => formatValue(p.value ?? p.resistance, '', presetValue(m) ?? '1k'),
    };
  }
  if (id === 'capacitor-electrolytic' || /^cap-elec-/.test(id)) {
    return {
      symbol: polarizedCapacitorSymbol,
      pins: two(['+', '1', 'A'], ['−', '-', '2', 'B']),
      ref: 'C',
      footprint: CP_FP,
      value: (p, m) => formatValue(p.value, 'F', (presetValue(m) ?? '1u') + 'F'),
    };
  }
  if (id === 'capacitor' || id === 'analog-capacitor' || /^cap-\d/.test(id)) {
    return {
      symbol: capacitorSymbol,
      pins: two(['1', 'A'], ['2', 'B']),
      ref: 'C',
      footprint: CAP_FP,
      value: (p, m) => formatValue(p.value, 'F', (presetValue(m) ?? '1u') + 'F'),
    };
  }
  if (id === 'inductor' || id === 'analog-inductor' || /^ind-\d/.test(id)) {
    return {
      symbol: inductorSymbol,
      pins: two(['1', 'A'], ['2', 'B']),
      ref: 'L',
      footprint: IND_FP,
      value: (p, m) => formatValue(p.value, 'H', (presetValue(m) ?? '1m') + 'H'),
    };
  }
  if (id === 'led') {
    return {
      symbol: ledSymbol,
      // Device:LED: pin 1 = K (cathode), pin 2 = A (anode)
      pins: two(['C', 'K', 'cathode'], ['A', 'anode']),
      ref: 'LED',
      footprint: LED_FP,
      value: (p) => {
        const c = String(p.color ?? 'red').trim();
        return `LED ${c.charAt(0).toUpperCase()}${c.slice(1)}`;
      },
    };
  }
  if (id === 'diode' || /^diode-/.test(id) || /^zener-/.test(id)) {
    const variant = /^zener-/.test(id) ? 'D_Zener' : /1n58\d\d/.test(id) ? 'D_Schottky' : 'D';
    return {
      symbol: () => diodeSymbol(variant),
      pins: two(['C', 'K', 'cathode'], ['A', 'anode']),
      ref: 'D',
      footprint: DIODE_FP,
      value: (_p, m) => {
        const part = m.replace(/^(diode|zener)-?/, '').toUpperCase();
        return part || 'D';
      },
    };
  }
  if (id === 'pushbutton' || id === 'pushbutton-6mm') {
    return {
      symbol: pushButtonSymbol,
      pins: two(['1.l', '1.r', '1a', '1b', '1', 'A'], ['2.l', '2.r', '2a', '2b', '2', 'B']),
      ref: 'SW',
      footprint: BUTTON_FP,
      value: (p) => (p.label ? String(p.label) : 'Push button'),
    };
  }
  if (id === 'slide-switch') {
    return {
      symbol: spdtSymbol,
      pins: [
        { number: '1', aliases: ['1'] },
        { number: '2', aliases: ['2'] },
        { number: '3', aliases: ['3'] },
      ],
      ref: 'SW',
      footprint: SLIDE_SWITCH_FP,
      value: () => 'Slide switch',
    };
  }
  if (id === 'potentiometer' || id === 'slide-potentiometer') {
    return {
      symbol: potentiometerSymbol,
      pins: [
        { number: '1', aliases: ['VCC'] },
        { number: '2', aliases: ['SIG'] },
        { number: '3', aliases: ['GND'] },
      ],
      ref: 'RV',
      footprint: 'Potentiometer_THT:Potentiometer_Bourns_3386P_Vertical',
      value: (p) => formatValue(p.total ?? p.resistance, '', '10k'),
    };
  }
  if (/^bjt-/.test(id)) {
    const pnp = /2n3906|bc557|2n2907|tip42|pnp/.test(id);
    // Real package pin order, pad 1 first. TO-92 2N2222/2N3904/2N3906 are
    // E-B-C, BC547/BC557 are C-B-E, the TO-3 2N3055 is B, E and the case
    // (pad 3) is the collector. Generic parts use the 2N3904 order.
    const order = /2n3055/.test(id) ? 'BEC' : /bc5\d\d/.test(id) ? 'CBE' : 'EBC';
    const num = (l: string) => String(order.indexOf(l) + 1);
    return {
      symbol: () => bjtSymbol(pnp, order),
      pins: [
        { number: num('B'), aliases: ['B'] },
        { number: num('C'), aliases: ['C'] },
        { number: num('E'), aliases: ['E'] },
      ],
      ref: 'Q',
      footprint: /2n3055/.test(id) ? TO3_FP : TO92_FP,
      value: (_p, m) => m.replace(/^bjt-/, '').toUpperCase(),
    };
  }
  if (/^mosfet-/.test(id)) {
    const pmos = /irf9540|fqp27p06|pmos/.test(id);
    // TO-220 power MOSFETs are G-D-S; the TO-92 2N7000 is S-G-D.
    const order = /2n7000/.test(id) ? 'SGD' : 'GDS';
    const num = (l: string) => String(order.indexOf(l) + 1);
    return {
      symbol: () => mosfetSymbol(pmos, order),
      pins: [
        { number: num('G'), aliases: ['G'] },
        { number: num('D'), aliases: ['D'] },
        { number: num('S'), aliases: ['S'] },
      ],
      ref: 'Q',
      footprint: /2n7000/.test(id) ? TO92_FP : TO220_FP,
      value: (_p, m) => m.replace(/^mosfet-/, '').toUpperCase(),
    };
  }
  if (/^battery-/.test(id)) {
    return {
      symbol: batterySymbol,
      pins: two(['+', 'VCC'], ['−', '-', 'GND']),
      ref: 'BT',
      footprint: BATTERY_FP[id] ?? 'Battery:BatteryHolder_Keystone_2460_1xAA',
      value: (_p, m) => {
        const v = { 'battery-9v': '9V', 'battery-aa': '1.5V', 'battery-coin-cell': '3V' }[m];
        return v ?? 'Battery';
      },
    };
  }
  return inSymbolOrder(basicKitPartFor(id) ?? commonPartFor(id));
}

// ── Basic circuits kit ────────────────────────────────────────────────────
//
// School physics parts (BasicCircuitElements.ts). Element pins: cells and
// supplies '+' / '−', loads '1' / '2', SPDT COM/A/B, rheostat A/B/W.

const NEG_ALIASES = ['−', '-', 'GND'];
const POS_ALIASES = ['+', 'VCC'];
const TERMINAL_2 = 'TerminalBlock:TerminalBlock_bornier-2_P5.08mm';
const HEADER_2 = 'Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical';

const KIT_CELLS: Record<string, { label: string; volts: string; fp: string }> = {
  'cell-aa': { label: 'AA', volts: '1.5', fp: 'Battery:BatteryHolder_Keystone_2460_1xAA' },
  'cell-aaa': { label: 'AAA', volts: '1.5', fp: 'Battery:BatteryHolder_Keystone_2466_1xAAA' },
  // No standard C / D holder footprint: leads to a 2-way terminal block.
  'cell-c': { label: 'C', volts: '1.5', fp: TERMINAL_2 },
  'cell-d': { label: 'D', volts: '1.5', fp: TERMINAL_2 },
  'cell-nimh': { label: 'NiMH', volts: '1.2', fp: 'Battery:BatteryHolder_Keystone_2460_1xAA' },
  'cell-cr2032': { label: 'CR2032', volts: '3', fp: 'Battery:BatteryHolder_Keystone_3034_1x20mm' },
  'cell-18650': { label: '18650', volts: '3.7', fp: 'Battery:BatteryHolder_Keystone_1042_1x18650' },
};

const SWITCH_NAMES: Record<string, string> = {
  'switch-spst': 'Toggle switch',
  'switch-knife': 'Knife switch',
};

/** Cells in a kit battery pack (2–4 AA). */
function packCells(p: Record<string, unknown>): number {
  const n = Math.round(Number(p.cells ?? 2));
  return Number.isFinite(n) ? Math.min(4, Math.max(1, n)) : 2;
}

/** EMF of a kit source in volts, or null when it is not a fixed DC rail. */
function kitSourceVolts(id: string, p: Record<string, unknown>): number | null {
  const num = (v: unknown, d: number) => {
    const x = Number(v);
    return v !== undefined && v !== '' && Number.isFinite(x) ? x : d;
  };
  if (KIT_CELLS[id]) return num(p.voltage, Number(KIT_CELLS[id].volts));
  if (id === 'cell-pack') return packCells(p) * 1.5;
  if (id === 'lead-acid-battery') return num(p.voltage, 6);
  if (id === 'bench-supply') return num(p.voltage, 3);
  return null;
}

function basicKitPartFor(id: string): PrimitiveSpec | null {
  const polar = namedPins([['1', POS_ALIASES], ['2', NEG_ALIASES]]);
  const cell = KIT_CELLS[id];
  if (cell) {
    return {
      symbol: batteryCellSymbol,
      pins: polar,
      ref: 'BT',
      footprint: cell.fp,
      value: (p) => `${formatValue(p.voltage, '', cell.volts)}V ${cell.label}`,
    };
  }
  if (id === 'cell-pack' || id === 'lead-acid-battery') {
    return {
      symbol: batterySymbol,
      pins: polar,
      ref: 'BT',
      footprint: TERMINAL_2,
      value: (p) => {
        const v = engineering(kitSourceVolts(id, p) ?? 0);
        return id === 'cell-pack' ? `${v}V ${packCells(p)}xAA` : `${v}V lead-acid`;
      },
    };
  }
  if (id === 'bench-supply') {
    return {
      symbol: () => sourceSymbol('dc'),
      pins: polar,
      ref: 'V',
      footprint: HEADER_2,
      value: (p) => `${formatValue(p.voltage, '', '3')}V DC ${formatValue(p.currentLimit, '', '1')}A max`,
    };
  }
  if (id === 'solar-cell') {
    return {
      symbol: solarCellSymbol,
      pins: polar,
      ref: 'SC',
      footprint: HEADER_2,
      value: () => 'Solar cell 2V',
    };
  }
  if (id === 'bulb' || id === 'bulb-torch') {
    return {
      symbol: lampSymbol,
      pins: namedPins([['1', ['1']], ['2', ['2']]]),
      ref: 'LA',
      footprint: TERMINAL_2,
      value: (p, m) => {
        const r = bulbRating(m, p);
        return `${+r.v.toPrecision(3)}V ${+r.p.toPrecision(3)}W`;
      },
    };
  }
  if (id === 'dc-motor') {
    return {
      symbol: motorDcSymbol,
      pins: namedPins([['1', ['1', '+']], ['2', ['2', '−', '-']]]),
      ref: 'M',
      footprint: TERMINAL_2,
      value: (p) => `DC motor ${formatValue(p.ratedVoltage, '', '3')}V`,
    };
  }
  if (id === 'buzzer-dc') {
    return {
      symbol: buzzerSymbol,
      // Device:Buzzer: pin 1 = −, pin 2 = +.
      pins: namedPins([['1', NEG_ALIASES], ['2', POS_ALIASES]]),
      ref: 'BZ',
      footprint: 'Buzzer_Beeper:Buzzer_12x9.5RM7.6',
      value: () => 'Active buzzer',
    };
  }
  if (id === 'heater') {
    return {
      symbol: resistorSymbol,
      pins: namedPins([['1', ['1']], ['2', ['2']]]),
      ref: 'R',
      footprint: TERMINAL_2,
      value: (p) => `${formatValue(p.resistance, '', '5')}Ω ${formatValue(p.ratedPower, '', '2')}W heater`,
    };
  }
  if (SWITCH_NAMES[id]) {
    return {
      symbol: spstSymbol,
      pins: namedPins([['1', ['1']], ['2', ['2']]]),
      ref: 'SW',
      footprint: TERMINAL_2, // panel switch wired to the board
      value: () => SWITCH_NAMES[id],
    };
  }
  if (id === 'push-make' || id === 'push-break') {
    const make = id === 'push-make';
    return {
      symbol: make ? pushButtonSymbol : pushOpenSymbol,
      pins: namedPins([['1', ['1']], ['2', ['2']]]),
      ref: 'SW',
      footprint: BUTTON_FP,
      value: () => (make ? 'Push-to-make' : 'Push-to-break'),
    };
  }
  if (id === 'switch-spdt') {
    return {
      symbol: spdtSymbol,
      // Switch:SW_SPDT: pin 2 = common, 1 and 3 = throws.
      pins: namedPins([['1', ['A']], ['2', ['COM']], ['3', ['B']]]),
      ref: 'SW',
      footprint: SLIDE_SWITCH_FP,
      value: () => 'Two-way switch',
    };
  }
  if (id === 'fuse') {
    return {
      symbol: fuseSymbol,
      pins: namedPins([['1', ['1']], ['2', ['2']]]),
      ref: 'F',
      footprint: 'Fuse:Fuseholder_Cylinder-5x20mm_Schurter_0031_8201_Horizontal_Open',
      value: (p) => `${formatValue(p.rating, '', '1')}A fuse`,
    };
  }
  if (id === 'rheostat') {
    return {
      symbol: potentiometerSymbol,
      // Device:R_Potentiometer: 1 and 3 = track ends, 2 = wiper.
      pins: namedPins([['1', ['A']], ['2', ['W']], ['3', ['B']]]),
      ref: 'RV',
      footprint: 'Potentiometer_THT:Potentiometer_Bourns_3386P_Vertical',
      value: (p) => `${formatValue(p.resistance, '', '50')}Ω rheostat`,
    };
  }
  return null;
}

// ── Common parts with dedicated symbols ───────────────────────────────────
//
// Sensors, actuators, analog ICs, logic and bench sources. Aliases are the
// in-app element pin names (what wires use); symbol pin numbers follow the
// real package where the symbol names a KiCad library part.

// Symbols for the common parts below.
import {
  buzzerSymbol,
  dipSwitch8Symbol,
  flipFlopSymbol,
  type GateKind,
  gateSymbol,
  ldrModuleSymbol,
  logicIcSymbol,
  ntcModuleSymbol,
  opampSymbol,
  optoSymbol,
  photodiodeSymbol,
  regulatorSymbol,
  relaySymbol,
  rgbLedSymbol,
  servoSymbol,
  sevenSegmentSymbol,
  sourceSymbol,
  stepperSymbol,
  tiltModuleSymbol,
} from './symbols';

const DIP8_FP = 'Package_DIP:DIP-8_W7.62mm';
const DIP14_FP = 'Package_DIP:DIP-14_W7.62mm';

const OPAMPS: Record<string, { lib: string; value: string; nums: [string, string, string]; fp: string }> = {
  // [IN+, IN-, OUT]: unit A of the dual/quad parts, the single LM741.
  'opamp-ideal': { lib: 'CircuitMuse:Opamp_Ideal', value: 'Op-amp', nums: ['1', '2', '3'], fp: '' },
  'opamp-lm358': { lib: 'Amplifier_Operational:LM358', value: 'LM358', nums: ['3', '2', '1'], fp: DIP8_FP },
  'opamp-tl072': { lib: 'Amplifier_Operational:TL072', value: 'TL072', nums: ['3', '2', '1'], fp: DIP8_FP },
  'opamp-lm324': { lib: 'Amplifier_Operational:LM324', value: 'LM324', nums: ['3', '2', '1'], fp: DIP14_FP },
  'opamp-lm741': { lib: 'Amplifier_Operational:LM741', value: 'LM741', nums: ['3', '2', '6'], fp: DIP8_FP },
};

const REGULATORS: Record<string, { lib: string; value: string; vin: string; mid: string; vout: string; adj?: boolean }> = {
  'reg-7805': { lib: 'Regulator_Linear:L7805', value: 'L7805', vin: '1', mid: '2', vout: '3' },
  'reg-7812': { lib: 'Regulator_Linear:L7812', value: 'L7812', vin: '1', mid: '2', vout: '3' },
  // 79xx: pin 1 = GND, 2 = IN, 3 = OUT.
  'reg-7905': { lib: 'Regulator_Linear:L7905', value: 'L7905', vin: '2', mid: '1', vout: '3' },
  // LM317: pin 1 = ADJ, 2 = OUT, 3 = IN.
  'reg-lm317': { lib: 'Regulator_Linear:LM317_TO-220', value: 'LM317', vin: '3', mid: '1', vout: '2', adj: true },
};

const GATES: Record<string, GateKind> = {
  and: 'AND',
  nand: 'NAND',
  or: 'OR',
  nor: 'NOR',
  xor: 'XOR',
  xnor: 'XNOR',
  not: 'NOT',
};

// In-app 74HC pin order (pin n = index n-1), see LogicICElements.ts.
const QUAD_2IN = ['1A', '1B', '1Y', '2A', '2B', '2Y', 'GND', '3Y', '3A', '3B', '4Y', '4A', '4B', 'VCC'];
const HEX_INV = ['1A', '1Y', '2A', '2Y', '3A', '3Y', 'GND', '4Y', '4A', '5Y', '5A', '6Y', '6A', 'VCC'];
const LOGIC_ICS: Record<string, { pins: string[]; desc: string; real: boolean }> = {
  'ic-74hc00': { pins: QUAD_2IN, desc: 'Quad 2-input NAND', real: true },
  // The in-app 74HC02 uses the quad-gate pin order of the 74HC00, not the
  // real 74HC02 (1Y on pin 1), so it is not tied to the KiCad symbol.
  'ic-74hc02': { pins: QUAD_2IN, desc: 'Quad 2-input NOR (CircuitMuse pin order)', real: false },
  'ic-74hc04': { pins: HEX_INV, desc: 'Hex inverter', real: true },
  'ic-74hc08': { pins: QUAD_2IN, desc: 'Quad 2-input AND', real: true },
  'ic-74hc14': { pins: HEX_INV, desc: 'Hex Schmitt-trigger inverter', real: true },
  'ic-74hc32': { pins: QUAD_2IN, desc: 'Quad 2-input OR', real: true },
  'ic-74hc86': { pins: QUAD_2IN, desc: 'Quad 2-input XOR', real: true },
};

function logicIcRows(pins: string[]): Array<{ left: [string, string] | null; right: [string, string] | null }> {
  const num = (name: string): [string, string] => [String(pins.indexOf(name) + 1), name];
  const quad = pins.includes('1B');
  const rows: Array<{ left: [string, string] | null; right: [string, string] | null }> = [];
  const units = quad ? 4 : 6;
  for (let g = 1; g <= units; g++) {
    if (quad) {
      if (g > 1) rows.push({ left: null, right: null });
      rows.push({ left: num(`${g}A`), right: null });
      rows.push({ left: num(`${g}B`), right: num(`${g}Y`) });
    } else {
      rows.push({ left: num(`${g}A`), right: num(`${g}Y`) });
    }
  }
  return rows;
}

function namedPins(names: Array<[string, string[]]>): PinAlias[] {
  return names.map(([number, aliases]) => ({ number, aliases }));
}

function commonPartFor(id: string): PrimitiveSpec | null {
  if (id === 'rgb-led') {
    return {
      symbol: rgbLedSymbol,
      pins: namedPins([['1', ['R']], ['2', ['COM', 'K', 'C']], ['3', ['G']], ['4', ['B']]]),
      ref: 'D',
      footprint: '',
      value: () => 'RGB LED',
    };
  }
  if (id === 'buzzer') {
    return {
      symbol: buzzerSymbol,
      // Wokwi buzzer: pin 1 = negative (black), pin 2 = positive (red).
      pins: namedPins([['1', ['1', '-', '−']], ['2', ['2', '+']]]),
      ref: 'BZ',
      footprint: '',
      value: () => 'Buzzer',
    };
  }
  if (id === 'relay') {
    return {
      symbol: relaySymbol,
      pins: namedPins([['1', ['COIL+']], ['2', ['COIL-']], ['3', ['NO']], ['4', ['COM']], ['5', ['NC']]]),
      ref: 'K',
      footprint: '',
      value: (p) => `Relay ${formatValue(p.coil_voltage, '', '5')}V`,
    };
  }
  if (id === 'photoresistor-sensor') {
    return {
      symbol: ldrModuleSymbol,
      pins: namedPins([['1', ['VCC']], ['2', ['GND']], ['3', ['DO']], ['4', ['AO']]]),
      ref: 'U',
      footprint: '',
      value: () => 'LDR module',
    };
  }
  if (id === 'ntc-temperature-sensor') {
    return {
      symbol: ntcModuleSymbol,
      pins: namedPins([['1', ['GND']], ['2', ['VCC']], ['3', ['OUT']]]),
      ref: 'U',
      footprint: '',
      value: () => 'NTC module',
    };
  }
  if (id === 'tilt-switch') {
    return {
      symbol: tiltModuleSymbol,
      pins: namedPins([['1', ['GND']], ['2', ['VCC']], ['3', ['OUT']]]),
      ref: 'SW',
      footprint: '',
      value: () => 'Tilt switch',
    };
  }
  if (id === 'photodiode') {
    return {
      symbol: photodiodeSymbol,
      pins: namedPins([['1', ['C', 'K', 'cathode']], ['2', ['A', 'anode']]]),
      ref: 'D',
      footprint: '',
      value: () => 'Photodiode',
    };
  }
  const op = OPAMPS[id];
  if (op) {
    return {
      symbol: () => opampSymbol(op.lib, `Operational amplifier ${op.value}`, op.nums),
      pins: namedPins([[op.nums[0], ['IN+']], [op.nums[1], ['IN-']], [op.nums[2], ['OUT']]]),
      ref: 'U',
      footprint: op.fp,
      value: () => op.value,
    };
  }
  const reg = REGULATORS[id];
  if (reg) {
    const mid = reg.adj ? 'ADJ' : 'GND';
    return {
      symbol: () =>
        regulatorSymbol(reg.lib, `Linear voltage regulator ${reg.value}`, { vin: reg.vin, mid: reg.mid, vout: reg.vout }, mid),
      pins: namedPins([[reg.vin, ['VIN']], [reg.mid, [mid]], [reg.vout, ['VOUT']]]),
      ref: 'U',
      footprint: 'Package_TO_SOT_THT:TO-220-3_Vertical',
      value: () => reg.value,
    };
  }
  if (id === 'opto-4n25' || id === 'opto-pc817') {
    const pc = id === 'opto-pc817';
    const n = pc ? { an: '1', cat: '2', emit: '3', col: '4' } : { an: '1', cat: '2', emit: '4', col: '5' };
    return {
      symbol: () => optoSymbol(pc ? 'Isolator:PC817' : 'Isolator:4N25', `Optocoupler ${pc ? 'PC817' : '4N25'}, phototransistor output`, n),
      pins: namedPins([[n.an, ['AN']], [n.cat, ['CAT']], [n.col, ['COL']], [n.emit, ['EMIT']]]),
      ref: 'U',
      footprint: pc ? 'Package_DIP:DIP-4_W7.62mm' : 'Package_DIP:DIP-6_W7.62mm',
      value: () => (pc ? 'PC817' : '4N25'),
    };
  }
  const gm = id.match(/^logic-gate-(and|nand|or|nor|xor|xnor|not)(?:-([34]))?$/);
  if (gm) {
    const kind = GATES[gm[1]];
    const inputs = kind === 'NOT' ? 1 : Number(gm[2] ?? 2);
    const names = ['A', 'B', 'C', 'D'].slice(0, inputs);
    return {
      symbol: () => gateSymbol(kind, inputs),
      pins: namedPins([...names.map((nm, i): [string, string[]] => [String(i + 1), [nm]]), [String(inputs + 1), ['Y']]]),
      ref: 'U',
      footprint: '',
      value: () => (inputs > 2 ? `${kind}${inputs}` : kind),
    };
  }
  if (id === 'flip-flop-d') {
    // Numbered like one half of a 74LS74 (D=2, CLK=3, Q=5, ~Q=6).
    const pins = [
      { number: '2', name: 'D', side: 'left' as const },
      { number: '3', name: 'CLK', side: 'left' as const },
      { number: '5', name: 'Q', side: 'right' as const },
      { number: '6', name: 'Qbar', side: 'right' as const },
    ];
    return {
      symbol: () => flipFlopSymbol('74xx:74LS74', 'D flip-flop (one half of a 74LS74, no preset/clear)', pins),
      pins: pins.map((p) => ({ number: p.number, aliases: [p.name] })),
      ref: 'U',
      footprint: '',
      value: () => 'D flip-flop',
    };
  }
  if (id === 'flip-flop-t' || id === 'flip-flop-jk') {
    const jk = id === 'flip-flop-jk';
    const names = jk ? ['J', 'K', 'CLK', 'Q', 'Qbar'] : ['T', 'CLK', 'Q', 'Qbar'];
    const pins = names.map((name, i) => ({
      number: String(i + 1),
      name,
      side: (name === 'Q' || name === 'Qbar' ? 'right' : 'left') as 'left' | 'right',
    }));
    return {
      symbol: () => flipFlopSymbol(jk ? 'CircuitMuse:JK_FF' : 'CircuitMuse:T_FF', jk ? 'JK flip-flop' : 'T flip-flop', pins),
      pins: pins.map((p) => ({ number: p.number, aliases: [p.name] })),
      ref: 'U',
      footprint: '',
      value: () => (jk ? 'JK flip-flop' : 'T flip-flop'),
    };
  }
  const ic = LOGIC_ICS[id];
  if (ic) {
    const part = id.replace(/^ic-/, '').toUpperCase();
    const lib = ic.real ? `74xx:${part}` : `CircuitMuse:${part}`;
    return {
      symbol: () =>
        logicIcSymbol(lib, `${ic.desc} (${part})`, logicIcRows(ic.pins), String(ic.pins.indexOf('VCC') + 1), String(ic.pins.indexOf('GND') + 1)),
      pins: ic.pins.map((name, i) => ({ number: String(i + 1), aliases: [name] })),
      ref: 'U',
      footprint: DIP14_FP,
      value: () => part,
    };
  }
  if (id === '7segment') {
    return {
      symbol: sevenSegmentSymbol,
      pins: namedPins([
        ['1', ['E']],
        ['2', ['D']],
        ['3', ['COM.1', 'COM']],
        ['4', ['C']],
        ['5', ['DP']],
        ['6', ['B']],
        ['7', ['A']],
        ['8', ['COM.2']],
        ['9', ['F']],
        ['10', ['G']],
      ]),
      ref: 'U',
      footprint: '',
      value: (p) => (String(p.common ?? '').toLowerCase() === 'anode' ? '7-segment CA' : '7-segment'),
    };
  }
  if (id === 'servo') {
    return {
      symbol: servoSymbol,
      pins: namedPins([['1', ['GND']], ['2', ['V+']], ['3', ['PWM']]]),
      ref: 'M',
      footprint: '',
      value: () => 'Servo',
    };
  }
  if (id === 'stepper-motor') {
    return {
      symbol: stepperSymbol,
      pins: namedPins([['1', ['A-']], ['2', ['A+']], ['3', ['B+']], ['4', ['B-']]]),
      ref: 'M',
      footprint: '',
      value: () => 'Stepper motor',
    };
  }
  if (id === 'dip-switch-8') {
    const pins: PinAlias[] = [];
    for (let k = 1; k <= 8; k++) pins.push({ number: String(k), aliases: [`${k}a`] });
    for (let k = 8; k >= 1; k--) pins.push({ number: String(17 - k), aliases: [`${k}b`] });
    return {
      symbol: dipSwitch8Symbol,
      pins,
      ref: 'SW',
      footprint: '',
      value: () => 'DIP switch x8',
    };
  }
  if (id === 'power-supply') {
    return {
      symbol: () => sourceSymbol('dc'),
      pins: namedPins([['1', ['+', 'SIG', 'VCC']], ['2', ['−', '-', 'GND']]]),
      ref: 'V',
      footprint: '',
      value: (p) => {
        const v = formatValue(p.voltage, '', '5');
        if (String(p.mode ?? 'dc').toLowerCase() === 'ac') return `AC ${v}V ${formatValue(p.frequency, '', '50')}Hz`;
        return `${v}V DC`;
      },
    };
  }
  if (id === 'signal-generator') {
    return {
      symbol: () => sourceSymbol('sine'),
      pins: namedPins([['1', ['SIG', '+']], ['2', ['GND', '-', '−']]]),
      ref: 'V',
      footprint: '',
      value: (p) => {
        const wave = String(p.waveform ?? 'sine').toLowerCase();
        if (wave === 'dc') return `DC ${formatValue(p.offset, '', '0')}V`;
        const amp = formatValue(p.amplitude, '', '1');
        const f = formatValue(p.frequency, '', '1k');
        return `${wave === 'square' ? 'Square' : 'Sine'} ${amp}V ${f}Hz`;
      },
    };
  }
  return null;
}

/** Part pins listed in the symbol's pin order (the netlist pairs them 1:1). */
function inSymbolOrder(spec: PrimitiveSpec | null): PrimitiveSpec | null {
  if (!spec) return null;
  const order = spec.symbol().pins.map((p) => p.number);
  const pins = [...spec.pins].sort((a, b) => order.indexOf(a.number) - order.indexOf(b.number));
  return { ...spec, pins };
}

// ── Boards ────────────────────────────────────────────────────────────────

const BOARD_LIBRARY_SYMBOL: Record<string, { symbol: string; footprint: string }> = {
  'arduino-uno': { symbol: 'MCU_Module:Arduino_UNO_R3', footprint: 'Module:Arduino_UNO_R3' },
  'arduino-nano': { symbol: 'MCU_Module:Arduino_Nano_v3.x', footprint: 'Module:Arduino_Nano' },
  'raspberry-pi-pico': { symbol: 'MCU_RaspberryPi_and_Boards:Pico', footprint: '' },
  'pi-pico-w': { symbol: 'MCU_RaspberryPi_and_Boards:Pico', footprint: '' },
};

const BOARD_KIND_SET = new Set(Object.keys(BOARD_KIND_LABELS));

function isBoardKind(kind: string): boolean {
  return BOARD_KIND_SET.has(kind) || /^raspberry-pi/.test(kind);
}

function isArduinoFamily(kind: string): boolean {
  return kind === 'arduino-uno' || kind === 'arduino-nano' || kind === 'arduino-mega';
}

function isEsp32Family(kind: string): boolean {
  return /esp32/.test(kind);
}

/** Display name for a board pin: Arduino "13" → "D13", ESP32 "2" → "GPIO2". */
export function boardPinLabel(kind: string, pin: string): string {
  if (/^\d+$/.test(pin)) {
    if (isArduinoFamily(kind)) return `D${pin}`;
    if (isEsp32Family(kind)) return `GPIO${pin}`;
  }
  return pin;
}

const BOARD_GND_RE = /^(gnd|vss|ground)([._]?\d+)?$/i;

function boardPowerNet(kind: string, pin: string): PowerNet | null {
  const group = BOARD_PIN_GROUPS[kind as BoardKind] ?? BOARD_PIN_GROUPS.default;
  if (group.gnd.includes(pin) || BOARD_GND_RE.test(pin)) return 'GND';
  if (/^(5v|vbus|vusb)$/i.test(pin)) return '+5V';
  if (/^(3v3|3\.3v|3v3_out)$/i.test(pin)) return '+3V3';
  if (/^(vcc|vdd)$/i.test(pin)) return group.vcc >= 4.5 ? '+5V' : '+3V3';
  return null;
}

function isPowerishPin(name: string): boolean {
  return /^(gnd|vss|ground|5v|3v3|3\.3v|vin|vcc|vdd|vbus|vsys|vusb|aref|ioref|3v3_out|v\+|v-)([._]?\d+)?$/i.test(name);
}

// ── Helpers ───────────────────────────────────────────────────────────────

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const natural = (a: string, b: string) => collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);

function safeLibName(s: string): string {
  return s.replace(/[^A-Za-z0-9_.-]+/g, '_');
}

const POWER_ORDER: PowerNet[] = ['GND', '+5V', '+3V3'];
const POWER_KEY = (p: PowerNet) => `#PWR:${p}`;
const powerRank = (p: PowerNet | null) => (p === null ? 99 : POWER_ORDER.includes(p) ? POWER_ORDER.indexOf(p) : 10);

/** KiCad power-net name for a voltage: 9 → "+9V", 3.3 → "+3V3", -5 → "-5V". */
export function railName(volts: number): string | null {
  if (!Number.isFinite(volts) || volts === 0) return null;
  const sign = volts < 0 ? '-' : '+';
  const a = Math.abs(volts);
  const whole = Math.floor(a + 1e-9);
  const frac = Math.round((a - whole) * 100);
  const fracStr = frac === 0 ? '' : String(frac).padStart(2, '0').replace(/0$/, '');
  return `${sign}${whole}V${fracStr}`;
}

interface RailHint {
  name: string;
  /** Lower wins when several sources sit on one net. */
  rank: number;
}

/** Supply rails a part defines on its pins (named nets, not merged). */
function railHintsFor(metadataId: string, props: Record<string, unknown>): Record<string, RailHint> {
  const id = metadataId.toLowerCase();
  const reg: Record<string, string> = { 'reg-7805': '+5V', 'reg-7812': '+12V', 'reg-7905': '-5V' };
  if (reg[id]) return { VOUT: { name: reg[id], rank: 1 } };
  if (id === 'power-supply' && String(props.mode ?? 'dc').toLowerCase() !== 'ac') {
    const name = railName(Number(props.voltage ?? 5));
    return name ? { SIG: { name, rank: 2 }, '+': { name, rank: 2 } } : {};
  }
  const bat: Record<string, number> = { 'battery-9v': 9, 'battery-aa': 1.5, 'battery-coin-cell': 3 };
  if (bat[id]) {
    const name = railName(bat[id])!;
    return { '+': { name, rank: 3 }, VCC: { name, rank: 3 } };
  }
  // Basic-kit cells, packs and the bench supply (+1V5, +3V, +4V5, +6V ...).
  const kitVolts = kitSourceVolts(id, props);
  const kitRail = kitVolts === null ? null : railName(kitVolts);
  if (kitRail) return { '+': { name: kitRail, rank: id === 'bench-supply' ? 2 : 3 } };
  return {};
}

interface Draft {
  kind: PartKind;
  sourceId: string;
  type: string;
  refPrefix: string;
  value: string;
  footprint: string;
  footprintHint?: string;
  kicadSymbol: string;
  libId: string;
  description: string;
  inBom: boolean;
  canvas: { x: number; y: number };
  /** Primitive symbol, or null for box parts (built after pin union). */
  symbol: SymbolDef | null;
  pins: DraftPin[];
  boxSide?: (name: string) => 'left' | 'right';
  /** Real package pinout for box parts (boards, ICs, modules). */
  pinout?: Pinout;
  /** Breadboard pin name → supply rail it defines (battery +, regulator out). */
  rails?: Record<string, RailHint>;
}

interface DraftPin {
  number: string;
  name: string;
  type: PinType;
  aliases: string[];
  /** Unwired supply pin tied to this rail (ICs are powered implicitly). */
  implicit?: SupplyRole;
}

// ── Main ──────────────────────────────────────────────────────────────────

export function buildSchematicNetlist(input: SchematicInput): SchematicNetlist {
  const warnings: string[] = [];
  const names = input.componentNames;
  const key = (id: string, pin: string) => `${id}:${pin}`;

  // Wired pins per canvas id, in first-seen order.
  const wired = new Map<string, string[]>();
  for (const w of input.wires) {
    for (const e of [w.start, w.end]) {
      const list = wired.get(e.componentId) ?? [];
      if (!list.includes(e.pinName)) list.push(e.pinName);
      wired.set(e.componentId, list);
    }
  }

  const drafts: Draft[] = [];
  const seen = new Set<string>();

  // Boards (store boards first, then components that are really boards).
  const boardEntries: Array<{ id: string; kind: string; name?: string; x: number; y: number }> = [];
  for (const b of input.boards) {
    if (seen.has(b.id)) continue;
    seen.add(b.id);
    boardEntries.push({ id: b.id, kind: b.boardKind, name: b.name, x: b.x ?? 0, y: b.y ?? 0 });
  }
  for (const c of input.components) {
    if (seen.has(c.id) || !isBoardKind(c.metadataId)) continue;
    seen.add(c.id);
    boardEntries.push({ id: c.id, kind: c.metadataId, x: c.x ?? 0, y: c.y ?? 0 });
  }
  for (const b of boardEntries) {
    const pins = [...(wired.get(b.id) ?? [])].sort((p, q) => {
      const pp = isPowerishPin(p) ? 1 : 0;
      const qp = isPowerishPin(q) ? 1 : 0;
      return pp - qp || natural(boardPinLabel(b.kind, p), boardPinLabel(b.kind, q));
    });
    const lib = BOARD_LIBRARY_SYMBOL[b.kind];
    const label = BOARD_KIND_LABELS[b.kind as BoardKind] ?? b.kind;
    drafts.push({
      kind: 'board',
      sourceId: b.id,
      type: b.kind,
      refPrefix: 'A',
      value: b.name?.trim() || label,
      footprint: '',
      footprintHint: '',
      kicadSymbol: lib?.symbol ?? `Connector_Generic:Conn_01x${String(Math.max(1, pins.length)).padStart(2, '0')}`,
      libId: `CircuitMuse:${safeLibName(b.kind)}`,
      description: label,
      inBom: true,
      canvas: { x: b.x, y: b.y },
      symbol: null,
      pinout: BOARD_PINOUTS[b.kind],
      rails: Object.fromEntries(
        (wired.get(b.id) ?? []).filter((p) => /^vin$/i.test(p)).map((p) => [p, { name: 'VIN', rank: 4 }]),
      ),
      pins: pins.map((p) => ({
        number: '',
        name: boardPinLabel(b.kind, p),
        type: boardPowerNet(b.kind, p) ? 'passive' : 'bidirectional',
        aliases: [p],
      })),
      boxSide: (name) => (isPowerishPin(name) ? 'right' : 'left'),
    });
  }

  // Components.
  for (const c of input.components) {
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    const props = c.properties ?? {};
    const meta = c.metadataId;
    const wiredPins = wired.get(c.id) ?? [];
    const prim = choosePrimitive(primitiveFor(meta), partPinout(meta));
    if (prim) {
      const covered = new Set(prim.pins.flatMap((p) => p.aliases));
      const unmapped = wiredPins.filter((p) => !covered.has(p));
      if (unmapped.length === 0) {
        const sym = prim.symbol();
        drafts.push({
          kind: 'component',
          sourceId: c.id,
          type: meta,
          refPrefix: prim.ref,
          value: prim.value(props, meta),
          footprint: prim.footprint,
          kicadSymbol: sym.libId,
          libId: sym.libId,
          description: sym.description,
          inBom: true,
          canvas: { x: c.x ?? 0, y: c.y ?? 0 },
          symbol: sym,
          rails: railHintsFor(meta, props),
          pins: prim.pins.map((pa) => {
            const sp = sym.pins.find((s) => s.number === pa.number)!;
            const wiredHere = pa.aliases.some((a) => wiredPins.includes(a));
            return {
              number: pa.number,
              name: sp.name,
              type: sp.type,
              aliases: pa.aliases,
              ...(pa.implicit && !wiredHere ? { implicit: pa.implicit } : {}),
            };
          }),
        });
        continue;
      }
      warnings.push(`${c.id}: pins ${unmapped.join(', ')} do not match a ${meta}; drawn as a generic part`);
    }
    // Generic box: modules, ICs, instruments, unknown types.
    const unknown = names ? !(meta in names) && !prim : false;
    const isInstrument = meta.startsWith('instr-');
    const isSource = meta === 'signal-generator' || meta === 'power-supply';
    const refPrefix = isInstrument ? 'M' : unknown || isSource ? 'J' : 'U';
    const displayName = names?.[meta];
    drafts.push({
      kind: unknown ? 'unknown' : 'component',
      sourceId: c.id,
      type: meta,
      refPrefix,
      value: displayName || meta.toUpperCase(),
      footprint: '',
      kicadSymbol: '',
      libId: `CircuitMuse:${safeLibName(meta)}`,
      description: unknown ? `Unknown part "${meta}" (generic connector)` : displayName || meta,
      inBom: !isInstrument,
      canvas: { x: c.x ?? 0, y: c.y ?? 0 },
      symbol: null,
      pinout: unknown ? undefined : partPinout(meta),
      rails: railHintsFor(meta, props),
      pins: wiredPins.map((p) => ({
        number: '',
        name: p,
        type: 'passive',
        aliases: [p],
      })),
    });
  }

  // Wire endpoints pointing at ids that exist nowhere on the canvas.
  const orphanIds = [...wired.keys()].filter((id) => !seen.has(id)).sort(natural);
  for (const id of orphanIds) {
    warnings.push(`Wire endpoint references missing part "${id}"`);
    drafts.push({
      kind: 'unknown',
      sourceId: id,
      type: 'unknown',
      refPrefix: 'J',
      value: id,
      footprint: '',
      kicadSymbol: '',
      libId: `CircuitMuse:missing_${safeLibName(id)}`,
      description: `Missing part "${id}" (generic connector)`,
      inBom: true,
      canvas: { x: 0, y: 0 },
      symbol: null,
      pins: (wired.get(id) ?? []).map((p) => ({ number: '', name: p, type: 'passive', aliases: [p] })),
    });
  }

  // Box parts of the same lib id share one symbol. With a known package
  // pinout every pad becomes a pin numbered like the footprint (wired or
  // not); otherwise the wired pins go on a pin header in a stable order.
  const boxGroups = new Map<string, Draft[]>();
  for (const d of drafts) {
    if (d.symbol) continue;
    const list = boxGroups.get(d.libId) ?? [];
    list.push(d);
    boxGroups.set(d.libId, list);
  }
  for (const [libId, group] of boxGroups) {
    const first = group[0];
    const isBoard = first.kind === 'board';
    const pinout = first.pinout;
    const matches = pinout ? group.map((d) => matchPads(pinout, d.pins.flatMap((p) => p.aliases))) : [];
    if (pinout && matches.every((m) => m !== null)) {
      const n = pinout.pads.length;
      const half = Math.ceil(n / 2);
      const typeOf = (i: number): PinType => {
        const pad = pinout.pads[i];
        if (!isBoard || pad.nc) return 'passive';
        return pad.aliases.some((a) => boardPowerNet(first.type, a)) ? 'passive' : 'bidirectional';
      };
      // Boards: signals left, supplies right. Chips: DIP order (pad 1 top
      // left, down the left side and back up the right side).
      const order = isBoard
        ? pinout.pads.map((_, i) => i)
        : [...Array(half).keys(), ...[...Array(n - half).keys()].map((k) => n - 1 - k)];
      const specs: BoxPinSpec[] = order.map((i) => {
        const pad = pinout.pads[i];
        const side = isBoard && first.boxSide ? first.boxSide(pad.name) : i < half ? 'left' : 'right';
        return { number: pad.number, name: pad.name, side, type: typeOf(i) };
      });
      const sym = boxSymbol(libId, first.refPrefix, first.description, specs);
      group.forEach((d, gi) => {
        const m = matches[gi]!;
        // Pins in symbol order (the schematic view walks both in step).
        d.pins = sym.pins.map((sp) => {
          const i = Number(sp.number) - 1;
          const pad = pinout.pads[i];
          const aliases = m.get(pad.number) ?? [];
          return {
            number: pad.number,
            name: pad.name,
            type: typeOf(i),
            aliases,
            // Unwired supply pins: IC rails, and a board's extra GND pads
            // (one net inside the module anyway).
            implicit:
              aliases.length > 0
                ? undefined
                : (pad.supply ??
                  (isBoard && !pad.nc && pad.aliases.some((a) => powerFamily(a) === 'GND') ? 'GND' : undefined)),
          };
        });
        d.symbol = sym;
        d.footprint = pinout.footprint;
        d.footprintHint = pinout.note ?? '';
        if (!d.kicadSymbol) d.kicadSymbol = `Connector_Generic:Conn_01x${String(Math.max(1, n)).padStart(2, '0')}`;
      });
      continue;
    }
    if (pinout) {
      warnings.push(`${first.type}: wired pins do not all match the real pinout; exported on a pin header`);
    }
    const names: string[] = [];
    for (const d of group) for (const p of d.pins) if (!names.includes(p.name)) names.push(p.name);
    names.sort((p, q) => {
      if (!isBoard) return natural(p, q);
      return (isPowerishPin(p) ? 1 : 0) - (isPowerishPin(q) ? 1 : 0) || natural(p, q);
    });
    const specs: BoxPinSpec[] = names.map((name, i) => {
      const own = group.flatMap((d) => d.pins).find((p) => p.name === name);
      const side = first.boxSide ? first.boxSide(name) : i < Math.ceil(names.length / 2) ? 'left' : 'right';
      return { number: String(i + 1), name, side, type: own?.type };
    });
    const description = isBoard ? `${first.description} (pins used in this circuit)` : first.description;
    const sym = boxSymbol(libId, first.refPrefix, description, specs);
    for (const d of group) {
      // Re-key this part's pins to the shared symbol (adds unwired ones).
      const aliasByName = new Map(d.pins.map((p) => [p.name, p.aliases]));
      d.pins = sym.pins.map((sp) => ({
        number: sp.number,
        name: sp.name,
        type: sp.type,
        aliases: aliasByName.get(sp.name) ?? [],
      }));
      d.symbol = sym;
      d.description = description;
      d.footprint = headerFootprint(sym.pins.length);
      if (!d.kicadSymbol) {
        d.kicadSymbol = `Connector_Generic:Conn_01x${String(Math.max(1, sym.pins.length)).padStart(2, '0')}`;
      }
    }
  }

  // ── References ──────────────────────────────────────────────────────────
  const counters = new Map<string, number>();
  const refs = drafts.map((d) => {
    const n = (counters.get(d.refPrefix) ?? 0) + 1;
    counters.set(d.refPrefix, n);
    return `${d.refPrefix}${n}`;
  });

  // ── Connectivity ────────────────────────────────────────────────────────
  const uf = new UnionFind();
  for (const w of input.wires) {
    uf.union(key(w.start.componentId, w.start.pinName), key(w.end.componentId, w.end.pinName));
  }
  // Pins that are one schematic pin (e.g. push-button legs) are one node.
  for (const d of drafts) {
    for (const p of d.pins) {
      const present = p.aliases.filter((a) => uf.has(key(d.sourceId, a)));
      for (let i = 1; i < present.length; i++) uf.union(key(d.sourceId, present[0]), key(d.sourceId, present[i]));
    }
  }
  // Power rails.
  for (const d of drafts) {
    for (const p of d.pins) {
      for (const a of p.aliases) {
        const k = key(d.sourceId, a);
        if (!uf.has(k)) continue;
        let pwr: PowerNet | null = null;
        if (d.kind === 'board') pwr = boardPowerNet(d.type, a);
        else if (!d.type.startsWith('instr-') && GROUND_PIN_RE.test(a)) pwr = 'GND';
        if (pwr) uf.union(k, POWER_KEY(pwr));
      }
    }
  }
  // Unwired IC supply pins go to GND and the logic rail (+5V unless the
  // circuit only has a 3.3 V rail), as the simulator powers them implicitly.
  const logicRail: PowerNet = uf.has(POWER_KEY('+3V3')) && !uf.has(POWER_KEY('+5V')) ? '+3V3' : '+5V';
  for (const d of drafts) {
    for (const p of d.pins) {
      if (!p.implicit) continue;
      const alias = `#${p.implicit}:${p.number}`;
      p.aliases = [alias];
      uf.union(key(d.sourceId, alias), POWER_KEY(p.implicit === 'GND' ? 'GND' : logicRail));
    }
  }

  // Group pins by UF root.
  const rootOf = (k: string) => uf.find(k);
  const pinNode = (d: Draft, p: Draft['pins'][number]): string | null => {
    for (const a of p.aliases) {
      const k = key(d.sourceId, a);
      if (uf.has(k)) return rootOf(k);
    }
    return null;
  };
  interface Group {
    root: string;
    nodes: Array<{ di: number; pin: Draft['pins'][number] }>;
  }
  const groups = new Map<string, Group>();
  drafts.forEach((d, di) => {
    for (const p of d.pins) {
      const root = pinNode(d, p);
      if (!root) continue;
      let g = groups.get(root);
      if (!g) {
        g = { root, nodes: [] };
        groups.set(root, g);
      }
      g.nodes.push({ di, pin: p });
    }
  });

  // ── Net names ───────────────────────────────────────────────────────────
  const powerRoots = new Map<string, PowerNet[]>();
  for (const pwr of POWER_ORDER) {
    const k = POWER_KEY(pwr);
    if (!uf.has(k)) continue;
    const r = rootOf(k);
    const list = powerRoots.get(r) ?? [];
    list.push(pwr);
    powerRoots.set(r, list);
  }
  for (const list of powerRoots.values()) {
    if (list.length > 1) warnings.push(`Supply short: ${list.join(' and ')} are wired together`);
  }

  const sortedGroups = [...groups.values()].sort((a, b) => {
    const ka = minNodeKey(a, refs);
    const kb = minNodeKey(b, refs);
    return natural(ka, kb);
  });
  const used = new Set<string>(POWER_ORDER);
  const netName = new Map<string, { name: string; power: PowerNet | null }>();
  // Power nets.
  for (const g of sortedGroups) {
    const pw = powerRoots.get(g.root);
    if (pw) netName.set(g.root, { name: pw[0], power: pw[0] });
  }
  // Supply rails defined by parts (battery +9V, regulator +5V, board VIN),
  // when that name is still free: they are not merged with anything.
  for (const g of sortedGroups) {
    if (netName.has(g.root)) continue;
    let best: RailHint | null = null;
    for (const n of g.nodes) {
      const rails = drafts[n.di].rails;
      if (!rails) continue;
      for (const a of n.pin.aliases) {
        const h = rails[a];
        if (h && (!best || h.rank < best.rank)) best = h;
      }
    }
    if (!best || used.has(best.name)) continue;
    used.add(best.name);
    netName.set(g.root, { name: best.name, power: best.name });
  }
  // Board-pin named nets.
  for (const g of sortedGroups) {
    if (netName.has(g.root)) continue;
    const boardNodes = g.nodes
      .filter((n) => drafts[n.di].kind === 'board')
      .sort((a, b) => a.di - b.di || natural(a.pin.name, b.pin.name));
    if (boardNodes.length === 0) continue;
    const first = boardNodes[0];
    let name = first.pin.name;
    if (used.has(name)) name = `${refs[first.di]}_${first.pin.name}`;
    let n = 2;
    while (used.has(name)) name = `${refs[first.di]}_${first.pin.name}_${n++}`;
    used.add(name);
    netName.set(g.root, { name, power: null });
  }
  // Everything else: KiCad-style "Net-(R1-Pad2)".
  for (const g of sortedGroups) {
    if (netName.has(g.root)) continue;
    const first = [...g.nodes].sort((a, b) => natural(refs[a.di], refs[b.di]) || natural(a.pin.number, b.pin.number))[0];
    let name = `Net-(${refs[first.di]}-Pad${first.pin.number})`;
    let n = 2;
    while (used.has(name)) name = `Net-(${refs[first.di]}-Pad${first.pin.number})_${n++}`;
    used.add(name);
    netName.set(g.root, { name, power: null });
  }

  // ── Assemble ────────────────────────────────────────────────────────────
  const parts: SchPart[] = drafts.map((d, di) => ({
    ref: refs[di],
    value: d.value,
    footprint: d.footprint,
    footprintHint: d.footprintHint ?? '',
    kicadSymbol: d.kicadSymbol,
    libId: d.libId,
    symbol: d.symbol!,
    kind: d.kind,
    sourceId: d.sourceId,
    type: d.type,
    description: d.description,
    inBom: d.inBom,
    canvas: d.canvas,
    pins: d.pins.map((p) => {
      const root = pinNode(d, p);
      return {
        number: p.number,
        name: p.name,
        type: p.type,
        net: root ? netName.get(root)!.name : null,
        circuitPins: p.aliases.filter((a) => !a.startsWith('#') && uf.has(key(d.sourceId, a))),
      };
    }),
  }));

  const netList = sortedGroups.map((g) => {
    const info = netName.get(g.root)!;
    return {
      name: info.name,
      power: info.power,
      nodes: g.nodes
        .map((n) => ({ ref: refs[n.di], pin: n.pin.number, pinName: n.pin.name, pinType: n.pin.type }))
        .sort((a, b) => natural(a.ref, b.ref) || natural(a.pin, b.pin)),
    };
  });
  netList.sort((a, b) => {
    return powerRank(a.power) - powerRank(b.power) || natural(a.name, b.name);
  });
  const nets: SchNet[] = netList.map((n, i) => ({ code: i + 1, ...n }));

  const endpointNet = new Map<string, string>();
  for (const w of input.wires) {
    for (const e of [w.start, w.end]) {
      const k = key(e.componentId, e.pinName);
      const info = netName.get(rootOf(k));
      if (info) endpointNet.set(k, info.name);
    }
  }

  return { parts, nets, endpointNet, warnings };
}

function minNodeKey(g: { nodes: Array<{ di: number; pin: { number: string } }> }, refs: string[]): string {
  let best = '';
  for (const n of g.nodes) {
    const k = `${refs[n.di]}.${n.pin.number}`;
    if (!best || natural(k, best) < 0) best = k;
  }
  return best;
}
