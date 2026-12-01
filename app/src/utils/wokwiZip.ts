/**
 * Wokwi zip import/export
 *
 * Converts between Wokwi's diagram.json format and CircuitMuse's internal
 * project format, bundling everything into a .zip file.
 *
 * Wokwi zip structure:
 *   diagram.json      — parts + connections
 *   sketch.ino        — main sketch (or projectname.ino / main.py)
 *   *.h / *.cpp       — additional files
 *   <name>.chip.json  — custom chip pin list   (part type "chip-<name>")
 *   <name>.chip.c     — custom chip source
 *   libraries.txt     — optional library list
 *   wokwi-project.txt — optional metadata
 *
 * diagram.json can only describe ONE board with straight-line wires, so a
 * CircuitMuse export also carries `circuit-muse.vlx` — the full project
 * snapshot (every board, file group, waypoint and property). Wokwi ignores
 * it; CircuitMuse prefers it on import as long as diagram.json was not
 * edited since the export, which makes the zip round-trip lossless.
 *
 * Anything that can't be expressed in diagram.json (other boards, pins with
 * no Wokwi equivalent, unknown parts) is reported as a warning — never
 * dropped silently.
 */

import JSZip from 'jszip';
import type { Wire } from '../types/wire';
import { BOARD_KIND_LABELS, type BoardKind } from '../types/board';
import registry from '../services/ComponentRegistry';
import {
  buildVlxPayload,
  boardFileGroupId,
  normalizeProjectPayload,
  takePayloadWarnings,
  VlxParseError,
  VLX_FORMAT,
  VLX_VERSION,
  type VlxBoard,
  type VlxPayload,
} from './vlxFile';

// ── Type definitions ──────────────────────────────────────────────────────────

interface WokwiPart {
  type: string;
  id: string;
  top: number;
  left: number;
  rotate?: number;
  attrs: Record<string, unknown>;
}

interface WokwiDiagram {
  version: number;
  author: string;
  editor: string;
  parts: WokwiPart[];
  connections: [string, string, string, string[]][];
}

export interface CircuitMuseComponent {
  id: string;
  metadataId: string;
  x: number;
  y: number;
  properties: Record<string, unknown>;
}

export interface WokwiZipImport {
  /** Validated project, ready for `applyProjectPayload`. */
  payload: VlxPayload;
  /** Library names parsed from libraries.txt. Includes both standard Arduino Library Manager names and Wokwi-hosted entries in the form "LibName@wokwi:hash". */
  libraries: string[];
  /** 'circuit-muse' when the embedded full snapshot was used. */
  source: 'circuit-muse' | 'wokwi';
  /** Non-fatal problems (skipped connections etc.) worth telling the user. */
  warnings: string[];
  // Flat views of the main board, kept for callers of the older API.
  boardType: BoardKind | null;
  boardPosition: { x: number; y: number };
  components: CircuitMuseComponent[];
  wires: Wire[];
  files: Array<{ name: string; content: string }>;
}

export interface WokwiExport {
  blob: Blob;
  diagram: WokwiDiagram;
  /** What could not be written to diagram.json (it is still in circuit-muse.vlx). */
  warnings: string[];
}

function withFlatFields(
  payload: VlxPayload,
  libraries: string[],
  source: WokwiZipImport['source'],
  warnings: string[],
): WokwiZipImport {
  const board = payload.boards.find((b) => b.id === payload.activeBoardId) ?? payload.boards[0];
  return {
    payload,
    libraries,
    source,
    warnings,
    boardType: (board?.boardKind as BoardKind) ?? null,
    boardPosition: board ? { x: board.x, y: board.y } : { x: 50, y: 50 },
    components: payload.components,
    wires: payload.wires,
    files: board ? (payload.fileGroups[board.activeFileGroupId] ?? []) : [],
  };
}

/** Name of the full-fidelity snapshot embedded in exported zips. */
export const EMBEDDED_PROJECT_FILE = 'circuit-muse.vlx';

// ── Board mappings ────────────────────────────────────────────────────────────

// Wokwi board part type → CircuitMuse board kind.
const WOKWI_TYPE_TO_BOARD: Record<string, BoardKind> = {
  'wokwi-arduino-uno': 'arduino-uno',
  'wokwi-arduino-nano': 'arduino-nano',
  'wokwi-arduino-mega': 'arduino-mega',
  'wokwi-pi-pico': 'raspberry-pi-pico',
  // Written by earlier CircuitMuse exports.
  'wokwi-raspberry-pi-pico': 'raspberry-pi-pico',
  'wokwi-pi-pico-w': 'pi-pico-w',
  'board-pi-pico-w': 'pi-pico-w',
  'wokwi-esp32-devkit-v1': 'esp32',
  'board-esp32-devkit-c-v4': 'esp32-devkit-c-v4',
  'board-esp32-s3-devkitc-1': 'esp32-s3',
  'board-esp32-c3-devkitm-1': 'esp32-c3',
  'board-xiao-esp32-s3': 'xiao-esp32-s3',
  'board-xiao-esp32-c3': 'xiao-esp32-c3',
  'board-stm32-bluepill': 'stm32-bluepill',
  'wokwi-attiny85': 'attiny85',
};

