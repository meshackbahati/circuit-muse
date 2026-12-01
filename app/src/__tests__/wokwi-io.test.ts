// @vitest-environment jsdom
/**
 * Wokwi import/export must map pins to names that really exist on both
 * sides, keep custom chips out of the sketch, and report (never silently
 * drop) anything diagram.json can't hold.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import JSZip from 'jszip';
import '../components/circuit-components/Esp32Element';
import '../components/circuit-components/PiPicoWElement';
import {
  importFromWokwiZip,
  buildWokwiExport,
  boardPinToWokwi,
  boardPinFromWokwi,
  ESP32_V1_OUR_PINS,
  EMBEDDED_PROJECT_FILE,
} from '../utils/wokwiZip';
import {
  normalizeProjectPayload,
  takePayloadWarnings,
  announceProjectIo,
  PROJECT_IO_NOTICE_EVENT,
  VLX_FORMAT,
} from '../utils/vlxFile';
import { importProjectFile } from '../utils/importProject';

function elementPins(tag: string, kind?: string): Set<string> {
  const el = document.createElement(tag) as HTMLElement & { pinInfo: Array<{ name: string }> };
  if (kind) el.setAttribute('board-kind', kind);
  return new Set(el.pinInfo.map((p) => p.name));
}

async function zipOf(files: Record<string, string>): Promise<Blob> {
  const z = new JSZip();
  for (const [name, content] of Object.entries(files)) z.file(name, content);
  return z.generateAsync({ type: 'blob' });
}

/** Re-zip an export without our snapshot, as if it came back from Wokwi. */
async function withoutSnapshot(blob: Blob): Promise<Blob> {
  const zip = await JSZip.loadAsync(blob);
  zip.remove(EMBEDDED_PROJECT_FILE);
  return zip.generateAsync({ type: 'blob' });
}

function endpoints(wires: Array<{ start: { componentId: string; pinName: string }; end: { componentId: string; pinName: string } }>) {
  return wires.map((w) => `${w.start.componentId}:${w.start.pinName} -> ${w.end.componentId}:${w.end.pinName}`).sort();
}

// A diagram.json shaped like a real Wokwi ESP32 project (real Wokwi pin names).
const ESP32_DIAGRAM = {
  version: 1,
  author: 'Uri Shaked',
  editor: 'wokwi',
  parts: [
    { type: 'wokwi-esp32-devkit-v1', id: 'esp', top: 0, left: 0, attrs: {} },
    { type: 'wokwi-led', id: 'led1', top: 30, left: 180, attrs: { color: 'red' } },
    { type: 'wokwi-resistor', id: 'r1', top: 120, left: 170, rotate: 90, attrs: { value: '220' } },
    { type: 'wokwi-pushbutton', id: 'btn1', top: 200, left: -120, attrs: { color: 'green' } },
    { type: 'wokwi-dht22', id: 'dht1', top: -90, left: 150, attrs: {} },
    { type: 'wokwi-potentiometer', id: 'pot1', top: 60, left: -160, attrs: {} },
  ],
  connections: [
    ['esp:TX0', '$serialMonitor:RX', '', []],
    ['esp:RX0', '$serialMonitor:TX', '', []],
    ['esp:D2', 'r1:1', 'green', ['v0']],
    ['r1:2', 'led1:A', 'green', []],
    ['led1:C', 'esp:GND.1', 'black', []],
    ['btn1:1.l', 'esp:D4', 'blue', []],
    ['btn1:2.l', 'esp:GND.2', 'black', []],
    ['dht1:SDA', 'esp:D15', 'gold', []],
    ['dht1:VCC', 'esp:3V3', 'red', []],
    ['dht1:GND', 'esp:GND.1', 'black', []],
    ['pot1:SIG', 'esp:D34', 'purple', []],
    ['pot1:VCC', 'esp:VIN', 'red', []],
    ['pot1:GND', 'esp:GND.2', 'black', []],
    ['esp:D23', 'esp:TX2', 'orange', []],
  ],
};
const BOARD_CONNECTIONS = ESP32_DIAGRAM.connections.filter((c) => !String(c[1]).startsWith('$')).length;

