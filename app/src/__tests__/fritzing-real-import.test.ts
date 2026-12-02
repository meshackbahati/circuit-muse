// @vitest-environment jsdom
/**
 * Fritzing import with real Fritzing naming: core module ids, connectorN ids,
 * breadboard strips/rails, wires chained through bends, parts plugged into
 * each other, custom parts bundled as .fzp, and the schematic fallback.
 * Connectivity is checked by nets, not by exact wire ids.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import JSZip from 'jszip';
import { importFritzingFile, buildFritzingPayload } from '../utils/fritzingImport';
import type { VlxPayload } from '../utils/vlxFile';

const fixture = (name: string) =>
  readFileSync(resolve(__dirname, 'fixtures/fritzing', name), 'utf8');

async function fzz(entries: Record<string, string>): Promise<Blob> {
  const z = new JSZip();
  for (const [n, c] of Object.entries(entries)) z.file(n, c);
  return z.generateAsync({ type: 'blob' });
}

async function load(entries: Record<string, string>) {
  const result = await importFritzingFile(await fzz(entries));
  const payload = buildFritzingPayload(result);
  return { result, payload, nets: netsOf(payload) };
}

/** Pins that are one node inside the part itself. */
function canonical(componentId: string, pin: string): string {
  if (/^GND(\.\d+)?$/.test(pin)) return `${componentId}:GND`;
  const btn = /^([12])\.[lr]$/.exec(pin);
  if (btn) return `${componentId}:btn${btn[1]}`;
  return `${componentId}:${pin}`;
}

function netsOf(payload: VlxPayload) {
  const parent = new Map<string, string>();
  const find = (a: string): string => {
    if (!parent.has(a)) parent.set(a, a);
    const p = parent.get(a)!;
    if (p === a) return a;
    const r = find(p);
    parent.set(a, r);
    return r;
  };
  for (const w of payload.wires) {
    const a = canonical(w.start.componentId, w.start.pinName);
    const b = canonical(w.end.componentId, w.end.pinName);
    parent.set(find(a), find(b));
  }
  return {
    connected: (a: string, b: string) => {
      const [ca, pa] = a.split(':');
      const [cb, pb] = b.split(':');
      return find(canonical(ca, pa)) === find(canonical(cb, pb));
    },
  };
}

