/**
 * Readable probe points for the oscilloscope.
 *
 * The SPICE solve knows nets as `n0`, `n1`, ... which mean nothing to a
 * student. This module groups every wired pin by net and names each net
 * after the parts on it ("LED1 anode · R1 pin 2"), and lists two-terminal
 * parts so the scope can show the voltage across them.
 */
import type { ProbePoint } from '../simulation/spice/probes';

export interface ProbeComponent {
  id: string;
  metadataId: string;
  properties?: Record<string, unknown>;
}

export interface ProbeBoard {
  id: string;
  /** Short readable board name, e.g. "Uno". */
  name: string;
}

/** One selectable net. `point` is the pin the channel binds to. */
export interface NetTarget {
  net: string;
  label: string;
  point: ProbePoint;
}

/** Voltage across a part: plus pin measured against minus pin. */
export interface AcrossTarget {
  componentId: string;
  label: string;
  plus: ProbePoint;
  minus: ProbePoint;
}

const PREFIX_RULES: Array<[RegExp, string]> = [
  [/^instr-voltmeter/, 'VM'],
  [/^instr-ammeter/, 'AM'],
  [/^instr-/, 'M'],
  [/resistor|potentiometer|ntc/, 'R'],
  [/capacitor/, 'C'],
  [/inductor/, 'L'],
  [/^led/, 'LED'],
  [/diode|zener/, 'D'],
  [/^bjt|^mosfet/, 'Q'],
  [/^opamp|^reg-|^logic-gate|chip|^opto|driver/, 'U'],
  [/battery|cell/, 'BAT'],
  [/power-supply/, 'PSU'],
  [/signal-generator/, 'GEN'],
  [/bulb|lamp/, 'LAMP'],
  [/switch|button/, 'SW'],
  [/buzzer/, 'BZ'],
  [/motor|servo/, 'M'],
];

function prefixFor(metadataId: string): string {
  for (const [re, prefix] of PREFIX_RULES) if (re.test(metadataId)) return prefix;
  const word = metadataId.split('-')[0] ?? 'X';
  return word.slice(0, 4).toUpperCase() || 'X';
}

/**
 * Reference designators in canvas order: the first resistor is R1, the
 * second R2, and so on. A user-set `label` property wins.
 */
export function referenceNames(components: ProbeComponent[]): Map<string, string> {
  const counters = new Map<string, number>();
  const names = new Map<string, string>();
  for (const c of components) {
    const label = c.properties?.label;
    const prefix = prefixFor(c.metadataId);
    const next = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, next);
    names.set(c.id, typeof label === 'string' && label.trim() ? label.trim() : `${prefix}${next}`);
  }
  return names;
}

/** Plain-language pin name: LED "A" becomes "anode", "1" becomes "pin 1". */
export function pinDisplayName(metadataId: string, pinName: string): string {
  const polar = /^led|diode|zener/.test(metadataId);
  if (polar && pinName === 'A') return 'anode';
  if (polar && (pinName === 'C' || pinName === 'K')) return 'cathode';
  if (/signal-generator/.test(metadataId) && pinName === 'SIG') return 'output';
  if (/^\d+$/.test(pinName)) return `pin ${pinName}`;
  if (pinName === '-') return '−';
  return pinName;
}

function pointLabel(
  point: ProbePoint,
  componentsById: Map<string, ProbeComponent>,
  refNames: Map<string, string>,
  boardsById: Map<string, ProbeBoard>,
): string | null {
  const board = boardsById.get(point.componentId);
  if (board) return `${board.name} ${point.pinName}`;
  const comp = componentsById.get(point.componentId);
  if (!comp) return null;
  const ref = refNames.get(comp.id) ?? comp.id;
  return `${ref} ${pinDisplayName(comp.metadataId, point.pinName)}`;
}

function parsePinKey(key: string): ProbePoint | null {
  const idx = key.lastIndexOf(':');
  if (idx <= 0) return null;
  return { componentId: key.slice(0, idx), pinName: key.slice(idx + 1) };
}

/** Rank pins so the most telling one names the net (parts before meters). */
function pointRank(point: ProbePoint, componentsById: Map<string, ProbeComponent>): number {
  const comp = componentsById.get(point.componentId);
  if (!comp) return 2; // board pin
  if (comp.metadataId.startsWith('instr-')) return 3;
  if (/signal-generator|power-supply|battery|cell/.test(comp.metadataId)) return 0;
  return 1;
}

