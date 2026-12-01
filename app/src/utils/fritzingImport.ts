/**
 * Fritzing .fzz file import.
 *
 * A .fzz is a ZIP holding the sketch XML (.fz), the Arduino program(s) it
 * references and any custom part files (.fzp). In the .fz:
 *
 *   <instances>
 *     <instance moduleIdRef="ResistorModuleID" modelIndex="5797">
 *       <property name="resistance" value="220Ω"/>
 *       <title>R1</title>
 *       <views><breadboardView>
 *         <geometry x=".." y=".."><transform m11 m12 m21 m22 .../></geometry>
 *         <connectors><connector connectorId="connector0">
 *           <connects><connect connectorId="pin13J" modelIndex="5800"/></connects>
 *         </connector></connectors>
 *       </breadboardView></views>
 *     </instance>
 *     <instance moduleIdRef="WireModuleID" ...>   ← breadboard wires are parts too
 *     <instance moduleIdRef="BreadboardModuleID" ...>   ← strips join holes
 *   </instances>
 *   <programs><program language="Arduino">Blink.ino</program></programs>
 *
 * Connectivity is rebuilt as nets: every <connect> joins two connectors, a
 * wire joins its two ends, and a breadboard joins all holes on the same strip
 * or rail (its bus). Each net then becomes a chain of CircuitMuse wires
 * between the real part pins on it. Fritzing connector ids (`connector56`)
 * are translated with static tables for the core parts, or with the names in
 * a custom part's .fzp when the .fzz carries one. The breadboard view is used;
 * the schematic view is the fallback when the breadboard view has no wiring.
 * Parts or pins we can't map are skipped and reported in `warnings`.
 *
 * A simplified layout (`<wire fromPart= fromConnectorId= toPart= toConnectorId=>`
 * and `<program><code>…</code></program>`) is also accepted.
 */

import JSZip from 'jszip';
import type { BoardKind } from '../types/board';
import type { Wire } from '../types/wire';
import {
  applyProjectPayload,
  boardFileGroupId,
  normalizeProjectPayload,
  VlxParseError,
  VLX_FORMAT,
  VLX_VERSION,
  type VlxPayload,
} from './vlxFile';

/** Fritzing breadboard coordinates are a bit larger than our canvas units. */
const SCALE = 0.75;

/** Fritzing connector id (+ its .fzp name, if known) → CircuitMuse pin name. */
type PinResolver = (connectorId: string, name: string | undefined) => string | undefined;

type PartMapping =
  | { kind: 'board'; boardKind: BoardKind }
  | { kind: 'component'; metadataId: string; pin?: PinResolver }
  | { kind: 'wire' }
  | { kind: 'breadboard' }
  | { kind: 'ignore' };

// ─── Pin tables ───────────────────────────────────────────────────────────

/** Build a `connectorN → pin` table from "N=pin,N=pin" (ranges via helpers). */
function table(spec: string): Record<string, string> {
  const t: Record<string, string> = {};
  for (const pair of spec.split(',')) {
    const i = pair.indexOf('=');
    if (i > 0) t[`connector${pair.slice(0, i).trim()}`] = pair.slice(i + 1).trim();
  }
  return t;
}

/** "first=..last" consecutive connector ids mapped to a list of pins. */
function run(first: number, pins: string[]): string {
  return pins.map((p, i) => `${first + i}=${p}`).join(',');
}

const range = (prefix: string, from: number, to: number) => {
  const out: string[] = [];
  for (let n = from; from <= to ? n <= to : n >= to; n += from <= to ? 1 : -1) out.push(`${prefix}${n}`);
  return out;
};

// Arduino Uno (Rev3) — core/arduino_Uno_Rev3(fix).fzp and arduino_uno(rev3)-icsp.fzp.
// ICSP2 (USB chip header) is left out on purpose.
const UNO_PINS = table(
  [
    run(0, ['A0', 'A1', 'A2', 'A3', 'A4', 'A5']),
    '39=12,40=5V,41=13,42=11,43=RESET,44=GND.1,46=5V,50=GND.1',
    run(51, range('', 8, 13)),
    '57=GND.1,58=AREF,59=A4,60=A5',
    run(61, range('', 0, 7)),
    '84=IOREF,85=RESET,86=3.3V,87=5V,88=GND.2,89=GND.3,90=VIN',
  ].join(','),
);

// Arduino Nano (Rev3.0) — core/Arduino Nano3(fix).fzp and Arduino Nano3(icsp).fzp.
const NANO_PINS = table(
  [
    '16=1,17=0,18=RESET,19=GND.1',
    run(20, range('', 2, 12)),
    '31=VIN,32=GND.2,33=RESET,34=5V',
    run(35, ['A7', 'A6', 'A5', 'A4', 'A3', 'A2', 'A1', 'A0']),
    '43=AREF,44=3.3V,45=13,55=12,56=5V,57=13,58=11,59=RESET,60=GND.1',
  ].join(','),
);

// Arduino Mega 2560 (Rev3) — core/Arduino_MEGA_2560-Rev3(fix).fzp.
const MEGA_PINS = table(
  [
    run(0, range('A', 8, 15)),
    run(8, range('A', 0, 7)),
    run(46, range('', 21, 14)),
    '234=SCL,235=SDA,236=AREF,237=GND.1',
    run(238, range('', 13, 8)),
    '254=IOREF,255=IOREF,256=RESET,257=3.3V,258=5V,259=GND.2,260=GND.3,261=VIN',
    run(262, range('', 0, 7)),
    '343=5V,344=5V',
    run(345, range('', 22, 53)),
    '377=GND.4,378=GND.5',
  ].join(','),
);