type PinMapper = (pin: string) => string | null;

/** How one CircuitMuse board kind is written to / read from Wokwi. */
interface WokwiBoardSpec {
  /** Wokwi part type. */
  type: string;
  /** Conventional Wokwi part id. */
  partId: string;
  /** Our pin name → Wokwi pin name; null = Wokwi's part has no such pin. */
  toWokwi?: PinMapper;
  /** Wokwi pin name → our pin name (import). */
  fromWokwi?: (pin: string) => string;
  /** Pins our element really has; imported wires to any other pin are dropped. */
  ourPins?: ReadonlySet<string>;
  /** Set when this is the nearest Wokwi part, not the same board. */
  substituteNote?: string;
}

// ESP32 DevKit V1. Our element (Esp32Element.ts) names GPIO pins by number
// ("2", "23") and the grounds "GND" (left, next to VIN) and "GND2" (right,
// next to 3V3). Wokwi's wokwi-esp32-devkit-v1 uses "D2", "D23", "GND.2"
// (left) and "GND.1" (right); EN/VN/VP/VIN/3V3/RX0/TX0/RX2/TX2 match.
export const ESP32_V1_OUR_PINS: ReadonlySet<string> = new Set([
  'EN', 'VN', 'VP', '34', '35', '32', '33', '25', '26', '27', '14', '12', '13', 'GND', 'VIN',
  '3V3', 'GND2', '15', '2', '4', 'RX2', '16', 'TX2', '17', '5', '18', '19', '21', 'RX0', 'TX0',
  '22', '23',
]);
const ESP32_V1_D_PINS = new Set([
  '2', '4', '5', '12', '13', '14', '15', '18', '19', '21', '22', '23', '25', '26', '27', '32',
  '33', '34', '35',
]);
const ESP32_V1_SAME = new Set(['EN', 'VN', 'VP', 'VIN', '3V3', 'RX0', 'TX0', 'RX2', 'TX2']);
const ESP32_V1_TO_WOKWI: Record<string, string> = {
  GND: 'GND.2',
  GND2: 'GND.1',
  '16': 'RX2',
  '17': 'TX2',
  '1': 'TX0',
  '3': 'RX0',
  '36': 'VP',
  '39': 'VN',
};
const ESP32_V1_FROM_WOKWI: Record<string, string> = {
  'GND.1': 'GND2',
  'GND.2': 'GND',
};

function esp32V1ToWokwi(pin: string): string | null {
  if (ESP32_V1_TO_WOKWI[pin]) return ESP32_V1_TO_WOKWI[pin];
  if (ESP32_V1_D_PINS.has(pin)) return `D${pin}`;
  // Already a Wokwi name (e.g. a wire written by hand as "D2").
  const d = /^D(\d+)$/.exec(pin);
  if (d && ESP32_V1_D_PINS.has(d[1])) return pin;
  if (ESP32_V1_SAME.has(pin) || pin === 'GND.1' || pin === 'GND.2') return pin;
  return null;
}

function esp32V1FromWokwi(pin: string): string {
  if (ESP32_V1_FROM_WOKWI[pin]) return ESP32_V1_FROM_WOKWI[pin];
  const d = /^D(\d+)$/.exec(pin);
  return d ? d[1] : pin;
}

/** ESP32 boards Wokwi lacks, wired by GPIO number onto the DevKit V1. */
function viaEsp32V1(extra: Record<string, string | null>): PinMapper {
  return (pin) => {
    if (pin in extra) return extra[pin];
    const gpio = /^(?:GPIO|IO)?(\d+)$/.exec(pin);
    return esp32V1ToWokwi(gpio ? gpio[1] : pin);
  };
}

const C3_DEVKIT_GPIOS = new Set(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '18', '19']);
const C3_SUPERMINI_TO_WOKWI: Record<string, string> = {
  '5V': '5V.1',
  GND: 'GND.1',
  '3V3': '3V3.1',
  RX: 'RX',
  TX: 'TX',
};