/**
 * List every solved net with a readable name. Ground comes first, then the
 * nets in order of their best-ranked pin. Each label joins up to two pins.
 */
export function listNetTargets(
  pinNetMap: Map<string, string>,
  components: ProbeComponent[],
  boards: ProbeBoard[] = [],
): NetTarget[] {
  const componentsById = new Map(components.map((c) => [c.id, c]));
  const boardsById = new Map(boards.map((b) => [b.id, b]));
  const refNames = referenceNames(components);
  const byNet = new Map<string, ProbePoint[]>();
  for (const [key, net] of pinNetMap) {
    const point = parsePinKey(key);
    if (!point) continue;
    if (!componentsById.has(point.componentId) && !boardsById.has(point.componentId)) continue;
    const list = byNet.get(net) ?? [];
    list.push(point);
    byNet.set(net, list);
  }

  const targets: Array<NetTarget & { rank: number }> = [];
  for (const [net, points] of byNet) {
    points.sort((a, b) => pointRank(a, componentsById) - pointRank(b, componentsById));
    const names = points
      .map((p) => pointLabel(p, componentsById, refNames, boardsById))
      .filter((n): n is string => !!n);
    const unique = [...new Set(names)];
    let label = unique.slice(0, 2).join(' · ');
    if (unique.length > 2) label += ` +${unique.length - 2}`;
    if (net === '0') label = `Ground (0 V)${label ? ` · ${label}` : ''}`;
    else if (net === 'vcc_rail') label = `Supply rail · ${label}`;
    targets.push({
      net,
      label,
      point: points[0],
      rank: net === '0' ? -1 : pointRank(points[0], componentsById),
    });
  }
  targets.sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label));
  return targets.map(({ rank: _rank, ...t }) => t);
}

/**
 * Two-terminal parts whose pins sit on two different nets, for the
 * "voltage across" probe. The first pin (by the part's own pin order)
 * is the plus side.
 */
export function listAcrossTargets(
  pinNetMap: Map<string, string>,
  components: ProbeComponent[],
): AcrossTarget[] {
  const refNames = referenceNames(components);
  const pinsByComp = new Map<string, Array<{ pin: string; net: string }>>();
  for (const [key, net] of pinNetMap) {
    const point = parsePinKey(key);
    if (!point) continue;
    const list = pinsByComp.get(point.componentId) ?? [];
    if (!list.some((p) => p.pin === point.pinName)) list.push({ pin: point.pinName, net });
    pinsByComp.set(point.componentId, list);
  }
  const out: AcrossTarget[] = [];
  for (const comp of components) {
    if (comp.metadataId.startsWith('instr-')) continue;
    const pins = pinsByComp.get(comp.id);
    if (!pins || pins.length !== 2 || pins[0].net === pins[1].net) continue;
    // Keep conventional orientation: anode / + / pin 1 is the plus side.
    const order = ['A', '+', '1', 'SIG'];
    pins.sort((a, b) => {
      const ia = order.indexOf(a.pin);
      const ib = order.indexOf(b.pin);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    out.push({
      componentId: comp.id,
      label: `Across ${refNames.get(comp.id) ?? comp.id}`,
      plus: { componentId: comp.id, pinName: pins[0].pin },
      minus: { componentId: comp.id, pinName: pins[1].pin },
    });
  }
  return out;
}

/**
 * Pick a sensible first probe for a circuit with no board: the net with the
 * largest swing in the transient record, else the highest DC voltage.
 */
export function pickDefaultNet(
  targets: NetTarget[],
  nodeVoltages: Record<string, number>,
  nodeWaves?: Map<string, number[]>,
): NetTarget | null {
  let best: NetTarget | null = null;
  let bestScore = -Infinity;
  for (const t of targets) {
    if (t.net === '0') continue;
    let score = Math.abs(nodeVoltages[t.net] ?? 0);
    const wave = nodeWaves?.get(t.net);
    if (wave && wave.length > 0) {
      let lo = Infinity;
      let hi = -Infinity;
      for (const v of wave) {
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      score += (hi - lo) * 10; // a moving signal beats a static rail
    }
    if (score > bestScore) {
      bestScore = score;
      best = t;
    }
  }
  return best;
}