/** Pins each board element really has (guards the name-based fallback). */
const BOARD_PIN_SETS: Partial<Record<BoardKind, Set<string>>> = {
  'arduino-uno': new Set([...range('', 0, 13), ...range('A', 0, 5), 'GND.1', 'GND.2', 'GND.3', '5V', '3.3V', 'VIN', 'AREF', 'RESET', 'IOREF']),
  'arduino-nano': new Set([...range('', 0, 13), ...range('A', 0, 7), 'GND.1', 'GND.2', '5V', '3.3V', 'VIN', 'AREF', 'RESET']),
  'arduino-mega': new Set([...range('', 0, 53), ...range('A', 0, 15), ...range('GND.', 1, 5), '5V', '3.3V', 'VIN', 'AREF', 'RESET', 'IOREF', 'SCL', 'SDA']),
  'raspberry-pi-pico': new Set([...range('GP', 0, 22), 'GP26', 'GP27', 'GP28', ...range('GND.', 1, 8), 'RUN', 'ADC_VREF', '3V3', '3V3_EN', 'VSYS', 'VBUS']),
  esp32: new Set(['EN', 'VN', 'VP', '34', '35', '32', '33', '25', '26', '27', '14', '12', '13', 'GND', 'VIN', '3V3', 'GND2', '15', '2', '4', 'RX2', '16', 'TX2', '17', '5', '18', '19', '21', 'RX0', 'TX0', '22', '23']),
};