const WOKWI_BOARDS: Partial<Record<BoardKind, WokwiBoardSpec>> = {
  // Same element as Wokwi (@wokwi/elements), same pin names.
  'arduino-uno': { type: 'wokwi-arduino-uno', partId: 'uno' },
  'arduino-nano': { type: 'wokwi-arduino-nano', partId: 'nano' },
  'arduino-mega': { type: 'wokwi-arduino-mega', partId: 'mega' },
  // Our Pico element uses Wokwi's names (GP0…GP28, GND.1…GND.8, 3V3, VSYS…).
  'raspberry-pi-pico': { type: 'wokwi-pi-pico', partId: 'pico' },
  'pi-pico-w': { type: 'board-pi-pico-w', partId: 'pico' },
  esp32: {
    type: 'wokwi-esp32-devkit-v1',
    partId: 'esp',
    toWokwi: esp32V1ToWokwi,
    fromWokwi: esp32V1FromWokwi,
    ourPins: ESP32_V1_OUR_PINS,
  },
  // Pin lists for these come from Wokwi's board.json, so names match.
  'esp32-devkit-c-v4': { type: 'board-esp32-devkit-c-v4', partId: 'esp' },
  'esp32-s3': { type: 'board-esp32-s3-devkitc-1', partId: 'esp' },
  'esp32-c3': { type: 'board-esp32-c3-devkitm-1', partId: 'esp' },
  'xiao-esp32-s3': { type: 'board-xiao-esp32-s3', partId: 'esp' },
  'xiao-esp32-c3': { type: 'board-xiao-esp32-c3', partId: 'esp' },
  'stm32-bluepill': { type: 'board-stm32-bluepill', partId: 'stm32' },
  attiny85: { type: 'wokwi-attiny85', partId: 'tiny' },
  // Nearest real Wokwi parts for boards Wokwi doesn't have.
  'wemos-lolin32-lite': {
    type: 'wokwi-esp32-devkit-v1',
    partId: 'esp',
    toWokwi: viaEsp32V1({ '3V': '3V3', GND: 'GND.1', '0': null }),
    substituteNote: 'an ESP32 DevKit V1 (same chip, wired by GPIO number)',
  },
  'esp32-cam': {
    type: 'wokwi-esp32-devkit-v1',
    partId: 'esp',
    toWokwi: viaEsp32V1({
      '5V.1': 'VIN',
      'GND.1': 'GND.1',
      'GND.2': 'GND.2',
      'GND.3': 'GND.1',
      RX: 'RX0',
      TX: 'TX0',
      VCC: null,
      '0': null,
    }),
    substituteNote: 'an ESP32 DevKit V1 (no camera; wired by GPIO number)',
  },
  'aitewinrobot-esp32c3-supermini': {
    type: 'board-esp32-c3-devkitm-1',
    partId: 'esp',
    toWokwi: (pin) => C3_SUPERMINI_TO_WOKWI[pin] ?? (C3_DEVKIT_GPIOS.has(pin) ? pin : null),
    substituteNote: 'an ESP32-C3 DevKitM-1 (same chip, wired by GPIO number)',
  },
};

function boardKindFromWokwiType(type: string): BoardKind | undefined {
  if (WOKWI_TYPE_TO_BOARD[type]) return WOKWI_TYPE_TO_BOARD[type];
  // Our own fallback for boards Wokwi has no part for: `board-<kind>`.
  const kind = type.startsWith('board-') ? type.slice(6) : '';
  return kind && Object.prototype.hasOwnProperty.call(BOARD_KIND_LABELS, kind)
    ? (kind as BoardKind)
    : undefined;
}

/** Wokwi pin name for one of our board pins (null = Wokwi's part has no such pin). */
export function boardPinToWokwi(kind: BoardKind, pin: string): string | null {
  const spec = WOKWI_BOARDS[kind];
  return spec?.toWokwi ? spec.toWokwi(pin) : pin;
}

/** Our pin name for a Wokwi board pin. */
export function boardPinFromWokwi(kind: BoardKind, pin: string): string {
  const spec = WOKWI_BOARDS[kind];
  return spec?.fromWokwi ? spec.fromWokwi(pin) : pin;
}

function boardLabel(b: VlxBoard): string {
  const kindLabel = BOARD_KIND_LABELS[b.boardKind as BoardKind] ?? b.boardKind;
  return b.name ? `"${b.name}" (${kindLabel})` : kindLabel;
}

// ── Pin name aliases ─────────────────────────────────────────────────────────

// Maps Wokwi connection "signal" pin names to wokwi-element physical pin names.
// Wokwi boards (e.g. board-ssd1306) use different naming than the bare elements.
const COMPONENT_PIN_ALIASES: Record<string, Record<string, string>> = {
  ssd1306: {
    SDA: 'DATA',
    SCL: 'CLK',
    VCC: 'VIN',
  },
};

function normalizePinName(metadataId: string, pinName: string): string {
  return COMPONENT_PIN_ALIASES[metadataId]?.[pinName] ?? pinName;
}

// Our I2C SSD1306 → Wokwi's OLED part (board-ssd1306: GND, VCC, SCL, SDA).
const SSD1306_TO_WOKWI: Record<string, string> = { DATA: 'SDA', CLK: 'SCL', VIN: 'VCC', GND: 'GND' };
const SSD1306_IDS = new Set(['ssd1306', 'ssd1306-i2c']);

// ── Color helpers ─────────────────────────────────────────────────────────────

const COLOR_NAME_TO_HEX: Record<string, string> = {
  red: '#ff0000',
  black: '#000000',
  green: '#00c800',
  blue: '#0000ff',
  yellow: '#ffff00',
  orange: '#ff8800',
  white: '#ffffff',
  gray: '#808080',
  grey: '#808080',
  purple: '#800080',
  pink: '#ff69b4',
  cyan: '#00ffff',
  gold: '#ffd700',
  brown: '#8b4513',
  magenta: '#ff00ff',
  lime: '#00ff00',
  violet: '#ee82ee',
  maroon: '#800000',
  navy: '#000080',
  teal: '#008080',
};

const HEX_TO_COLOR_NAME: Record<string, string> = {
  '#ff0000': 'red',
  '#000000': 'black',
  '#00ff00': 'green',
  '#00c800': 'green',
  '#0000ff': 'blue',
  '#ffff00': 'yellow',
  '#ff8800': 'orange',
  '#ffffff': 'white',
  '#808080': 'gray',
  '#800080': 'purple',
  '#00ffff': 'cyan',
  '#ffd700': 'gold',
};

