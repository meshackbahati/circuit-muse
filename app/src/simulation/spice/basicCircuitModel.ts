/**
 * Basic-electricity kit — electrical models + SPICE mappers.
 *
 * School physics parts (cells, bulbs, switches, fuse, rheostat, motor, …)
 * that run with NO microcontroller. Everything here is pure: the runtime
 * visuals (glow, spin, warnings) live in simulation/parts/BasicCircuitParts.ts
 * and only read the solved node voltages / branch currents.
 *
 * Pin conventions
 *   sources:  '+' and '−' (U+2212, same as the existing 9 V battery; '-' accepted)
 *   2-pin loads / switches / fuse: '1' and '2'
 *   SPDT: 'COM', 'A', 'B'      rheostat: 'A', 'B' (track ends), 'W' (slider)
 */
import type { ComponentForSpice } from './types';
import { isLatched } from './basicLatch';

type Lookup = (pin: string) => string | null;
type Emission = { cards: string[]; modelsUsed: Set<string> } | null;
type Mapper = (comp: ComponentForSpice, net: Lookup) => Emission;

export const OPEN_OHMS = 1e9;
export const CLOSED_OHMS = 0.01;

/** Parse a property as a finite number, falling back to `def`. */
export function num(v: unknown, def: number): number {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
  return Number.isFinite(n) ? n : def;
}

const on = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true';

// ── Cells and batteries ────────────────────────────────────────────────────

/** Nominal EMF (V) and internal resistance (Ω) for each cell type. */
export const CELL_TYPES: Record<string, { v: number; r: number }> = {
  'cell-aa': { v: 1.5, r: 0.1 },
  'cell-aaa': { v: 1.5, r: 0.15 },
  'cell-c': { v: 1.5, r: 0.08 },
  'cell-d': { v: 1.5, r: 0.05 },
  'cell-nimh': { v: 1.2, r: 0.05 },
  'cell-cr2032': { v: 3, r: 15 },
  'cell-18650': { v: 3.7, r: 0.05 },
};

/** EMF + internal resistance for any kit source, honouring user properties. */
export function sourceParams(
  metadataId: string,
  props: Record<string, unknown>,
): { emf: number; r: number } | null {
  if (metadataId in CELL_TYPES) {
    const d = CELL_TYPES[metadataId];
    return {
      emf: num(props.voltage, d.v),
      r: Math.max(1e-3, num(props.internalResistance, d.r)),
    };
  }
  if (metadataId === 'cell-pack') {
    const n = Math.min(6, Math.max(1, Math.round(num(props.cells, 2))));
    return { emf: 1.5 * n, r: 0.1 * n };
  }
  if (metadataId === 'lead-acid-battery') {
    return { emf: num(props.voltage, 6), r: Math.max(1e-3, num(props.internalResistance, 0.02)) };
  }
  if (metadataId === 'battery-9v') return { emf: 9, r: 1.5 };
  if (metadataId === 'battery-aa') return { emf: 1.5, r: 0.15 };
  if (metadataId === 'battery-coin-cell') return { emf: 3, r: 10 };
  return null;
}

/**
 * A source counts as shorted / overloaded when it delivers more than half
 * its short-circuit current (V/r) — i.e. more than half the EMF is lost
 * inside the cell. Equivalent to "the load resistance is below r".
 */
export function isShorted(currentA: number, emf: number, r: number): boolean {
  return Math.abs(currentA) * r > 0.5 * emf;
}

function srcPins(net: Lookup): [string, string] | null {
  const pos = net('+');
  const neg = net('−') ?? net('-');
  return pos && neg ? [pos, neg] : null;
}

const cellMapper: Mapper = (comp, net) => {
  const pins = srcPins(net);
  const p = sourceParams(comp.metadataId, comp.properties);
  if (!pins || !p) return null;
  return {
    cards: [
      `V_${comp.id} ${pins[0]} ${comp.id}_int DC ${p.emf}`,
      `R_${comp.id}_r ${comp.id}_int ${pins[1]} ${p.r}`,
    ],
    modelsUsed: new Set(),
  };
};

// ── Bench DC power supply (constant voltage, constant-current limit) ───────
// A current source (= the limit) feeds the output; a near-ideal diode clamps
// the output to the set voltage. Light load: the surplus flows into the clamp
// (CV mode). Heavy load: the clamp turns off and the output sags so the load
// gets exactly the limit (CC mode) — what a real bench supply does.
export const SUPPLY_CLAMP_MODEL = '.model DSUPCLAMP D(Is=1e-14 N=0.02)';

export function supplyParams(props: Record<string, unknown>): { v: number; limit: number } {
  return {
    v: Math.max(0, num(props.voltage, 3)),
    limit: Math.max(0.001, num(props.currentLimit, 1)),
  };
}