/** Map a pin name from a custom part's .fzp ("D13/SCK", "GPIO15", "3V3(OUT)") to a board pin. */
function boardPinFromName(kind: BoardKind, raw: string): string | undefined {
  const valid = BOARD_PIN_SETS[kind];
  if (!valid) return undefined;
  const token = raw.trim().toUpperCase().split(/[/\s(]/)[0].replace(/^\+/, '');
  let pin: string | undefined;
  if (kind === 'raspberry-pi-pico') {
    const gp = /^(?:GP|GPIO)(\d+)$/.exec(token);
    if (gp) pin = `GP${Number(gp[1])}`;
    else if (token === 'GND' || token === 'AGND') pin = 'GND.1';
    else if (token === '3V3' || token === '3.3V') pin = '3V3';
    else pin = token;
  } else if (kind === 'esp32') {
    const io = /^(?:GPIO|IO|D|G|P)?(\d+)$/.exec(token);
    if (io) pin = Number(io[1]) === 36 ? 'VP' : Number(io[1]) === 39 ? 'VN' : String(Number(io[1]));
    else if (token === 'GND') pin = 'GND';
    else if (token === '3V3' || token === '3.3V') pin = '3V3';
    else if (token === '5V' || token === 'VIN' || token === 'VCC') pin = 'VIN';
    else if (token === 'RST' || token === 'EN') pin = 'EN';
    else if (token === 'SVP') pin = 'VP';
    else if (token === 'SVN') pin = 'VN';
    else if (token === 'TX' || token === 'TXD' || token === 'TXD0') pin = 'TX0';
    else if (token === 'RX' || token === 'RXD' || token === 'RXD0') pin = 'RX0';
    else pin = token;
  } else {
    const d = /^D(\d+)$/.exec(token);
    if (d) pin = String(Number(d[1]));
    else if (/^\d+$/.test(token)) pin = String(Number(token));
    else if (token === 'GND') pin = 'GND.1';
    else if (token === '3V3' || token === '3.3V') pin = '3.3V';
    else pin = token;
  }
  return pin && valid.has(pin) ? pin : undefined;
}

function boardPin(kind: BoardKind, connectorId: string, name: string | undefined): string | undefined {
  // A bundled .fzp (custom part) names its connectors; core boards use the tables.
  if (name) return boardPinFromName(kind, name);
  const t = kind === 'arduino-uno' ? UNO_PINS : kind === 'arduino-nano' ? NANO_PINS : kind === 'arduino-mega' ? MEGA_PINS : undefined;
  return t?.[connectorId];
}

/** A resolver that tries the connector id table first, then the .fzp name. */
function pins(ids: Record<string, string>, byName?: (name: string) => string | undefined): PinResolver {
  return (cid, name) => ids[cid] ?? (name && byName ? byName(name.trim().toLowerCase()) : undefined);
}

const RESISTOR_PINS = pins({ connector0: '1', connector1: '2' });
// Fritzing core LEDs: connector0 = cathode, connector1 = anode.
const LED_PINS = pins({ connector0: 'C', connector1: 'A' }, (n) =>
  /cathode|^-|^k$/.test(n) ? 'C' : /anode|^\+|^a$/.test(n) ? 'A' : undefined,
);
// 4-leg tactile switch (core/pushbutton_4_horizontal.fzp, SMD_pushbutton.fzp):
// bus0 = Pin 1 + Pin 2, bus1 = Pin 3 + Pin 4; pressing joins the buses.
const PUSHBUTTON4_PINS = pins({ connector0: '1.l', connector1: '1.r', connector2: '2.l', connector3: '2.r' });
// 2-leg buttons (core/Pushbutton.fzp, Round Pushbutton.fzp, pushbutton_2_horizontal.fzp).
const PUSHBUTTON2_PINS = pins({ connector0: '1.l', connector1: '2.l' });
const PUSHBUTTON4_MODULES = new Set(['20A9BBEE34_ST', '20A9BBasdfEEasdf34_ST']);
// core/potentiometer_*.fzp: leg1, wiper, leg2 (+ wiper-1 on the slider).
const POT_PINS = pins({ connector0: 'GND', connector1: 'SIG', connector2: 'VCC', connector3: 'SIG' }, (n) =>
  /wiper/.test(n) ? 'SIG' : undefined,
);
// Buzzer element: pin 1 = negative, pin 2 = positive.
const LILYPAD_BUZZER_PINS = pins({ connector2: '1', connector3: '2' });
const BUZZER_PINS = pins({ connector0: '1', connector1: '2' }, (n) =>
  /^-|neg|gnd/.test(n) ? '1' : /^\+|pos/.test(n) ? '2' : undefined,
);
// core/servo.fzp: gnd, vcc, pulse.
const SERVO_PINS = pins({ connector0: 'GND', connector1: 'V+', connector2: 'PWM' }, (n) =>
  /gnd|ground|^-/.test(n) ? 'GND' : /vcc|v\+|power|^\+|5v/.test(n) ? 'V+' : /pulse|signal|sig|pwm|ctrl/.test(n) ? 'PWM' : undefined,
);

// ─── Module mapping ───────────────────────────────────────────────────────

// Simplified layout ids (wokwi-style module refs).
const LEGACY_MODULES: Record<string, PartMapping> = {
  'wokwi-arduino-uno': { kind: 'board', boardKind: 'arduino-uno' },
  'wokwi-arduino-nano': { kind: 'board', boardKind: 'arduino-nano' },
  'wokwi-arduino-mega': { kind: 'board', boardKind: 'arduino-mega' },
  'wokwi-pi-pico': { kind: 'board', boardKind: 'raspberry-pi-pico' },
  'wokwi-dht22': { kind: 'component', metadataId: 'dht22' },
  'wokwi-hcsr04': { kind: 'component', metadataId: 'hc-sr04' },
};

// Core parts whose module ids say nothing about what they are.
const CORE_MODULES: Record<string, PartMapping> = {
  '33b94ebdb1ef4e7cf0f8425956cfca60': { kind: 'component', metadataId: 'pushbutton', pin: PUSHBUTTON2_PINS },
  f75fce820d6290130b78084babcfe946: { kind: 'component', metadataId: 'pushbutton', pin: PUSHBUTTON2_PINS },
  '20A9BBEE34_ST-2leadbutton-horizon': { kind: 'component', metadataId: 'pushbutton', pin: PUSHBUTTON2_PINS },
  '20A9BBEE34_ST': { kind: 'component', metadataId: 'pushbutton', pin: PUSHBUTTON4_PINS },
  '20A9BBasdfEEasdf34_ST': { kind: 'component', metadataId: 'pushbutton', pin: PUSHBUTTON4_PINS },
  '8abf6496b5d466c7a1893c17a296a676': { kind: 'component', metadataId: 'buzzer', pin: BUZZER_PINS },
  'Buzzer-v15': { kind: 'component', metadataId: 'buzzer', pin: LILYPAD_BUZZER_PINS },
  '3234DBDC80leg': { kind: 'component', metadataId: 'servo', pin: SERVO_PINS },
};

/**
 * Map a Fritzing module id to a CircuitMuse board/part, or null if unknown.
 * `connectorCount` (from a bundled .fzp) tells 2- and 4-leg buttons apart.
 */
function mapModule(moduleIdRef: string, connectorCount = 0): PartMapping | null {
  if (LEGACY_MODULES[moduleIdRef]) return LEGACY_MODULES[moduleIdRef];
  if (CORE_MODULES[moduleIdRef]) return CORE_MODULES[moduleIdRef];
  if (moduleIdRef.startsWith('wokwi-')) {
    return { kind: 'component', metadataId: moduleIdRef.slice(6) };
  }
  const id = moduleIdRef.toLowerCase();
  if (id === 'wiremoduleid') return { kind: 'wire' };
  if (/breadboard/.test(id) && !/power|supply|shield|adapter/.test(id)) return { kind: 'breadboard' };
  if (/powerlabel|groundmodule|netlabel|note|logo|ruler|frame/.test(id)) return { kind: 'ignore' };
  if (/shield|rp2040|esplora|picoblade/.test(id)) return null;
  if (/arduino[\W_]*uno/.test(id)) return { kind: 'board', boardKind: 'arduino-uno' };
  if (/arduino[\W_]*nano/.test(id)) return { kind: 'board', boardKind: 'arduino-nano' };
  if (/arduino[\W_]*mega/.test(id)) return { kind: 'board', boardKind: 'arduino-mega' };
  if (/(raspberry|rpi|pi)[\W_]*pico/.test(id)) return { kind: 'board', boardKind: 'raspberry-pi-pico' };
  if (/esp32/.test(id)) return { kind: 'board', boardKind: 'esp32' };
  if (id === 'resistormoduleid' || /^resistor/.test(id)) {
    return { kind: 'component', metadataId: 'resistor', pin: RESISTOR_PINS };
  }
  if (/led/.test(id) && !/rgb|matrix|bar|segment|strip|neopixel|button|breakout/.test(id)) {
    return { kind: 'component', metadataId: 'led', pin: LED_PINS };
  }
  if (/potentiometer|trimmer/.test(id) && !/digital/.test(id)) {
    return { kind: 'component', metadataId: 'potentiometer', pin: POT_PINS };
  }
  if (/push[\W_]*button|tactile/.test(id)) {
    const four = PUSHBUTTON4_MODULES.has(moduleIdRef) || connectorCount >= 4;
    return { kind: 'component', metadataId: 'pushbutton', pin: four ? PUSHBUTTON4_PINS : PUSHBUTTON2_PINS };
  }
  if (/piezo|buzzer/.test(id)) return { kind: 'component', metadataId: 'buzzer', pin: BUZZER_PINS };
  if (/servo/.test(id) && !/header|holes|mount/.test(id)) {
    return { kind: 'component', metadataId: 'servo', pin: SERVO_PINS };
  }
  return null;
}

function mapPart(part: { moduleIdRef: string; connectorNames?: Record<string, string> }): PartMapping | null {
  return mapModule(part.moduleIdRef, part.connectorNames ? Object.keys(part.connectorNames).length : 0);
}

/** CircuitMuse pin for a Fritzing connector on a part, or undefined if it has none. */
function resolvePin(part: { moduleIdRef: string; connectorNames?: Record<string, string> }, connectorId: string): string | undefined {
  if (part.moduleIdRef.startsWith('wokwi-')) return connectorId; // simplified layout uses our names
  const m = mapPart(part);
  const name = part.connectorNames?.[connectorId];
  if (m?.kind === 'board') return boardPin(m.boardKind, connectorId, name);
  if (m?.kind === 'component') return m.pin ? m.pin(connectorId, name) : connectorId;
  return undefined;
}

/**
 * Breadboard bus a hole belongs to, from the hole's connector id. Fritzing
 * breadboards name holes `pin13J` (breadboard2, half v2) or `J13` (full,
 * half, mini): A–E and F–J of one column are strips, W/X/Y/Z are power rails.
 * The full letter-style board splits its rails in two halves at column 30.
 */
function breadboardBus(connectorId: string): string {
  let col: number;
  let row: string;
  let letterStyle = false;
  let m = /^pin(\d+)([A-Za-z])$/.exec(connectorId);
  if (m) {
    col = Number(m[1]);
    row = m[2].toUpperCase();
  } else {
    m = /^([A-Za-z])(\d+)$/.exec(connectorId);
    if (!m) return connectorId;
    row = m[1].toUpperCase();
    col = Number(m[2]);
    letterStyle = true;
  }
  if (row >= 'A' && row <= 'E') return `${col}A-E`;
  if (row >= 'F' && row <= 'J') return `${col}F-J`;
  if (row >= 'W' && row <= 'Z') return letterStyle && col > 30 ? `${row}-right` : row;
  return connectorId;
}

export interface FritzingPart {
  /** modelIndex (or legacy id) — what wires reference. */
  id: string;
  title: string;
  moduleIdRef: string;
  x: number;
  y: number;
  rotation: number;
  properties: Record<string, string>;
  /** connector id → name, from a custom part .fzp bundled in the .fzz. */
  connectorNames?: Record<string, string>;
}

export interface FritzingWire {
  fromPart: string;
  fromPin: string;
  toPart: string;
  toPin: string;
  color: string;
  waypoints: Array<{ x: number; y: number }>;
}

export interface FritzingImportResult {
  /** Board kind found in the sketch, or null for a board-less circuit. */
  boardType: string | null;
  parts: FritzingPart[];
  wires: FritzingWire[];
  code: string;
  /** File name the program had inside the .fzz (defaults to sketch.ino). */
  codeFileName: string;
  libraries: string[];
  warnings: string[];
}

// ─── XML helpers ──────────────────────────────────────────────────────────

function children(el: Element | undefined | null, name: string): Element[] {
  return el ? Array.from(el.children).filter((c) => c.localName === name) : [];
}

function child(el: Element | undefined | null, name: string): Element | undefined {
  return children(el, name)[0];
}

function num(value: string | null | undefined, fallback = 0): number {
  const n = value == null || value === '' ? NaN : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function parseXml(text: string, what = 'The Fritzing sketch (.fz)'): Document {
  const doc = new DOMParser().parseFromString(text, 'text/xml');
  if (doc.getElementsByTagName('parsererror').length > 0 || !doc.documentElement) {
    throw new VlxParseError(`${what} is not valid XML.`);
  }
  return doc;
}

type Connects = Map<string, Array<{ key: string; connectorId: string }>>;

interface RawInstance {
  key: string;
  /** Position in the file — keeps the output order stable. */
  order: number;
  moduleIdRef: string;
  title: string;
  properties: Record<string, string>;
  bb: Element | undefined;
  schematic: Element | undefined;
  x: number;
  y: number;
  rotation: number;
  /** connectorId → list of { instance key, connectorId } it touches, per view. */
  bbConnects: Connects;
  schConnects: Connects;
}

function readConnects(view: Element | undefined): Connects {
  const connects: Connects = new Map();
  for (const c of children(child(view, 'connectors'), 'connector')) {
    const cid = c.getAttribute('connectorId');
    if (!cid) continue;
    const list = children(child(c, 'connects'), 'connect')
      .map((k) => ({ key: k.getAttribute('modelIndex') ?? '', connectorId: k.getAttribute('connectorId') ?? '' }))
      .filter((k) => k.key && k.connectorId);
    connects.set(cid, list);
  }
  return connects;
}

function readInstance(el: Element, order: number): RawInstance {
  const key = el.getAttribute('modelIndex') || el.getAttribute('id') || '';
  const properties: Record<string, string> = {};
  for (const p of children(el, 'property')) {
    const name = p.getAttribute('name');
    if (name) properties[name] = p.getAttribute('value') ?? '';
  }
  const title = child(el, 'title')?.textContent?.trim() ?? '';
  const views = child(el, 'views');
  const bb = child(views, 'breadboardView');
  const schematic = child(views, 'schematicView');

  let x = 0, y = 0, rotation = 0;
  const geometry = child(bb, 'geometry');
  if (geometry) {
    x = num(geometry.getAttribute('x'));
    y = num(geometry.getAttribute('y'));
    const t = child(geometry, 'transform');
    if (t) {
      rotation = Math.round((Math.atan2(num(t.getAttribute('m12')), num(t.getAttribute('m11'), 1)) * 180) / Math.PI);
    }
  } else {
    // Simplified layout: <breadboardView><svg transform="translate(x, y) rotate(r)"/>
    const transform = child(bb, 'svg')?.getAttribute('transform') ?? '';
    const tr = transform.match(/translate\(\s*([-\d.eE]+)[\s,]+([-\d.eE]+)\s*\)/);
    if (tr) {
      x = num(tr[1]);
      y = num(tr[2]);
    }
    const rot = transform.match(/rotate\(\s*([-\d.eE]+)/);
    if (rot) rotation = num(rot[1]);
  }

  return {
    key,
    order,
    moduleIdRef: el.getAttribute('moduleIdRef') ?? '',
    title,
    properties,
    bb,
    schematic,
    x,
    y,
    rotation,
    bbConnects: readConnects(bb),
    schConnects: readConnects(schematic),
  };
}

/** Custom part definitions (.fzp) carried inside the .fzz: moduleId → connector names. */
async function readBundledParts(zip: JSZip): Promise<Map<string, Record<string, string>>> {
  const out = new Map<string, Record<string, string>>();
  for (const name of Object.keys(zip.files)) {
    if (!name.toLowerCase().endsWith('.fzp') || name.startsWith('__MACOSX')) continue;
    let doc: Document;
    try {
      doc = parseXml(await zip.file(name)!.async('text'), name);
    } catch {
      continue; // a broken custom part only costs us its pin names
    }
    const moduleId = doc.documentElement.getAttribute('moduleId');
    if (!moduleId) continue;
    const names: Record<string, string> = {};
    for (const c of Array.from(doc.getElementsByTagName('connector'))) {
      const id = c.getAttribute('id');
      if (id && c.parentElement?.localName === 'connectors') names[id] = c.getAttribute('name') ?? id;
    }
    out.set(moduleId, names);
  }
  return out;
}

/** Absolute position of a wire instance's end (connector0 / connector1). */
function wireEndPoint(w: RawInstance, connectorId: string): { x: number; y: number } {
  const g = child(w.bb, 'geometry');
  const end = connectorId === 'connector1' ? '2' : '1';
  return {
    x: (w.x + num(g?.getAttribute(`x${end}`))) * SCALE,
    y: (w.y + num(g?.getAttribute(`y${end}`))) * SCALE,
  };
}

function wireColor(w: RawInstance): string | undefined {
  return child(w.bb ?? w.schematic, 'wireExtras')?.getAttribute('color') || undefined;
}

class UnionFind {
  private parent = new Map<string, string>();
  find(a: string): string {
    let p = this.parent.get(a);
    if (p === undefined) {
      this.parent.set(a, a);
      return a;
    }
    while (p !== this.parent.get(p)) p = this.parent.get(p)!;
    this.parent.set(a, p);
    return p;
  }
  union(a: string, b: string) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(rb, ra);
  }
}

interface Endpoint {
  key: string;
  pin: string;
}

const pairKey = (a: Endpoint, b: Endpoint) => `${a.key}\u0000${a.pin}\u0001${b.key}\u0000${b.pin}`;

/**
 * Plain wire chains between exactly two part pins (no breadboard on the way):
 * their colour and the bend points between segments, keyed both directions.
 */
function wireChains(
  instances: Map<string, RawInstance>,
  kindOf: (key: string) => PartMapping['kind'] | 'unknown',
): Map<string, { color: string; waypoints: Array<{ x: number; y: number }> }> {
  const out = new Map<string, { color: string; waypoints: Array<{ x: number; y: number }> }>();
  const isWire = (key: string) => kindOf(key) === 'wire' && !!instances.get(key)?.bb;
  const visited = new Set<string>();
  for (const start of instances.values()) {
    if (!isWire(start.key) || visited.has(start.key)) continue;
    const group: RawInstance[] = [];
    const queue = [start];
    visited.add(start.key);
    while (queue.length) {
      const w = queue.shift()!;
      group.push(w);
      for (const list of w.bbConnects.values()) {
        for (const c of list) {
          if (isWire(c.key) && !visited.has(c.key)) {
            visited.add(c.key);
            queue.push(instances.get(c.key)!);
          }
        }
      }
    }
    const ends: Array<{ wire: RawInstance; wireConnector: string; key: string; pin: string }> = [];
    let viaBreadboard = false;
    for (const w of group) {
      for (const [cid, list] of w.bbConnects) {
        for (const c of list) {
          if (isWire(c.key) || !instances.has(c.key)) continue;
          if (kindOf(c.key) === 'breadboard') viaBreadboard = true;
          else ends.push({ wire: w, wireConnector: cid, key: c.key, pin: c.connectorId });
        }
      }
    }
    if (ends.length !== 2 || viaBreadboard) continue;
    const waypoints: Array<{ x: number; y: number }> = [];
    let cur: RawInstance | undefined = ends[0].wire;
    let entered = ends[0].wireConnector;
    const seen = new Set<string>();
    while (cur && !seen.has(cur.key)) {
      seen.add(cur.key);
      const exit = entered === 'connector0' ? 'connector1' : 'connector0';
      const next = (cur.bbConnects.get(exit) ?? []).find((c) => isWire(c.key) && !seen.has(c.key));
      if (!next) break;
      waypoints.push(wireEndPoint(cur, exit));
      cur = instances.get(next.key);
      entered = next.connectorId;
    }
    const color = wireColor(start) || '#418dd9';
    out.set(pairKey(ends[0], ends[1]), { color, waypoints });
    out.set(pairKey(ends[1], ends[0]), { color, waypoints: [...waypoints].reverse() });
  }
  return out;
}

/**
 * Rebuild the circuit's nets (connects + wires + breadboard buses) and emit
 * one wire per neighbouring pair of part pins on each net (a chain).
 */
function resolveNets(
  instances: Map<string, RawInstance>,
  partsByKey: Map<string, FritzingPart>,
): FritzingWire[] {
  const kindOf = (key: string): PartMapping['kind'] | 'unknown' => {
    const inst = instances.get(key);
    if (!inst) return 'unknown';
    const part = partsByKey.get(key);
    return mapPart(part ?? inst)?.kind ?? 'unknown';
  };
  const all = [...instances.values()];
  const bbWired = all.some(
    (i) => kindOf(i.key) !== 'wire' && [...i.bbConnects.values()].some((l) => l.length > 0),
  );
  const view: 'bb' | 'sch' = bbWired ? 'bb' : 'sch';
  const connectsOf = (i: RawInstance) => (view === 'bb' ? i.bbConnects : i.schConnects);

  const node = (key: string, cid: string) =>
    kindOf(key) === 'breadboard' ? `${key}\u0000bus:${breadboardBus(cid)}` : `${key}\u0000${cid}`;
  const uf = new UnionFind();
  const endpoints = new Map<string, Endpoint>();
  const touch = (key: string, cid: string) => {
    const k = kindOf(key);
    if (k === 'wire' || k === 'breadboard' || k === 'ignore') return;
    if (!partsByKey.has(key)) return; // not placed (e.g. schematic-only item)
    endpoints.set(node(key, cid), { key, pin: cid });
  };

  for (const inst of all) {
    const kind = kindOf(inst.key);
    if (kind === 'wire') {
      if (view === 'bb' ? inst.bb : inst.schematic) uf.union(node(inst.key, 'connector0'), node(inst.key, 'connector1'));
    } else if (kind === 'ignore' && view === 'sch') {
      // Schematic ground symbols share one net; net/power labels join by label.
      const id = inst.moduleIdRef.toLowerCase();
      const label = /ground/.test(id)
        ? 'GND'
        : inst.properties.label || inst.properties.voltage || inst.title;
      if (label) for (const cid of connectsOf(inst).keys()) uf.union(node(inst.key, cid), `#label:${label}`);
    }
    for (const [cid, list] of connectsOf(inst)) {
      touch(inst.key, cid);
      for (const c of list) {
        if (!instances.has(c.key)) continue;
        touch(c.key, c.connectorId);
        uf.union(node(inst.key, cid), node(c.key, c.connectorId));
      }
    }
  }

  // Net colour: the first wire on it.
  const colors = new Map<string, string>();
  for (const inst of all) {
    if (kindOf(inst.key) !== 'wire') continue;
    const root = uf.find(node(inst.key, 'connector0'));
    const c = wireColor(inst);
    if (c && !colors.has(root)) colors.set(root, c);
  }

  const nets = new Map<string, Endpoint[]>();
  for (const [n, ep] of endpoints) {
    const root = uf.find(n);
    if (!nets.has(root)) nets.set(root, []);
    nets.get(root)!.push(ep);
  }

  const chains = view === 'bb' ? wireChains(instances, kindOf) : new Map();
  const pinNum = (pin: string) => num(pin.replace(/^\D+/, ''), 0);
  const wires: FritzingWire[] = [];
  for (const [root, eps] of nets) {
    if (eps.length < 2) continue;
    eps.sort(
      (a, b) =>
        instances.get(a.key)!.order - instances.get(b.key)!.order ||
        pinNum(a.pin) - pinNum(b.pin) ||
        a.pin.localeCompare(b.pin),
    );
    const mappable = eps.filter((e) => resolvePin(partsByKey.get(e.key)!, e.pin) !== undefined);
    const rest = eps.filter((e) => !mappable.includes(e));
    const pairs: Array<[Endpoint, Endpoint]> = [];
    for (let i = 1; i < mappable.length; i++) pairs.push([mappable[i - 1], mappable[i]]);
    // Pins we can't place still count as (skipped) wires so the user hears about them.
    rest.forEach((e, i) => {
      const anchor = mappable[0] ?? rest[i - 1];
      if (anchor) pairs.push([anchor, e]);
    });
    for (const [a, b] of pairs) {
      const chain = chains.get(pairKey(a, b));
      wires.push({
        fromPart: a.key,
        fromPin: a.pin,
        toPart: b.key,
        toPin: b.pin,
        color: chain?.color ?? colors.get(root) ?? '#418dd9',
        waypoints: chain?.waypoints ?? [],
      });
    }
  }
  return wires;
}

// ─── Main import function ─────────────────────────────────────────────────

export async function importFritzingFile(file: File | Blob): Promise<FritzingImportResult> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(file);
  } catch (err) {
    throw new VlxParseError(`This is not a valid Fritzing .fzz file (${(err as Error).message}).`);
  }

  const fzFile = Object.keys(zip.files).find(
    (name) => name.toLowerCase().endsWith('.fz') && !name.startsWith('__MACOSX'),
  );
  if (!fzFile) {
    throw new VlxParseError('No Fritzing sketch (.fz) found in the .fzz file.');
  }
  const doc = parseXml(await zip.file(fzFile)!.async('text'));
  const bundled = await readBundledParts(zip);
  const warnings: string[] = [];

  // Parts (every <instance>, including wire segments and breadboards).
  const instances = new Map<string, RawInstance>();
  Array.from(doc.getElementsByTagName('instance')).forEach((el, i) => {
    const inst = readInstance(el, i);
    if (inst.key && !instances.has(inst.key)) instances.set(inst.key, inst);
  });

  const parts: FritzingPart[] = [];
  const partsByKey = new Map<string, FritzingPart>();
  for (const inst of instances.values()) {
    if (inst.moduleIdRef === 'WireModuleID') continue;
    if (!inst.bb && !inst.moduleIdRef.startsWith('wokwi-')) continue; // schematic/PCB-only item
    const part: FritzingPart = {
      id: inst.key,
      title: inst.title,
      moduleIdRef: inst.moduleIdRef,
      x: inst.x * SCALE,
      y: inst.y * SCALE,
      rotation: inst.rotation,
      properties: inst.properties,
    };
    const names = bundled.get(inst.moduleIdRef);
    if (names) part.connectorNames = names;
    parts.push(part);
    partsByKey.set(part.id, part);
  }

  // Wires: nets from real Fritzing connections + the simplified <wire> layout.
  const wires = resolveNets(instances, partsByKey);
  for (const el of Array.from(doc.getElementsByTagName('wire'))) {
    const fromPart = el.getAttribute('fromPart') ?? '';
    const fromPin = el.getAttribute('fromConnectorId') ?? '';
    const toPart = el.getAttribute('toPart') ?? '';
    const toPin = el.getAttribute('toConnectorId') ?? '';
    if (fromPart && fromPin && toPart && toPin) {
      wires.push({ fromPart, fromPin, toPart, toPin, color: el.getAttribute('color') || 'green', waypoints: [] });
    }
  }

  // Program: <program> holds a path to the .ino inside the .fzz (or, in the
  // simplified layout, a <code> child with the source itself).
  let code = '';
  let codeFileName = 'sketch.ino';
  const findInZip = (path: string) => {
    const base = path.replace(/\\/g, '/').split('/').pop() ?? '';
    return Object.keys(zip.files).find(
      (n) => !n.startsWith('__MACOSX') && (n === path || n.split('/').pop() === base),
    );
  };
  for (const el of Array.from(doc.getElementsByTagName('program'))) {
    const codeEl = child(el, 'code');
    if (codeEl) {
      code = codeEl.textContent ?? '';
      break;
    }
    const path = el.textContent?.trim() ?? '';
    const hit = path ? findInZip(path) : undefined;
    if (hit) {
      code = await zip.file(hit)!.async('text');
      codeFileName = hit.split('/').pop()!;
      break;
    }
    if (path) warnings.push(`The program "${path}" is not inside the .fzz file.`);
  }
  if (!code) {
    const inoFile = Object.keys(zip.files).find(
      (name) => name.toLowerCase().endsWith('.ino') && !name.startsWith('__MACOSX'),
    );
    if (inoFile) {
      code = await zip.file(inoFile)!.async('text');
      codeFileName = inoFile.split('/').pop()!;
    }
  }
  if (!codeFileName.toLowerCase().endsWith('.ino')) codeFileName = 'sketch.ino';

  // libraries.txt (if the author added one)
  const libraries: string[] = [];
  const libFile = Object.keys(zip.files).find(
    (name) => name === 'libraries.txt' || name.endsWith('/libraries.txt'),
  );
  if (libFile) {
    for (const line of (await zip.file(libFile)!.async('text')).split('\n')) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#')) libraries.push(trimmed);
    }
  }

  // Board type: first part that maps to a board.
  let boardType: string | null = null;
  for (const part of parts) {
    const m = mapPart(part);
    if (m?.kind === 'board') {
      boardType = m.boardKind;
      break;
    }
  }

  return { boardType, parts, wires, code, codeFileName, libraries, warnings };
}