function colorToHex(color: unknown): string {
  if (typeof color !== 'string' || !color) return '#888888';
  if (color.startsWith('#')) return color.toLowerCase();
  return COLOR_NAME_TO_HEX[color.toLowerCase()] ?? '#888888';
}

function hexToColorName(hex: string): string {
  return HEX_TO_COLOR_NAME[hex.toLowerCase()] ?? hex;
}

// ── Type conversion ───────────────────────────────────────────────────────────

function wokwiTypeToMetadataId(type: string): string {
  if (type.startsWith('wokwi-')) return type.slice(6);
  if (type.startsWith('board-')) return type.slice(6);
  return type;
}

function metadataIdToWokwiType(metadataId: string): string {
  if (metadataId.startsWith('wokwi-') || metadataId.startsWith('board-')) return metadataId;
  return `wokwi-${metadataId}`;
}

/** Small stable hash (FNV-1a) used to detect edits to diagram.json. */
function hashText(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** "a, b, c and 4 more" — keeps warnings short. */
function listSome(items: string[], max = 5): string {
  const uniq = [...new Set(items)];
  if (uniq.length <= max) return uniq.join(', ');
  return `${uniq.slice(0, max).join(', ')} and ${uniq.length - max} more`;
}

// ── Custom chips ──────────────────────────────────────────────────────────────

// Properties CircuitMuse keeps on a custom-chip that are not Wokwi attrs.
const CHIP_INTERNAL_PROPS = new Set([
  'chipName',
  'sourceC',
  'chipJson',
  'wasmBase64',
  'romBytes',
  'programFile',
  'programTarget',
  'attrs',
  'rotation',
]);

function chipSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'chip';
}

// ── Library list parser ───────────────────────────────────────────────────────

/**
 * Parse the contents of a Wokwi libraries.txt file.
 * - Strips blank lines and # comments
 * - Includes Wokwi-hosted entries in the form  name@wokwi:hash
 *   so the backend can download and install them from wokwi.com
 */
export function parseLibrariesTxt(content: string): string[] {
  const libs: string[] = [];
  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    libs.push(line);
  }
  return libs;
}

// ── Export ────────────────────────────────────────────────────────────────────

interface WokwiConversion {
  diagram: WokwiDiagram;
  warnings: string[];
  /** <name>.chip.json / <name>.chip.c for every custom chip. */
  chipFiles: Array<{ name: string; content: string }>;
}