describe('Fritzing import — real .fz structure', () => {
  it('Blink on a breadboard: Uno D13 → resistor → LED → GND through strips and the rail', async () => {
    const { result, payload, nets } = await load({
      'Blink.fz': fixture('blink-breadboard.fz'),
      'Blink/Blink.ino': 'void setup(){pinMode(13,OUTPUT);}\nvoid loop(){}',
    });

    expect(result.boardType).toBe('arduino-uno');
    expect(payload.boards).toHaveLength(1);
    expect(payload.components.map((c) => [c.id, c.metadataId])).toEqual([
      ['R1', 'resistor'],
      ['LED1', 'led'],
    ]);
    expect(payload.components[0].properties).toMatchObject({ resistance: '220' });
    expect(payload.components[1].properties).toMatchObject({ color: 'red' });

    expect(nets.connected('arduino-uno:13', 'R1:1')).toBe(true);
    expect(nets.connected('R1:2', 'LED1:A')).toBe(true);
    expect(nets.connected('LED1:C', 'arduino-uno:GND.1')).toBe(true);
    // …and nothing is shorted together.
    expect(nets.connected('arduino-uno:13', 'LED1:A')).toBe(false);
    expect(nets.connected('R1:1', 'R1:2')).toBe(false);
    expect(nets.connected('LED1:A', 'LED1:C')).toBe(false);
    expect(nets.connected('arduino-uno:13', 'arduino-uno:GND.1')).toBe(false);

    // Breadboard and wires are not "unknown parts".
    expect(result.warnings).toEqual([]);
    expect(payload.fileGroups['group-arduino-uno'][0].name).toBe('Blink.ino');
  });

  it('button + LED on direct wires and plugged-in legs', async () => {
    const { result, payload, nets } = await load({
      'Button.fz': fixture('button-led-direct.fz'),
      'Button/Button.ino': 'void setup(){}\nvoid loop(){}',
    });

    expect(payload.components.map((c) => [c.id, c.metadataId])).toEqual([
      ['S1', 'pushbutton'],
      ['R2', 'resistor'],
      ['R1', 'resistor'],
      ['LED1', 'led'],
    ]);
    // Button: D2 on one side (with the pull-down via the bused Pin 2), 5V on the other.
    expect(nets.connected('arduino-uno:2', 'S1:1.l')).toBe(true);
    expect(nets.connected('S1:1.r', 'R2:1')).toBe(true);
    expect(nets.connected('R2:2', 'arduino-uno:GND')).toBe(true);
    expect(nets.connected('S1:2.l', 'arduino-uno:5V')).toBe(true);
    expect(nets.connected('arduino-uno:2', 'arduino-uno:5V')).toBe(false);
    // LED: D13 → (two wire segments) → R1 → LED anode (leg in leg) → cathode → GND.
    expect(nets.connected('arduino-uno:13', 'R1:1')).toBe(true);
    expect(nets.connected('R1:2', 'LED1:A')).toBe(true);
    expect(nets.connected('LED1:C', 'arduino-uno:GND')).toBe(true);
    // The schematic-only wire (D4 ↔ LED anode) doesn't leak into the breadboard view.
    expect(nets.connected('arduino-uno:4', 'LED1:A')).toBe(false);

    const d13 = payload.wires.find((w) => w.start.pinName === '13' || w.end.pinName === '13')!;
    expect(d13.waypoints).toEqual([{ x: 232.5, y: 186.75 }]);
    expect(d13.color).toBe('#ffe24d');

    // Only the part CircuitMuse doesn't know is reported (plus its one wire).
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[0]).toMatch(/SparkFun-Sensors-HIH-4030/);
    expect(result.warnings[1]).toMatch(/^1 wire\(s\)/);
  });
});

// ─── inline sketches for the less common paths ────────────────────────────

type Conn = Record<string, Array<[string, string]>>;

function inst(moduleIdRef: string, idx: string, title: string, conns: Conn, view = 'breadboardView', geom = '<geometry x="0" y="0"/>') {
  const body = Object.entries(conns)
    .map(
      ([cid, to]) =>
        `<connector connectorId="${cid}"><connects>${to
          .map(([m, c]) => `<connect connectorId="${c}" modelIndex="${m}"/>`)
          .join('')}</connects></connector>`,
    )
    .join('');
  const bb = view === 'breadboardView' ? '' : '<breadboardView><geometry x="0" y="0"/></breadboardView>';
  return `<instance moduleIdRef="${moduleIdRef}" modelIndex="${idx}"><title>${title}</title><views>${bb}<${view}>${geom}<connectors>${body}</connectors></${view}></views></instance>`;
}

const wire = (idx: string, a: [string, string], b: [string, string], view = 'breadboardView') =>
  inst('WireModuleID', idx, `Wire${idx}`, { connector0: [a], connector1: [b] }, view, '<geometry x="0" y="0" x1="0" y1="0" x2="10" y2="0"/>').replace(
    '<views><breadboardView><geometry x="0" y="0"/></breadboardView>',
    '<views>',
  );