// ─── Convert to a project ─────────────────────────────────────────────────

function componentProperties(metadataId: string, fz: Record<string, string>, rotation: number) {
  const props: Record<string, unknown> = {};
  if (metadataId === 'resistor' && fz.resistance) {
    // "220Ω", "4.7kΩ" → "220", "4.7k"
    props.resistance = fz.resistance.replace(/\s*(Ω|ohms?)\s*$/i, '').trim();
  }
  if (metadataId === 'led' && fz.color) {
    const c = fz.color.split(/[\s(]/)[0].toLowerCase();
    if (c) props.color = c;
  }
  if (rotation % 360 !== 0) props.rotation = rotation;
  return props;
}

/**
 * Build a validated project snapshot from a parsed Fritzing sketch. Unknown
 * parts and pins that have no CircuitMuse equivalent are skipped and listed
 * in `result.warnings` (the array is extended in place).
 */
export function buildFritzingPayload(result: FritzingImportResult): VlxPayload {
  const warnings = result.warnings;
  let boardKind = result.boardType as BoardKind | null;
  if (!boardKind && result.code.trim()) {
    // Fritzing programs are Arduino sketches; keep the code reachable.
    boardKind = 'arduino-uno';
    warnings.push('No supported board was found in the sketch; the program was loaded onto an Arduino Uno.');
  }
  const boardId = boardKind ?? null;
  // Fritzing part key → { CircuitMuse id, the Fritzing part (for pin lookup) }
  const refs = new Map<string, { id: string; part: FritzingPart }>();
  const usedIds = new Set<string>(boardId ? [boardId] : []);
  const components: Array<Record<string, unknown>> = [];
  const unknown = new Map<string, number>();
  let boardX = 200, boardY = 200;
  let boardPlaced = false;

  for (const part of result.parts) {
    const m = mapPart(part);
    if (!m) {
      unknown.set(part.moduleIdRef, (unknown.get(part.moduleIdRef) ?? 0) + 1);
      continue;
    }
    if (m.kind === 'ignore' || m.kind === 'wire' || m.kind === 'breadboard') continue;
    if (m.kind === 'board') {
      if (m.boardKind === boardKind && !boardPlaced && boardId) {
        boardPlaced = true;
        boardX = part.x;
        boardY = part.y;
        refs.set(part.id, { id: boardId, part });
      } else {
        warnings.push(`Extra board "${part.title || part.moduleIdRef}" was skipped (one board per import).`);
      }
      continue;
    }
    let id = (part.title || `fz-${part.id}`).replace(/[^\p{L}\p{N}_-]+/gu, '-') || `fz-${part.id}`;
    while (usedIds.has(id)) id = `${id}-${part.id}`;
    usedIds.add(id);
    refs.set(part.id, { id, part });
    components.push({
      id,
      metadataId: m.metadataId,
      x: part.x,
      y: part.y,
      properties: componentProperties(m.metadataId, part.properties, part.rotation),
    });
  }
  for (const [mod, count] of unknown) {
    warnings.push(`${count} × "${mod}" has no CircuitMuse equivalent and was skipped.`);
  }

  const wires: Wire[] = [];
  let unmapped = 0;
  result.wires.forEach((w, i) => {
    const a = refs.get(w.fromPart);
    const b = refs.get(w.toPart);
    const pinA = a ? resolvePin(a.part, w.fromPin) : undefined;
    const pinB = b ? resolvePin(b.part, w.toPin) : undefined;
    if (!a || !b || !pinA || !pinB) {
      unmapped++;
      return;
    }
    if (a.id === b.id && pinA === pinB) return; // same pin twice (e.g. duplicate header)
    wires.push({
      id: `fritzing-wire-${i}`,
      start: { componentId: a.id, pinName: pinA, x: 0, y: 0 },
      end: { componentId: b.id, pinName: pinB, x: 0, y: 0 },
      waypoints: w.waypoints,
      color: w.color.startsWith('#') ? w.color : w.color || '#22c55e',
    });
  });
  if (unmapped) {
    warnings.push(`${unmapped} wire(s) connect to parts or pins CircuitMuse can't match and were skipped.`);
  }

  const raw = {
    format: VLX_FORMAT,
    version: VLX_VERSION,
    boards: boardId
      ? [
          {
            id: boardId,
            boardKind: boardKind!,
            x: boardX,
            y: boardY,
            activeFileGroupId: boardFileGroupId(boardId),
          },
        ]
      : [],
    fileGroups: boardId
      ? { [boardFileGroupId(boardId)]: [{ name: result.codeFileName || 'sketch.ino', content: result.code }] }
      : {},
    components,
    wires,
    activeBoardId: boardId,
  };
  return normalizeProjectPayload(raw);
}

/** Replace the workspace with the Fritzing sketch (restores it on failure). */
export function loadFritzingIntoStores(result: FritzingImportResult): VlxPayload {
  const payload = buildFritzingPayload(result);
  applyProjectPayload(payload);
  return payload;
}