function convertToWokwi(payload: VlxPayload): WokwiConversion {
  const warnings: string[] = [];
  const board =
    payload.boards.find((b) => b.id === payload.activeBoardId) ?? payload.boards[0];
  const otherBoards = payload.boards.filter((b) => b !== board);
  const otherBoardIds = new Set(otherBoards.map((b) => b.id));
  const parts: WokwiPart[] = [];
  const partIdMap = new Map<string, string>();
  const takenIds = new Set(payload.components.map((c) => c.id));
  const kind = board?.boardKind as BoardKind | undefined;
  const spec = kind ? WOKWI_BOARDS[kind] : undefined;

  if (board && kind) {
    let partId = spec?.partId ?? 'board';
    while (takenIds.has(partId)) partId = `${partId}-board`;
    partIdMap.set(board.id, partId);
    parts.push({
      type: spec?.type ?? `board-${kind}`,
      id: partId,
      top: Math.round(board.y),
      left: Math.round(board.x),
      attrs: {},
    });
    if (!spec) {
      warnings.push(
        `Wokwi has no known part for the ${boardLabel(board)}; it was written as "board-${kind}", which Wokwi may not open.`,
      );
    } else if (spec.substituteNote) {
      warnings.push(
        `Wokwi has no ${boardLabel(board)}, so it was written as ${spec.substituteNote}.`,
      );
    }
  }

  // Pin translation for components whose Wokwi part names pins differently.
  const pinMapFor = new Map<string, Record<string, string>>();
  const chipFiles: WokwiConversion['chipFiles'] = [];
  const chipNameByContent = new Map<string, string>();
  const usedChipNames = new Set<string>();

  for (const c of payload.components) {
    const props = (c.properties ?? {}) as Record<string, unknown>;
    const { rotation } = props;
    const attrs: Record<string, unknown> = {};
    let type = metadataIdToWokwiType(c.metadataId);

    if (c.metadataId === 'custom-chip') {
      const sourceC = typeof props.sourceC === 'string' ? props.sourceC : '';
      const chipJson = typeof props.chipJson === 'string' ? props.chipJson : '';
      let declared = '';
      try {
        const parsed = JSON.parse(chipJson || '{}') as { name?: unknown };
        if (typeof parsed.name === 'string') declared = parsed.name;
      } catch {
        // Bad chip.json is exported as-is; Wokwi will report it.
      }
      const label = String(props.chipName || declared || c.id);
      const key = `${chipJson}\u0000${sourceC}`;
      let name = chipNameByContent.get(key);
      if (!name) {
        const base = chipSlug(label);
        name = base;
        for (let n = 2; usedChipNames.has(name); n++) name = `${base}-${n}`;
        usedChipNames.add(name);
        chipNameByContent.set(key, name);
        chipFiles.push({ name: `${name}.chip.json`, content: chipJson || '{"pins":[]}' });
        chipFiles.push({ name: `${name}.chip.c`, content: sourceC });
      }
      type = `chip-${name}`;
      if (!sourceC.trim()) {
        warnings.push(`Custom chip "${label}" has no C source, so Wokwi cannot build it.`);
      }
      if (props.programFile || props.romBytes) {
        warnings.push(`Custom chip "${label}" loads a program file; Wokwi chips can't, so it was left out.`);
      }
      if (props.attrs && typeof props.attrs === 'object') {
        for (const [k, v] of Object.entries(props.attrs as Record<string, unknown>)) {
          if (v !== undefined && v !== null) attrs[k] = String(v);
        }
      }
      for (const [k, v] of Object.entries(props)) {
        if (CHIP_INTERNAL_PROPS.has(k) || v === undefined || v === null) continue;
        attrs[k] = typeof v === 'object' ? JSON.stringify(v) : String(v);
      }
    } else {
      for (const [k, v] of Object.entries(props)) {
        if (k === 'rotation' || v === undefined || v === null) continue;
        // Wokwi attrs are flat strings; nested values only live in the snapshot.
        attrs[k] = typeof v === 'object' ? JSON.stringify(v) : String(v);
      }
      if (SSD1306_IDS.has(c.metadataId)) {
        // Only the I2C pins exist on Wokwi's board-ssd1306.
        const wired = payload.wires.flatMap((w) => [w.start, w.end]).filter((e) => e.componentId === c.id);
        if (wired.every((e) => SSD1306_TO_WOKWI[e.pinName])) {
          type = 'board-ssd1306';
          pinMapFor.set(c.id, SSD1306_TO_WOKWI);
        }
      }
    }

    const part: WokwiPart = {
      type,
      id: c.id,
      top: Math.round(c.y),
      left: Math.round(c.x),
      attrs,
    };
    if (typeof rotation === 'number' && rotation % 360 !== 0) part.rotate = rotation;
    parts.push(part);
    partIdMap.set(c.id, c.id);
  }

  const connections: WokwiDiagram['connections'] = [];
  let toOtherBoards = 0;
  let toMissing = 0;
  const unmappedPins: string[] = [];
  const mapPin = (componentId: string, pin: string): string | null => {
    if (board && componentId === board.id && kind) return boardPinToWokwi(kind, pin);
    return pinMapFor.get(componentId)?.[pin] ?? pin;
  };
  for (const w of payload.wires) {
    const ends = [w.start, w.end];
    if (ends.some((e) => otherBoardIds.has(e.componentId))) {
      toOtherBoards++;
      continue;
    }
    const a = partIdMap.get(w.start.componentId);
    const b = partIdMap.get(w.end.componentId);
    if (!a || !b) {
      toMissing++;
      continue;
    }
    const pa = mapPin(w.start.componentId, w.start.pinName);
    const pb = mapPin(w.end.componentId, w.end.pinName);
    if (pa === null || pb === null) {
      if (pa === null) unmappedPins.push(w.start.pinName);
      if (pb === null) unmappedPins.push(w.end.pinName);
      continue;
    }
    connections.push([`${a}:${pa}`, `${b}:${pb}`, hexToColorName(w.color ?? '#888888'), []]);
  }

  if (otherBoards.length) {
    warnings.push(
      `Wokwi diagrams hold one board, so only the ${board ? boardLabel(board) : 'first board'} was exported to diagram.json. ` +
        `Left out: ${listSome(otherBoards.map(boardLabel))}` +
        (toOtherBoards ? ` and ${toOtherBoards} wire(s) to them` : '') +
        ', plus their code. They are kept in circuit-muse.vlx inside the zip.',
    );
  }
  if (unmappedPins.length && board) {
    warnings.push(
      `${unmappedPins.length} wire(s) use ${boardLabel(board)} pins Wokwi's part doesn't have (${listSome(unmappedPins)}) and were left out of diagram.json.`,
    );
  }
  if (toMissing) {
    warnings.push(`${toMissing} wire(s) pointed at parts that no longer exist and were left out.`);
  }

  return {
    diagram: { version: 1, author: 'CircuitMuse', editor: 'wokwi', parts, connections },
    warnings,
    chipFiles,
  };
}

/**
 * Build the Wokwi diagram for a project snapshot. Uses the active board (or
 * the first one); wires to other boards are left out because Wokwi can't
 * express them (see `buildWokwiExport` for the matching warnings).
 */
export function buildWokwiDiagram(payload: VlxPayload): WokwiDiagram {
  return convertToWokwi(payload).diagram;
}