const supplyMapper: Mapper = (comp, net) => {
  const pins = srcPins(net);
  if (!pins) return null;
  const { v, limit } = supplyParams(comp.properties);
  const [pos, neg] = pins;
  return {
    cards: [
      `I_${comp.id}_lim ${neg} ${pos} DC ${limit}`,
      `D_${comp.id}_cl ${pos} ${comp.id}_cl DSUPCLAMP`,
      `V_${comp.id} ${comp.id}_cl ${neg} DC ${v}`,
      `R_${comp.id}_leak ${pos} ${neg} 1Meg`,
    ],
    modelsUsed: new Set([SUPPLY_CLAMP_MODEL]),
  };
};

// ── Solar cell (small 4-cell panel) ────────────────────────────────────────
// Photo-current ∝ light, diode junction (N=4 → four 0.5 V cells in series),
// so open-circuit voltage ≈ 2 V in full sun and falls (logarithmically) as
// the light dims; short-circuit current falls linearly.
export const SOLAR_MODEL = '.model DSOLAR D(Is=1e-9 N=4)';
export const SOLAR_ISC_FULL = 0.3;

const solarMapper: Mapper = (comp, net) => {
  const pins = srcPins(net);
  if (!pins) return null;
  const light = Math.min(100, Math.max(0, num(comp.properties.light, 100)));
  const iph = (SOLAR_ISC_FULL * light) / 100;
  const j = `${comp.id}_j`;
  return {
    cards: [
      `I_${comp.id}_ph ${pins[1]} ${j} DC ${iph}`,
      `D_${comp.id} ${j} ${pins[1]} DSOLAR`,
      `R_${comp.id}_sh ${j} ${pins[1]} 1k`,
      `R_${comp.id}_s ${j} ${pins[0]} 0.5`,
    ],
    modelsUsed: new Set([SOLAR_MODEL]),
  };
};

// ── Bulbs ──────────────────────────────────────────────────────────────────

/** Typical rated power for each standard bulb voltage (used for 'auto'). */
export const BULB_DEFAULT_POWER: Record<string, number> = {
  '1.5': 0.3,
  '2.5': 0.5,
  '3.5': 0.7,
  '6': 3,
  '12': 5,
};

export function bulbRating(
  metadataId: string,
  props: Record<string, unknown>,
): { v: number; p: number } {
  const torch = metadataId === 'bulb-torch';
  const v = num(props.ratedVoltage, torch ? 2.5 : 2.5);
  const rawP = props.ratedPower;
  const auto = rawP === undefined || rawP === '' || rawP === 'auto';
  const p = auto ? (torch ? 0.3 : (BULB_DEFAULT_POWER[String(v)] ?? 0.5)) : num(rawP, 0.5);
  return { v, p: Math.max(1e-3, p) };
}

/** Hot filament resistance R = V² / P. */
export function bulbResistance(metadataId: string, props: Record<string, unknown>): number {
  const { v, p } = bulbRating(metadataId, props);
  return Math.max(0.01, (v * v) / p);
}

/** Power above this multiple of the rating burns the filament out. */
export const BULB_BLOW_RATIO = 1.6;

/** Glow 0…1.6 = actual power / rated power (1 = full rated brightness). */
export function bulbBrightness(powerW: number, ratedW: number): number {
  if (!Number.isFinite(powerW) || ratedW <= 0) return 0;
  return Math.min(BULB_BLOW_RATIO, Math.max(0, powerW / ratedW));
}

export function bulbShouldBlow(powerW: number, ratedW: number): boolean {
  return powerW > BULB_BLOW_RATIO * ratedW;
}

const twoPins = (net: Lookup, a = '1', b = '2'): [string, string] | null => {
  const x = net(a);
  const y = net(b);
  return x && y ? [x, y] : null;
};

const res = (comp: ComponentForSpice, pins: [string, string], ohms: number, tag = ''): Emission => ({
  cards: [`R_${comp.id}${tag} ${pins[0]} ${pins[1]} ${ohms}`],
  modelsUsed: new Set(),
});

const bulbMapper: Mapper = (comp, net) => {
  const pins = twoPins(net);
  if (!pins) return null;
  const ohms = isLatched(comp.id) ? OPEN_OHMS : bulbResistance(comp.metadataId, comp.properties);
  return res(comp, pins, ohms);
};

// ── Motor, buzzer, heater ──────────────────────────────────────────────────

export function motorParams(props: Record<string, unknown>): { r: number; rated: number } {
  return { r: Math.max(0.1, num(props.resistance, 10)), rated: Math.max(0.1, num(props.ratedVoltage, 3)) };
}

/** Signed speed (−1.5…1.5): 1 = full rated speed, sign = direction. */
export function motorSpeed(volts: number, ratedV: number): number {
  if (!Number.isFinite(volts)) return 0;
  const s = volts / ratedV;
  return Math.abs(s) < 0.1 ? 0 : Math.max(-1.5, Math.min(1.5, s)); // stalls below ~10 %
}

export const BUZZER_OHMS = 200;
export const BUZZER_MIN_VOLTS = 1;