const sketch = (...instances: string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?><module fritzingVersion="0.9.6"><instances>${instances.join('')}</instances></module>`;

describe('Fritzing import — breadboard variants, custom parts, schematic fallback', () => {
  it('pin-style breadboard + a custom ESP32 part whose .fzp is bundled in the .fzz', async () => {
    const esp32Fzp = `<?xml version="1.0"?><module moduleId="esp32_devkit_v1_user_part"><title>ESP32 DevKit</title>
      <connectors>
        <connector id="connector0" name="GPIO2" type="male"/>
        <connector id="connector1" name="GND" type="male"/>
        <connector id="connector2" name="VIN" type="male"/>
      </connectors></module>`;
    const xml = sketch(
      inst('esp32_devkit_v1_user_part', '1', 'ESP32', {}),
      inst('Breadboard-RSR03MB102-ModuleID', '2', 'Breadboard1', {}),
      inst('LED-genedb611bf8177f41ac9c325217070f0c62ColorLEDModuleID', '3', 'LED1', {
        connector1: [['2', 'pin10F']],
        connector0: [['2', 'pin11F']],
      }),
      wire('10', ['1', 'connector0'], ['2', 'pin10J']),
      wire('11', ['2', 'pin11J'], ['2', 'pin5W']),
      wire('12', ['2', 'pin55W'], ['1', 'connector1']),
    );
    const { result, payload, nets } = await load({ 'esp.fz': xml, 'part.esp32_devkit_v1_user_part.fzp': esp32Fzp });
    expect(result.boardType).toBe('esp32');
    expect(payload.boards[0].boardKind).toBe('esp32');
    expect(nets.connected('esp32:2', 'LED1:A')).toBe(true);
    expect(nets.connected('LED1:C', 'esp32:GND')).toBe(true);
    expect(nets.connected('esp32:2', 'esp32:GND')).toBe(false);
    expect(result.warnings).toEqual([]);
  });

  it('full letter-style breadboard: rails split at the middle, strips stop at the gap', async () => {
    const xml = sketch(
      inst('arduino_Uno_Rev3(fix)', '1', 'Uno', {}),
      inst('BreadboardModuleID', '2', 'Breadboard1', {}),
      inst('ResistorModuleID', '3', 'R1', { connector0: [['2', 'W8']], connector1: [['2', 'E20']] }),
      inst('ResistorModuleID', '4', 'R2', { connector0: [['2', 'W40']], connector1: [['2', 'F20']] }),
      wire('10', ['1', 'connector87'], ['2', 'W3']),
    );
    const { nets } = await load({ 'r.fz': xml });
    expect(nets.connected('arduino-uno:5V', 'R1:1')).toBe(true); // same rail half
    expect(nets.connected('arduino-uno:5V', 'R2:1')).toBe(false); // other rail half
    expect(nets.connected('R1:2', 'R2:2')).toBe(false); // E20 and F20 are across the gap
  });

  it('falls back to the schematic view, joining ground symbols', async () => {
    const sch = (title: string, idx: string, conns: Conn, mod: string) =>
      inst(mod, idx, title, conns, 'schematicView');
    const xml = sketch(
      sch('Uno', '1', {}, 'Arduino Nano3(fix)'),
      sch('R1', '2', {}, 'ResistorModuleID'),
      sch('LED1', '3', {}, '5mmColorLEDModuleID'),
      sch('GND1', '4', { connector0: [] }, 'GroundModuleID'),
      sch('GND2', '5', { connector0: [] }, 'GroundModuleID'),
      wire('10', ['1', 'connector45'], ['2', 'connector0'], 'schematicView'),
      wire('11', ['2', 'connector1'], ['3', 'connector1'], 'schematicView'),
      wire('12', ['3', 'connector0'], ['4', 'connector0'], 'schematicView'),
      wire('13', ['5', 'connector0'], ['1', 'connector19'], 'schematicView'),
    );
    const { result, nets } = await load({ 's.fz': xml });
    expect(result.boardType).toBe('arduino-nano');
    expect(nets.connected('arduino-nano:13', 'R1:1')).toBe(true);
    expect(nets.connected('R1:2', 'LED1:A')).toBe(true);
    expect(nets.connected('LED1:C', 'arduino-nano:GND.1')).toBe(true);
  });
});