/** Build the .zip plus the list of things diagram.json could not hold. */
export async function buildWokwiExport(
  payload: VlxPayload = buildVlxPayload(),
): Promise<WokwiExport> {
  const { diagram, warnings, chipFiles } = convertToWokwi(payload);
  const zip = new JSZip();
  const diagramText = JSON.stringify(diagram, null, 2);
  zip.file('diagram.json', diagramText);
  zip.file(
    'wokwi-project.txt',
    `Exported from CircuitMuse\n\nSimulate this project on https://circuit-muse.dev\n`,
  );

  // Sketch files of the board that went into diagram.json.
  const board = payload.boards.find((b) => b.id === payload.activeBoardId) ?? payload.boards[0];
  const files = board ? (payload.fileGroups[board.activeFileGroupId] ?? []) : [];
  const written = new Set<string>();
  for (const f of files) {
    if (f.name === EMBEDDED_PROJECT_FILE || f.name === 'diagram.json') continue;
    zip.file(f.name, f.content);
    written.add(f.name);
  }
  for (const f of chipFiles) {
    if (written.has(f.name)) {
      warnings.push(`Chip file ${f.name} clashes with a sketch file of the same name and was left out.`);
      continue;
    }
    zip.file(f.name, f.content);
    written.add(f.name);
  }
  const libraries = board?.libraries ?? [];
  if (libraries.length && !written.has('libraries.txt')) {
    zip.file('libraries.txt', libraries.join('\n') + '\n');
  }

  zip.file(
    EMBEDDED_PROJECT_FILE,
    JSON.stringify({ ...payload, wokwiDiagramHash: hashText(diagramText) }, null, 2),
  );
  const blob = await zip.generateAsync({ type: 'blob' });
  return { blob, diagram, warnings };
}

/** Build the .zip for a snapshot (defaults to the current workspace). */
export async function buildWokwiZipBlob(
  payload: VlxPayload = buildVlxPayload(),
): Promise<Blob> {
  return (await buildWokwiExport(payload)).blob;
}

/**
 * Export the current workspace as a Wokwi zip named after the project and
 * trigger a download. Returns the warnings (what diagram.json couldn't hold)
 * so the caller can show them.
 */
export async function exportToWokwiZip(projectName: string): Promise<string[]> {
  const { blob, warnings } = await buildWokwiExport(buildVlxPayload({ name: projectName }));
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const base = (projectName || 'circuit-muse-project')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  a.download = `${base || 'circuit-muse-project'}.zip`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return warnings;
}

// ── Import ────────────────────────────────────────────────────────────────────

const CODE_EXTS = new Set(['.ino', '.h', '.hpp', '.cpp', '.c', '.py']);

/** Wokwi parts CircuitMuse has no equivalent for (dropped with a warning). */
const UNSUPPORTED_PART = /^wokwi-breadboard(-|$)/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function num(value: unknown, fallback: number): number {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : fallback;
}

/** True when the component catalogue is loaded and lacks `metadataId`. */
function isUnknownPart(metadataId: string): boolean {
  if (metadataId === 'custom-chip') return false;
  try {
    return registry.isLoaded && registry.getComponentCount() > 0 && !registry.getById(metadataId);
  } catch {
    return false;
  }
}

/**
 * Parse a Wokwi (or CircuitMuse-exported) zip into a validated project.
 * Does NOT touch the stores — call `applyProjectPayload` with the result.
 */