export function heaterParams(props: Record<string, unknown>): { r: number; p: number } {
  return { r: Math.max(0.01, num(props.resistance, 5)), p: Math.max(0.01, num(props.ratedPower, 2)) };
}

// ── Switches, fuse, rheostat ───────────────────────────────────────────────

/** Is a kit switch currently conducting (between its 1 and 2 pins)? */
export function switchClosed(metadataId: string, props: Record<string, unknown>): boolean {
  if (metadataId === 'push-make') return on(props.pressed);
  if (metadataId === 'push-break') return !on(props.pressed);
  return on(props.value);
}

export function fuseRating(props: Record<string, unknown>): number {
  return Math.max(0.01, num(props.rating, 1));
}
export const FUSE_OHMS = 0.05;

export function rheostatParams(props: Record<string, unknown>): { r: number; pos: number } {
  return {
    r: Math.max(0.1, num(props.resistance, 50)),
    pos: Math.min(100, Math.max(0, num(props.position, 50))) / 100,
  };
}

const MAPPERS: Record<string, Mapper> = {
  'cell-pack': cellMapper,
  'lead-acid-battery': cellMapper,
  'bench-supply': supplyMapper,
  'solar-cell': solarMapper,
  bulb: bulbMapper,
  'bulb-torch': bulbMapper,
  'dc-motor': (comp, net) => {
    const pins = twoPins(net);
    return pins ? res(comp, pins, motorParams(comp.properties).r) : null;
  },
  'buzzer-dc': (comp, net) => {
    const pins = twoPins(net, '+', '−') ?? twoPins(net, '+', '-');
    return pins ? res(comp, pins, BUZZER_OHMS) : null;
  },
  heater: (comp, net) => {
    const pins = twoPins(net);
    return pins ? res(comp, pins, heaterParams(comp.properties).r) : null;
  },
  'switch-spst': switchMapper,
  'switch-knife': switchMapper,
  'push-make': switchMapper,
  'push-break': switchMapper,
  'switch-spdt': (comp, net) => {
    const com = net('COM');
    if (!com) return null;
    const toB = on(comp.properties.value);
    const cards: string[] = [];
    const a = net('A');
    const b = net('B');
    if (a) cards.push(`R_${comp.id}_a ${com} ${a} ${toB ? OPEN_OHMS : CLOSED_OHMS}`);
    if (b) cards.push(`R_${comp.id}_b ${com} ${b} ${toB ? CLOSED_OHMS : OPEN_OHMS}`);
    return cards.length ? { cards, modelsUsed: new Set() } : null;
  },
  fuse: (comp, net) => {
    const pins = twoPins(net);
    if (!pins) return null;
    const mid = `${comp.id}_m`;
    return {
      cards: [
        `V_${comp.id}_sense ${pins[0]} ${mid} DC 0`,
        `R_${comp.id} ${mid} ${pins[1]} ${isLatched(comp.id) ? OPEN_OHMS : FUSE_OHMS}`,
      ],
      modelsUsed: new Set(),
    };
  },
  rheostat: (comp, net) => {
    const { r, pos } = rheostatParams(comp.properties);
    const a = net('A');
    const b = net('B');
    const w = net('W');
    const cards: string[] = [];
    if (a && w) cards.push(`R_${comp.id}_aw ${a} ${w} ${Math.max(CLOSED_OHMS, pos * r)}`);
    if (w && b) cards.push(`R_${comp.id}_wb ${w} ${b} ${Math.max(CLOSED_OHMS, (1 - pos) * r)}`);
    if (!w && a && b) cards.push(`R_${comp.id} ${a} ${b} ${r}`);
    return cards.length ? { cards, modelsUsed: new Set() } : null;
  },
};

function switchMapper(comp: ComponentForSpice, net: Lookup): Emission {
  const pins = twoPins(net);
  if (!pins) return null;
  return res(comp, pins, switchClosed(comp.metadataId, comp.properties) ? CLOSED_OHMS : OPEN_OHMS);
}

for (const id of Object.keys(CELL_TYPES)) MAPPERS[id] = cellMapper;

/** SPICE mappers for every basic-kit part, merged into componentToSpice. */
export const BASIC_CIRCUIT_MAPPERS: Readonly<Record<string, Mapper>> = MAPPERS;

/** Sources whose − terminal may serve as ground in a board-less circuit. */
export function isGroundableSource(metadataId: string): boolean {
  return (
    metadataId in CELL_TYPES ||
    metadataId === 'cell-pack' ||
    metadataId === 'lead-acid-battery' ||
    metadataId === 'bench-supply' ||
    metadataId === 'solar-cell'
  );
}

/** metadataIds of every kit power source (for warnings / tests). */
export const BASIC_SOURCE_IDS: readonly string[] = [
  ...Object.keys(CELL_TYPES),
  'cell-pack',
  'lead-acid-battery',
];