describe('ESP32 DevKit V1 pin names', () => {
  it('our pin list matches the real element', () => {
    expect(new Set(ESP32_V1_OUR_PINS)).toEqual(elementPins('circuit-muse-esp32', 'esp32'));
  });

  it('maps every pin both ways', () => {
    for (const pin of ESP32_V1_OUR_PINS) {
      const w = boardPinToWokwi('esp32', pin);
      expect(w, pin).not.toBeNull();
      const back = boardPinFromWokwi('esp32', w!);
      // 16/17 share a pad with RX2/TX2, so they come back as the label.
      expect(back === pin || (pin === '16' && back === 'RX2') || (pin === '17' && back === 'TX2'), `${pin} -> ${w} -> ${back}`).toBe(true);
    }
    expect(boardPinToWokwi('esp32', '2')).toBe('D2');
    expect(boardPinToWokwi('esp32', 'GND')).toBe('GND.2');
    expect(boardPinToWokwi('esp32', 'GND2')).toBe('GND.1');
    expect(boardPinFromWokwi('esp32', 'D23')).toBe('23');
  });

  it('imports a real Wokwi ESP32 diagram with every wire on a real pin', async () => {
    const result = await importFromWokwiZip(
      await zipOf({ 'diagram.json': JSON.stringify(ESP32_DIAGRAM), 'sketch.ino': 'void setup(){}\nvoid loop(){}' }),
    );
    const pins = elementPins('circuit-muse-esp32', 'esp32');
    expect(result.payload.boards[0].boardKind).toBe('esp32');
    expect(result.payload.wires).toHaveLength(BOARD_CONNECTIONS);
    for (const w of result.payload.wires) {
      for (const e of [w.start, w.end]) {
        if (e.componentId === 'esp32') expect(pins.has(e.pinName), e.pinName).toBe(true);
      }
    }
    expect(endpoints(result.payload.wires)).toContain('esp32:2 -> r1:1');
    expect(endpoints(result.payload.wires)).toContain('led1:C -> esp32:GND2');
    expect(endpoints(result.payload.wires)).toContain('btn1:2.l -> esp32:GND');
    // The two $serialMonitor links are Wokwi-only and are reported.
    expect(result.warnings.join(' ')).toMatch(/2 connection/);
  });

  it('drops (and reports) wires to pins our board does not have', async () => {
    const diagram = {
      ...ESP32_DIAGRAM,
      connections: [['esp:D2', 'led1:A', 'green', []], ['esp:D0', 'led1:C', 'black', []]],
    };
    const result = await importFromWokwiZip(await zipOf({ 'diagram.json': JSON.stringify(diagram) }));
    expect(result.payload.wires).toHaveLength(1);
    expect(result.warnings.join(' ')).toMatch(/pins CircuitMuse doesn't have \(D0\)/);
  });

  it('export → Wokwi → import keeps every wire and endpoint', async () => {
    const imported = await importFromWokwiZip(
      await zipOf({ 'diagram.json': JSON.stringify(ESP32_DIAGRAM), 'sketch.ino': '// x' }),
    );
    const out = await buildWokwiExport(imported.payload);
    expect(out.warnings).toEqual([]);
    const conns = out.diagram.connections.map((c) => `${c[0]} ${c[1]}`);
    expect(conns).toContain('esp:D2 r1:1');
    expect(conns).toContain('led1:C esp:GND.1');
    expect(conns).toContain('btn1:2.l esp:GND.2');
    expect(conns.join(' ')).not.toMatch(/esp:(GND2|2|15)\b/);

    const again = await importFromWokwiZip(await withoutSnapshot(out.blob));
    expect(again.source).toBe('wokwi');
    expect(again.payload.wires).toHaveLength(imported.payload.wires.length);
    expect(endpoints(again.payload.wires)).toEqual(endpoints(imported.payload.wires));
  });
});

describe('Pico pins', () => {
  it('our Pico element already uses Wokwi names', () => {
    const pins = elementPins('circuit-muse-pi-pico-w');
    for (const p of ['GP0', 'GP15', 'GP28', 'GND.1', 'GND.8', '3V3', 'VSYS', 'VBUS']) {
      expect(pins.has(p), p).toBe(true);
      expect(boardPinToWokwi('raspberry-pi-pico', p)).toBe(p);
    }
  });
});

// ─── Custom chips and files ────────────────────────────────────────────────

const CHIP_JSON = JSON.stringify({ name: 'Inverter', author: 'x', pins: ['IN', 'OUT', 'GND', 'VCC'] });
const CHIP_C = '#include "wokwi-api.h"\nvoid chip_init(void) {}\n';

describe('custom chips', () => {
  it('imports chip files into the chip, never into the sketch', async () => {
    const result = await importFromWokwiZip(
      await zipOf({
        'diagram.json': JSON.stringify({
          version: 1,
          author: 'a',
          editor: 'wokwi',
          parts: [
            { type: 'wokwi-arduino-uno', id: 'uno', top: 0, left: 0, attrs: {} },
            { type: 'chip-inverter', id: 'chip1', top: 10, left: 300, attrs: { delay: '5' } },
          ],
          connections: [['chip1:IN', 'uno:2', 'green', []], ['chip1:OUT', 'uno:3', 'blue', []]],
        }),
        'sketch.ino': 'void setup(){}',
        'inverter.chip.c': CHIP_C,
        'inverter.chip.json': CHIP_JSON,
      }),
    );
    const sketch = result.payload.fileGroups['group-arduino-uno'].map((f) => f.name);
    expect(sketch).toEqual(['sketch.ino']);
    const chip = result.payload.components.find((c) => c.id === 'chip1')!;
    expect(chip.metadataId).toBe('custom-chip');
    expect(chip.properties).toMatchObject({ chipName: 'inverter', sourceC: CHIP_C, chipJson: CHIP_JSON, attrs: { delay: 5 } });
    expect(result.payload.wires).toHaveLength(2);
    expect(result.warnings).toEqual([]);

    const out = await buildWokwiExport(result.payload);
    const zip = await JSZip.loadAsync(out.blob);
    expect(await zip.file('inverter.chip.c')!.async('string')).toBe(CHIP_C);
    expect(await zip.file('inverter.chip.json')!.async('string')).toBe(CHIP_JSON);
    const part = out.diagram.parts.find((p) => p.id === 'chip1')!;
    expect(part).toMatchObject({ type: 'chip-inverter', attrs: { delay: '5' } });
    expect(part.attrs.sourceC).toBeUndefined();
  });

  it('warns about missing or unused chip files', async () => {
    const result = await importFromWokwiZip(
      await zipOf({
        'diagram.json': JSON.stringify({
          version: 1, author: 'a', editor: 'wokwi',
          parts: [{ type: 'chip-ghost', id: 'c1', top: 0, left: 0, attrs: {} }],
          connections: [],
        }),
        'spare.chip.c': CHIP_C,
      }),
    );
    const text = result.warnings.join(' ');
    expect(text).toMatch(/ghost\.chip\.json/);
    expect(text).toMatch(/ghost\.chip\.c/);
    expect(text).toMatch(/spare\.chip/);
  });

  it('reports same-named files in other folders instead of dropping them silently', async () => {
    const result = await importFromWokwiZip(
      await zipOf({
        'proj/diagram.json': JSON.stringify({
          version: 1, author: 'a', editor: 'wokwi',
          parts: [{ type: 'wokwi-arduino-uno', id: 'uno', top: 0, left: 0, attrs: {} }],
          connections: [],
        }),
        'proj/sketch.ino': '// root',
        'proj/lib/sketch.ino': '// nested',
        'proj/lib/util.h': '// util',
      }),
    );
    const files = result.payload.fileGroups['group-arduino-uno'];
    expect(files.find((f) => f.name === 'sketch.ino')!.content).toBe('// root');
    expect(files.map((f) => f.name)).toContain('util.h');
    expect(result.warnings.join(' ')).toMatch(/proj\/lib\/sketch\.ino/);
  });
});

// ─── Export warnings ───────────────────────────────────────────────────────

function project(boards: Array<{ id: string; boardKind: string }>, extra: Partial<Record<'components' | 'wires', unknown[]>> = {}) {
  return normalizeProjectPayload({
    format: VLX_FORMAT,
    version: 1,
    boards: boards.map((b, i) => ({ ...b, x: 100 * i, y: 0, activeFileGroupId: `group-${b.id}` })),
    fileGroups: Object.fromEntries(boards.map((b) => [`group-${b.id}`, [{ name: 'sketch.ino', content: `// ${b.id}` }]])),
    components: extra.components ?? [],
    wires: extra.wires ?? [],
    activeBoardId: boards[0]?.id ?? null,
  });
}

const wire = (id: string, a: [string, string], b: [string, string]) => ({
  id,
  start: { componentId: a[0], pinName: a[1], x: 0, y: 0 },
  end: { componentId: b[0], pinName: b[1], x: 0, y: 0 },
  waypoints: [],
  color: '#00c800',
});

describe('export warnings', () => {
  it('lists boards (and their wires) left out of diagram.json', async () => {
    const payload = project(
      [{ id: 'esp32', boardKind: 'esp32' }, { id: 'arduino-uno', boardKind: 'arduino-uno' }],
      { wires: [wire('w1', ['esp32', '17'], ['arduino-uno', '0'])] },
    );
    const out = await buildWokwiExport(payload);
    expect(out.diagram.parts.filter((p) => p.type.includes('arduino'))).toHaveLength(0);
    expect(out.warnings.join(' ')).toMatch(/Arduino Uno and 1 wire/);
    // The full project is still inside the zip.
    const zip = await JSZip.loadAsync(out.blob);
    expect(zip.file(EMBEDDED_PROJECT_FILE)).toBeTruthy();
  });

  it('uses the nearest real Wokwi part for boards Wokwi lacks, and says so', async () => {
    const payload = project([{ id: 'esp32-cam', boardKind: 'esp32-cam' }], {
      components: [{ id: 'led1', metadataId: 'led', x: 0, y: 0, properties: {} }],
      wires: [wire('w1', ['esp32-cam', '4'], ['led1', 'A']), wire('w2', ['esp32-cam', '0'], ['led1', 'C'])],
    });
    const out = await buildWokwiExport(payload);
    expect(out.diagram.parts[0].type).toBe('wokwi-esp32-devkit-v1');
    expect(out.diagram.connections.map((c) => c[0])).toEqual(['esp:D4']);
    const text = out.warnings.join(' ');
    expect(text).toMatch(/ESP32-CAM|esp32-cam/i);
    expect(text).toMatch(/1 wire\(s\) use .* pins Wokwi's part doesn't have \(0\)/);
  });

  it('warns for boards with no Wokwi part at all', async () => {
    for (const kind of ['stm32-blackpill', 'raspberry-pi-4']) {
      const out = await buildWokwiExport(project([{ id: kind, boardKind: kind }]));
      expect(out.diagram.parts[0].type).toBe(`board-${kind}`);
      expect(out.warnings.join(' ')).toMatch(/no known part/);
    }
  });

  it('a single supported board exports with no warnings', async () => {
    const out = await buildWokwiExport(project([{ id: 'arduino-uno', boardKind: 'arduino-uno' }]));
    expect(out.warnings).toEqual([]);
  });
});

// ─── Import warnings ───────────────────────────────────────────────────────

describe('import warnings', () => {
  it('reports parts CircuitMuse does not have', async () => {
    const result = await importFromWokwiZip(
      await zipOf({
        'diagram.json': JSON.stringify({
          version: 1, author: 'a', editor: 'wokwi',
          parts: [
            { type: 'wokwi-arduino-uno', id: 'uno', top: 0, left: 0, attrs: {} },
            { type: 'wokwi-breadboard-half', id: 'bb1', top: 0, left: 300, attrs: {} },
            { type: 'wokwi-led', id: 'led1', top: 0, left: 300, attrs: {} },
          ],
          connections: [['uno:13', 'bb1:10t.a', 'green', []], ['bb1:10t.b', 'led1:A', 'green', []], ['led1:C', 'uno:GND.1', 'black', []]],
        }),
      }),
    );
    expect(result.payload.components.map((c) => c.id)).toEqual(['led1']);
    expect(result.payload.wires).toHaveLength(1);
    const text = result.warnings.join(' ');
    expect(text).toMatch(/wokwi-breadboard-half/);
    expect(text).toMatch(/2 connection\(s\) to skipped parts/);
  });

  it('reports a second board instead of losing it silently', async () => {
    const result = await importFromWokwiZip(
      await zipOf({
        'diagram.json': JSON.stringify({
          version: 1, author: 'a', editor: 'wokwi',
          parts: [
            { type: 'wokwi-arduino-uno', id: 'uno', top: 0, left: 0, attrs: {} },
            { type: 'wokwi-arduino-nano', id: 'nano', top: 0, left: 300, attrs: {} },
          ],
          connections: [['uno:2', 'nano:3', 'green', []]],
        }),
      }),
    );
    expect(result.warnings.join(' ')).toMatch(/Extra board "nano"/);
    expect(result.warnings.join(' ')).toMatch(/1 connection\(s\) to skipped parts/);
  });
});

describe('.vlx wires are validated', () => {
  it('drops wires to missing parts or with broken endpoints, with a warning', () => {
    const payload = normalizeProjectPayload({
      format: VLX_FORMAT,
      version: 1,
      boards: [{ id: 'arduino-uno', boardKind: 'arduino-uno', x: 0, y: 0 }],
      fileGroups: {},
      components: [{ id: 'led1', metadataId: 'led', x: 0, y: 0 }],
      wires: [
        wire('ok', ['arduino-uno', '13'], ['led1', 'A']),
        wire('ghost', ['arduino-uno', '12'], ['nope', 'A']),
        { id: 'broken' },
        'junk',
      ],
    });
    expect(payload.wires.map((w) => w.id)).toEqual(['ok']);
    const warnings = takePayloadWarnings(payload);
    expect(warnings.join(' ')).toMatch(/2 broken wire/);
    expect(warnings.join(' ')).toMatch(/1 wire\(s\) pointed at parts that are not in the file \("nope"\)/);
    expect(takePayloadWarnings(payload)).toEqual([]);
  });

  it('a .vlx with a broken wire still imports', async () => {
    const text = JSON.stringify({
      format: VLX_FORMAT, version: 1, boards: [], fileGroups: {}, components: [], wires: [{ id: 'w' }],
    });
    const result = await importProjectFile(new File([text], 'a.vlx', { type: 'application/json' }));
    expect(result.payload.wires).toEqual([]);
    expect(takePayloadWarnings(result.payload).join(' ')).toMatch(/broken wire/);
  });
});

describe('announceProjectIo', () => {
  afterEach(() => vi.restoreAllMocks());

  it('hands the notice to a listener', () => {
    const seen: unknown[] = [];
    const onNotice = (e: Event) => {
      e.preventDefault();
      seen.push((e as CustomEvent).detail);
    };
    window.addEventListener(PROJECT_IO_NOTICE_EVENT, onNotice);
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
    try {
      expect(announceProjectIo({ kind: 'warning', title: 't', warnings: ['w'] })).toBe(true);
    } finally {
      window.removeEventListener(PROJECT_IO_NOTICE_EVENT, onNotice);
    }
    expect(seen).toHaveLength(1);
    expect(alert).not.toHaveBeenCalled();
  });

  it('falls back to an alert when nothing shows it', () => {
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
    expect(announceProjectIo({ kind: 'warning', title: 'Imported x', warnings: ['skipped 1 wire'] })).toBe(false);
    expect(alert).toHaveBeenCalledWith(expect.stringContaining('skipped 1 wire'));
  });
});