export async function importFromWokwiZip(file: File | Blob): Promise<WokwiZipImport> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(file);
  } catch (err) {
    throw new VlxParseError(`This is not a valid .zip file (${(err as Error).message}).`);
  }

  // diagram.json is required (at the root, or inside a single top folder).
  const diagramPath =
    zip.file('diagram.json')?.name ??
    Object.keys(zip.files).find((n) => n.endsWith('/diagram.json') && !n.startsWith('__MACOSX'));
  if (!diagramPath) throw new VlxParseError('No diagram.json found in the zip file.');
  const root = diagramPath.slice(0, diagramPath.length - 'diagram.json'.length);
  const diagramText = await zip.file(diagramPath)!.async('string');

  // Parse libraries.txt
  const libraries: string[] = [];
  const libEntry = zip.file(`${root}libraries.txt`);
  if (libEntry) {
    libraries.push(...parseLibrariesTxt(await libEntry.async('string')));
  }

  // Lossless path: our own snapshot, if diagram.json wasn't edited since.
  const embedded = zip.file(`${root}${EMBEDDED_PROJECT_FILE}`);
  if (embedded) {
    try {
      const raw = JSON.parse(await embedded.async('string')) as Record<string, unknown>;
      if (raw.wokwiDiagramHash === hashText(diagramText)) {
        delete raw.wokwiDiagramHash;
        const payload = normalizeProjectPayload(raw);
        return withFlatFields(payload, libraries, 'circuit-muse', takePayloadWarnings(payload));
      }
    } catch {
      // Fall through to the plain Wokwi conversion below.
    }
  }

  let diagram: unknown;
  try {
    diagram = JSON.parse(diagramText.charCodeAt(0) === 0xfeff ? diagramText.slice(1) : diagramText);
  } catch (err) {
    throw new VlxParseError(`diagram.json is not valid JSON: ${(err as Error).message}`);
  }
  if (!isPlainObject(diagram) || !Array.isArray(diagram.parts)) {
    throw new VlxParseError('diagram.json has no "parts" list.');
  }
  const warnings: string[] = [];
  const rawParts = diagram.parts.filter(
    (p): p is Record<string, unknown> =>
      isPlainObject(p) && typeof p.type === 'string' && typeof p.id === 'string' && p.id !== '',
  );
  if (rawParts.length !== diagram.parts.length) {
    warnings.push(`${diagram.parts.length - rawParts.length} invalid part(s) were skipped.`);
  }

  // Read code files. Files next to diagram.json win over same-named files in
  // other folders; anything dropped that way is reported.
  const files: Array<{ name: string; content: string }> = [];
  const chipSources = new Map<string, { c?: string; json?: string }>();
  const duplicates: string[] = [];
  const entries = Object.entries(zip.files)
    .filter(([name, entry]) => !entry.dir && !name.startsWith('__MACOSX'))
    .sort(([a], [b]) => {
      const rank = (n: string) => (n.startsWith(root) && !n.slice(root.length).includes('/') ? 0 : 1);
      return rank(a) - rank(b) || a.split('/').length - b.split('/').length || a.localeCompare(b);
    });
  for (const [filename, entry] of entries) {
    const basename = filename.split('/').pop() ?? filename;
    const chip = /^(.+)\.chip\.(c|json)$/i.exec(basename);
    if (chip) {
      // Custom chip sources belong to the chip, never to the sketch.
      const slot = chipSources.get(chip[1]) ?? {};
      const field = chip[2].toLowerCase() === 'c' ? 'c' : 'json';
      if (slot[field] !== undefined) {
        duplicates.push(filename);
        continue;
      }
      slot[field] = await entry.async('string');
      chipSources.set(chip[1], slot);
      continue;
    }
    const dot = basename.lastIndexOf('.');
    const ext = dot >= 0 ? basename.slice(dot).toLowerCase() : '';
    if (!CODE_EXTS.has(ext)) continue;
    if (files.some((f) => f.name === basename)) {
      duplicates.push(filename);
      continue;
    }
    files.push({ name: basename, content: await entry.async('string') });
  }
  if (duplicates.length) {
    warnings.push(
      `${duplicates.length} file(s) share a name with a file already loaded and were skipped: ${listSome(duplicates)}.`,
    );
  }
  // Main file first (.ino, or main.py for MicroPython), then alphabetically.
  const rank = (n: string) => (n.endsWith('.ino') ? 0 : n === 'main.py' ? 1 : 2);
  files.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
  const codeIsPython = files.length > 0 && !files.some((f) => f.name.endsWith('.ino')) && files.some((f) => f.name.endsWith('.py'));

  const hasCode = files.some((f) => f.content.trim() !== '');

  // Detect board
  const boardPart = rawParts.find((p) => boardKindFromWokwiType(p.type as string));
  let boardKind = boardPart ? boardKindFromWokwiType(boardPart.type as string) : undefined;
  if (!boardKind && hasCode) {
    // Keep the code reachable: fall back to a default board, as before.
    boardKind = codeIsPython ? 'raspberry-pi-pico' : 'arduino-uno';
    warnings.push(`No supported board was found in diagram.json; the code was loaded onto a ${BOARD_KIND_LABELS[boardKind]}.`);
  }
  const boardId = boardKind ?? null; // first board of a kind uses its kind as id

  // Board position from diagram. Apply a minimum offset so the board is never
  // crammed against the canvas top-left corner (Wokwi diagrams often use 0,0).
  const MIN_OFFSET = 50;
  const rawBoardX = boardPart ? num(boardPart.left, MIN_OFFSET) : MIN_OFFSET;
  const rawBoardY = boardPart ? num(boardPart.top, MIN_OFFSET) : MIN_OFFSET;
  const offsetX = rawBoardX < MIN_OFFSET ? MIN_OFFSET - rawBoardX : 0;
  const offsetY = rawBoardY < MIN_OFFSET ? MIN_OFFSET - rawBoardY : 0;

  // Convert non-board parts to CircuitMuse components.
  const usedIds = new Set<string>(boardId ? [boardId] : []);
  const idMap = new Map<string, string>();
  if (boardPart && boardId) idMap.set(boardPart.id as string, boardId);
  const droppedParts = new Map<string, string>(); // wokwi id → reason label
  const unknownTypes: string[] = [];
  const usedChips = new Set<string>();
  const components: CircuitMuseComponent[] = [];
  for (const p of rawParts) {
    if (p === boardPart) continue;
    const type = p.type as string;
    if (boardKindFromWokwiType(type)) {
      warnings.push(`Extra board "${p.id}" (${type}) was skipped: Wokwi diagrams hold one board.`);
      droppedParts.set(p.id as string, type);
      continue;
    }
    if (UNSUPPORTED_PART.test(type)) {
      droppedParts.set(p.id as string, type);
      continue;
    }
    let id = p.id as string;
    while (usedIds.has(id)) id = `${id}-1`;
    usedIds.add(id);
    idMap.set(p.id as string, id);
    const attrs: Record<string, unknown> = isPlainObject(p.attrs) ? { ...p.attrs } : {};
    const rotate = num(p.rotate, 0);
    let metadataId = wokwiTypeToMetadataId(type);
    let properties: Record<string, unknown> = attrs;

    if (type.startsWith('chip-')) {
      const name = type.slice(5);
      usedChips.add(name);
      const src = chipSources.get(name) ?? {};
      if (src.json === undefined) {
        warnings.push(`Custom chip "${name}" has no ${name}.chip.json in the zip; its pins are unknown.`);
      }
      if (src.c === undefined) {
        warnings.push(`Custom chip "${name}" has no ${name}.chip.c in the zip; it won't run until you add its code.`);
      }
      const chipAttrs: Record<string, number> = {};
      for (const [k, v] of Object.entries(attrs)) {
        const n = Number(v);
        if (Number.isFinite(n)) chipAttrs[k] = n;
      }
      metadataId = 'custom-chip';
      properties = {
        chipName: name,
        sourceC: src.c ?? '',
        chipJson: src.json ?? JSON.stringify({ name, pins: [] }),
        wasmBase64: '',
      };
      if (Object.keys(chipAttrs).length) properties.attrs = chipAttrs;
    } else if (isUnknownPart(metadataId)) {
      unknownTypes.push(type);
    }
    if (rotate) properties.rotation = rotate;
    components.push({
      id,
      metadataId,
      x: num(p.left, 0) + offsetX,
      y: num(p.top, 0) + offsetY,
      properties,
    });
  }
  const unsupported = [...droppedParts.values()].filter((t) => UNSUPPORTED_PART.test(t));
  if (unsupported.length) {
    warnings.push(
      `${unsupported.length} part(s) CircuitMuse doesn't have were skipped (${listSome(unsupported)}); connections made through them are lost.`,
    );
  }
  if (unknownTypes.length) {
    warnings.push(
      `${unknownTypes.length} part type(s) are not in CircuitMuse's parts list and may not show up: ${listSome(unknownTypes)}.`,
    );
  }
  const unusedChips = [...chipSources.keys()].filter((n) => !usedChips.has(n));
  if (unusedChips.length) {
    warnings.push(`Custom chip files not used by any part were not loaded: ${listSome(unusedChips.map((n) => `${n}.chip.*`))}.`);
  }

  // Convert connections to CircuitMuse wires
  const wires: Wire[] = [];
  const connections = Array.isArray(diagram.connections) ? diagram.connections : [];
  let skipped = 0;
  let toDropped = 0;
  const badBoardPins: string[] = [];
  const boardSpec = boardKind ? WOKWI_BOARDS[boardKind] : undefined;
  const metaOf = (id: string) => components.find((c) => c.id === id)?.metadataId ?? '';
  const pinOf = (id: string, pin: string): string | null => {
    if (boardId && id === boardId && boardKind) {
      const ours = boardPinFromWokwi(boardKind, pin);
      if (boardSpec?.ourPins && !boardSpec.ourPins.has(ours)) return null;
      return ours;
    }
    return normalizePinName(metaOf(id), pin);
  };
  const stamp = Date.now().toString(36);
  connections.forEach((conn, i) => {
    if (!Array.isArray(conn) || typeof conn[0] !== 'string' || typeof conn[1] !== 'string') {
      skipped++;
      return;
    }
    const [startStr, endStr, color] = conn as [string, string, unknown];
    const split = (s: string) => {
      const colon = s.indexOf(':');
      return colon >= 0 ? [s.slice(0, colon), s.slice(colon + 1)] : [s, ''];
    };
    const [startRaw, startPin] = split(startStr);
    const [endRaw, endPin] = split(endStr);
    if (droppedParts.has(startRaw) || droppedParts.has(endRaw)) {
      toDropped++;
      return;
    }
    const startId = idMap.get(startRaw);
    const endId = idMap.get(endRaw);
    if (!startId || !endId) {
      skipped++;
      return;
    }
    const sp = pinOf(startId, startPin);
    const ep = pinOf(endId, endPin);
    if (sp === null || ep === null) {
      if (sp === null) badBoardPins.push(startPin);
      if (ep === null) badBoardPins.push(endPin);
      return;
    }
    wires.push({
      id: `wire-${i}-${stamp}`,
      start: { componentId: startId, pinName: sp, x: 0, y: 0 },
      end: { componentId: endId, pinName: ep, x: 0, y: 0 },
      waypoints: [],
      color: colorToHex(color),
    });
  });
  if (skipped) warnings.push(`${skipped} connection(s) pointed at unknown parts and were skipped.`);
  if (toDropped) warnings.push(`${toDropped} connection(s) to skipped parts were left out.`);
  if (badBoardPins.length && boardKind) {
    warnings.push(
      `${badBoardPins.length} connection(s) use ${BOARD_KIND_LABELS[boardKind]} pins CircuitMuse doesn't have (${listSome(badBoardPins)}) and were skipped.`,
    );
  }

  const raw = {
    format: VLX_FORMAT,
    version: VLX_VERSION,
    boards: boardId
      ? [
          {
            id: boardId,
            boardKind: boardKind!,
            x: rawBoardX + offsetX,
            y: rawBoardY + offsetY,
            activeFileGroupId: boardFileGroupId(boardId),
            languageMode: codeIsPython ? 'micropython' : 'arduino',
          },
        ]
      : [],
    fileGroups: boardId ? { [boardFileGroupId(boardId)]: files } : {},
    components,
    wires,
    activeBoardId: boardId,
  };
  if (!boardId && files.length === 0 && components.length === 0) {
    warnings.push('diagram.json has no parts CircuitMuse can load.');
  }
  const payload = normalizeProjectPayload(raw);
  return withFlatFields(payload, libraries, 'wokwi', [...warnings, ...takePayloadWarnings(payload)]);
}
