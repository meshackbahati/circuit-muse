/**
 * Real package pinouts for boards, modules and ICs, so the KiCad export can
 * go straight to PCB layout: every pad of the footprint becomes a symbol pin
 * whose number is the pad number (wired or not), and the footprint is a name
 * from the KiCad standard libraries (checked against kicad-footprints).
 *
 * Pad spec syntax (index 0 = pad 1):
 *   'NAME'              pin name shown on the symbol, also matched against
 *                       the breadboard pin names used by wires
 *   'NAME|a|b'          extra breadboard pin names (aliases) for that pad
 *   'NAME!V' / 'NAME!G' supply pin: if no wire reaches it, it is tied to the
 *                       logic supply / GND (the simulator powers ICs
 *                       implicitly, a real board must not leave them open)
 *   '-'                 pad with no function (no-connect)
 *
 * Parts without an entry get a pin header sized to their pins (see
 * `headerFootprint`), which is a real footprint with stable numbering.
 */

export type SupplyRole = 'VCC' | 'GND';

export interface PadDef {
  /** Pad number (1-based) as a string. */
  number: string;
  name: string;
  aliases: string[];
  supply?: SupplyRole;
  /** Pad with no function on the real part. */
  nc?: boolean;
}

export interface Pinout {
  footprint: string;
  pads: PadDef[];
  /** Placement / assembly note written next to the footprint. */
  note?: string;
}

function parse(footprint: string, specs: string[], note?: string): Pinout {
  const pads = specs.map((spec, i): PadDef => {
    const number = String(i + 1);
    if (spec === '-') return { number, name: 'NC', aliases: [], nc: true };
    let supply: SupplyRole | undefined;
    let s = spec;
    if (s.endsWith('!V')) {
      supply = 'VCC';
      s = s.slice(0, -2);
    } else if (s.endsWith('!G')) {
      supply = 'GND';
      s = s.slice(0, -2);
    }
    const [name, ...aliases] = s.split('|');
    return { number, name, aliases: [name, ...aliases], supply };
  });
  return { footprint, pads, note };
}

/** Pin header that fits `n` pins: 1xN up to 40, then 2xN up to 80. */
export function headerFootprint(n: number): string {
  const c = Math.max(1, n);
  if (c <= 40) return `Connector_PinHeader_2.54mm:PinHeader_1x${String(c).padStart(2, '0')}_P2.54mm_Vertical`;
  if (c <= 80) {
    const rows = Math.ceil(c / 2);
    return `Connector_PinHeader_2.54mm:PinHeader_2x${String(rows).padStart(2, '0')}_P2.54mm_Vertical`;
  }
  return '';
}

/** A module on a single-row header, pins in the module's physical order. */
function header(specs: string[]): Pinout {
  return parse(headerFootprint(specs.length), specs, 'Module on a 2.54 mm pin header (pins in module order)');
}

const DIP = (n: number, w = 7.62) => `Package_DIP:DIP-${n}_W${w.toFixed(2)}mm`;

// ── Boards ────────────────────────────────────────────────────────────────

const ARDUINO_D = (n: number) => `D${n}|${n}`;

const UNO = parse('Module:Arduino_UNO_R3', [
  '-',
  'IOREF',
  'RESET',
  '3.3V|3V3',
  '5V',
  'GND',
  'GND',
  'VIN',
  'A0',
  'A1',
  'A2',
  'A3',
  'A4',
  'A5',
  ...Array.from({ length: 14 }, (_, i) => ARDUINO_D(i)),
  'GND',
  'AREF',
  'SDA|A4.2',
  'SCL|A5.2',
]);

const NANO = parse('Module:Arduino_Nano', [
  'D1|1|TX',
  'D0|0|RX',
  'RESET',
  'GND',
  ...Array.from({ length: 11 }, (_, i) => ARDUINO_D(i + 2)),
  'D13|13|13.2',
  '3.3V|3V3',
  'AREF',
  'A0',
  'A1',
  'A2',
  'A3',
  'A4',
  'A5',
  'A6',
  'A7',
  '5V|5V.2',
  'RESET.2|RESET.3',
  'GND',
  'VIN',
]);

const PICO_PADS = [
  'GP0',
  'GP1',
  'GND',
  'GP2',
  'GP3',
  'GP4',
  'GP5',
  'GND',
  'GP6',
  'GP7',
  'GP8',
  'GP9',
  'GND',
  'GP10',
  'GP11',
  'GP12',
  'GP13',
  'GND',
  'GP14',
  'GP15',
  'GP16',
  'GP17',
  'GND',
  'GP18',
  'GP19',
  'GP20',
  'GP21',
  'GND',
  'GP22',
  'RUN',
  'GP26|A0|ADC0',
  'GP27|A1|ADC1',
  'GND|AGND',
  'GP28|A2|ADC2',
  'ADC_VREF',
  '3V3|3.3V|3V3_OUT',
  '3V3_EN',
  'GND',
  'VSYS',
  'VBUS',
];
const PICO = parse('Module:RaspberryPi_Pico_Common_THT', PICO_PADS);

const PI_HEADER = parse(
  'Connector_PinSocket_2.54mm:PinSocket_2x20_P2.54mm_Vertical',
  [
    '3V3', '5V', 'GPIO2', '5V', 'GPIO3', 'GND', 'GPIO4', 'GPIO14', 'GND', 'GPIO15',
    'GPIO17', 'GPIO18', 'GPIO27', 'GND', 'GPIO22', 'GPIO23', '3V3', 'GPIO24', 'GPIO10', 'GND',
    'GPIO9', 'GPIO25', 'GPIO11', 'GPIO8', 'GND', 'GPIO7', 'ID_SD|GPIO0', 'ID_SC|GPIO1', 'GPIO5', 'GND',
    'GPIO6', 'GPIO12', 'GPIO13', 'GND', 'GPIO19', 'GPIO16', 'GPIO26', 'GPIO20', 'GND', 'GPIO21',
  ],
  'Raspberry Pi 40-pin GPIO header (HAT connector), pad n = header pin n',
);

const ESP_GPIO = (n: number) => `GPIO${n}|${n}|D${n}`;

const ESP32_DEVKIT_V1 = parse(
  'Connector_PinHeader_2.54mm:PinHeader_1x30_P2.54mm_Vertical',
  [
    'EN', 'GPIO39|VN|39', 'GPIO36|VP|36', ESP_GPIO(34), ESP_GPIO(35), ESP_GPIO(32), ESP_GPIO(33), ESP_GPIO(25),
    ESP_GPIO(26), ESP_GPIO(27), ESP_GPIO(14), ESP_GPIO(12), ESP_GPIO(13), 'GND', 'VIN',
    ESP_GPIO(23), ESP_GPIO(22), 'GPIO1|TX0|1', 'GPIO3|RX0|3', ESP_GPIO(21), ESP_GPIO(19), ESP_GPIO(18), ESP_GPIO(5),
    'GPIO17|TX2|17', 'GPIO16|RX2|16', ESP_GPIO(4), ESP_GPIO(2), ESP_GPIO(15), 'GND|GND2', '3V3',
  ],
  'ESP32 DevKit V1 (30 pin): pads 1-15 = left header top to bottom, 16-30 = right header top to bottom; ' +
    'place as two 1x15 2.54 mm sockets 25.4 mm apart',
);

const ESP32_DEVKIT_C_V4 = parse(
  'Connector_PinHeader_2.54mm:PinHeader_2x19_P2.54mm_Vertical',
  [
    // Odd pads = left header (J2) top to bottom, even pads = right header (J3).
    ...interleave(
      ['3V3', 'EN', 'GPIO36|VP|36', 'GPIO39|VN|39', ESP_GPIO(34), ESP_GPIO(35), ESP_GPIO(32), ESP_GPIO(33),
        ESP_GPIO(25), ESP_GPIO(26), ESP_GPIO(27), ESP_GPIO(14), ESP_GPIO(12), 'GND|GND.1', ESP_GPIO(13),
        'SD2|D2|GPIO9', 'SD3|D3|GPIO10', 'CMD|GPIO11', '5V'],
      ['GND|GND.2', ESP_GPIO(23), ESP_GPIO(22), 'GPIO1|TX|1', 'GPIO3|RX|3', ESP_GPIO(21), 'GND|GND.3', ESP_GPIO(19),
        ESP_GPIO(18), ESP_GPIO(5), ESP_GPIO(17), ESP_GPIO(16), ESP_GPIO(4), ESP_GPIO(0), ESP_GPIO(2), ESP_GPIO(15),
        'SD1|D1|GPIO8', 'SD0|D0|GPIO7', 'CLK|GPIO6'],
    ),
  ],
  'ESP32-DevKitC V4 (38 pin): odd pads = left header, even pads = right header, top to bottom; ' +
    'place as two 1x19 2.54 mm sockets 25.4 mm apart',
);

const ESP32_C3_DEVKITM = parse(
  'Connector_PinHeader_2.54mm:PinHeader_1x30_P2.54mm_Vertical',
  [
    // Left header, top to bottom.
    'GND', '3V3', '3V3', ESP_GPIO(2), ESP_GPIO(3), 'GND', 'RST', 'GND', ESP_GPIO(0), ESP_GPIO(1),
    ESP_GPIO(10), 'GND', '5V', '5V', 'GND',
    // Right header, top to bottom.
    'GND', 'GPIO21|TX|21', 'GPIO20|RX|20', 'GND', ESP_GPIO(9), ESP_GPIO(8), 'GND', ESP_GPIO(7), ESP_GPIO(6),
    ESP_GPIO(5), ESP_GPIO(4), 'GND', ESP_GPIO(18), ESP_GPIO(19), 'GND',
  ],
  'ESP32-C3-DevKitM-1 (30 pin): pads 1-15 = left header top to bottom, 16-30 = right header top to bottom; ' +
    'place as two 1x15 2.54 mm sockets',
);

const ATTINY85 = parse(DIP(8), ['PB5|RESET', 'PB3', 'PB4', 'GND', 'PB0', 'PB1', 'PB2', 'VCC']);

export const BOARD_PINOUTS: Record<string, Pinout> = {
  'arduino-uno': UNO,
  'arduino-nano': NANO,
  'raspberry-pi-pico': PICO,
  'pi-pico-w': PICO,
  'raspberry-pi-zero': PI_HEADER,
  'raspberry-pi-1': PI_HEADER,
  'raspberry-pi-2': PI_HEADER,
  'raspberry-pi-3': PI_HEADER,
  'raspberry-pi-4': PI_HEADER,
  'raspberry-pi-5': PI_HEADER,
  esp32: ESP32_DEVKIT_V1,
  'esp32-devkit-c-v4': ESP32_DEVKIT_C_V4,
  'esp32-c3': ESP32_C3_DEVKITM,
  attiny85: ATTINY85,
};

function interleave(a: string[], b: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (i < a.length) out.push(a[i]);
    if (i < b.length) out.push(b[i]);
  }
  return out;
}

// ── ICs (datasheet pinouts) ───────────────────────────────────────────────

const QUAD_2IN = ['1A', '1B', '1Y', '2A', '2B', '2Y', 'GND!G', '3Y', '3A', '3B', '4Y', '4A', '4B', 'VCC!V'];
const QUAD_NOR = ['1Y', '1A', '1B', '2Y', '2A', '2B', 'GND!G', '3A', '3B', '3Y', '4A', '4B', '4Y', 'VCC!V'];
const HEX_INV = ['1A', '1Y', '2A', '2Y', '3A', '3Y', 'GND!G', '4Y', '4A', '5Y', '5A', '6Y', '6A', 'VCC!V'];

/** Single-gate logic (74LVC1G family, SOT-23-5): 1 A, 2 B, 3 GND, 4 Y, 5 VCC. */
const GATE_1G = parse('Package_TO_SOT_SMD:SOT-23-5', ['A', 'B', 'GND!G', 'Y', 'VCC!V']);
/** 74LVC1G04 inverter: 1 NC, 2 A, 3 GND, 4 Y, 5 VCC. */
const GATE_1G04 = parse('Package_TO_SOT_SMD:SOT-23-5', ['-', 'A', 'GND!G', 'Y', 'VCC!V']);
/** 3-input single gates (74LVC1G10/11/27/332, SOT-23-6): 1 A, 2 GND, 3 B, 4 Y, 5 VCC, 6 C. */
const GATE_1G3 = parse('Package_TO_SOT_SMD:SOT-23-6', ['A', 'GND!G', 'B', 'Y', 'VCC!V', 'C']);
/** Dual 4-input AND/NAND (74HC21 / 74HC20), first gate used. */
const GATE_4IN_AND = parse(DIP(14), ['A', 'B', '-', 'C', 'D', 'Y', 'GND!G', '-', '-', '-', '-', '-', '-', 'VCC!V']);
/** Dual 4-input NOR/OR (74HC4002 / 74HC4072), first gate used. */
const GATE_4IN_OR = parse(DIP(14), ['Y', 'A', 'B', 'C', 'D', '-', 'GND!G', '-', '-', '-', '-', '-', '-', 'VCC!V']);

/** 74HC74 dual D flip-flop, first half; /CLR and /PRE tied high. */
const FF_D = parse(DIP(14), ['CLR!V', 'D', 'CLK', 'PRE!V', 'Q', 'Qbar', 'GND!G', '-', '-', '-', '-', '-', '-', 'VCC!V']);
/** 74HC112 dual JK flip-flop (falling edge), first half; /CLR and /PRE tied high. */
const FF_JK = parse(DIP(16), ['CLK', 'K', 'J', 'PRE!V', 'Q', 'Qbar', '-', 'GND!G', '-', '-', '-', '-', '-', '-', 'CLR!V', 'VCC!V']);
/** T flip-flop = 74HC112 with J and K both on T. */
const FF_T = parse(DIP(16), ['CLK', 'K|T', 'J|T', 'PRE!V', 'Q', 'Qbar', '-', 'GND!G', '-', '-', '-', '-', '-', '-', 'CLR!V', 'VCC!V']);

/** Dual op-amp (LM358 / TL072), amplifier A used. */
const OPAMP_DUAL = parse(DIP(8), ['OUT', 'IN-', 'IN+', 'V-!G', '-', '-', '-', 'V+!V']);
/** Single op-amp (LM741 pinout). */
const OPAMP_SINGLE = parse(DIP(8), ['-', 'IN-', 'IN+', 'V-!G', '-', 'OUT', 'V+!V', '-']);
/** Quad op-amp (LM324), amplifier 1 used. */
const OPAMP_QUAD = parse(DIP(14), ['OUT', 'IN-', 'IN+', 'V+!V', '-', '-', '-', '-', '-', '-', 'V-!G', '-', '-', '-']);

const TO220 = 'Package_TO_SOT_THT:TO-220-3_Vertical';

export const PART_PINOUTS: Record<string, Pinout> = {
  'ic-74hc00': parse(DIP(14), QUAD_2IN),
  'ic-74hc08': parse(DIP(14), QUAD_2IN),
  'ic-74hc32': parse(DIP(14), QUAD_2IN),
  'ic-74hc86': parse(DIP(14), QUAD_2IN),
  'ic-74hc02': parse(DIP(14), QUAD_NOR),
  'ic-74hc04': parse(DIP(14), HEX_INV),
  'ic-74hc14': parse(DIP(14), HEX_INV),
  '74hc595': parse(DIP(16), [
    'Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6', 'Q7', 'GND!G', 'Q7S', 'MR!V', 'SHCP', 'STCP', 'OE!G', 'DS', 'Q0', 'VCC!V',
  ]),
  'motor-driver-l293d': parse(DIP(16), [
    'EN1', 'IN1', 'OUT1', 'GND|GND.1', 'GND|GND.2', 'OUT2', 'IN2', 'VCC2', 'EN2', 'IN3', 'OUT3', 'GND|GND.3',
    'GND|GND.4', 'OUT4', 'IN4', 'VCC1',
  ]),
  'opto-4n25': parse(DIP(6), ['AN', 'CAT', '-', 'EMIT', 'COL', 'BASE']),
  'opto-pc817': parse(DIP(4), ['AN', 'CAT', 'EMIT', 'COL']),
  'reg-7805': parse(TO220, ['VIN', 'GND', 'VOUT']),
  'reg-7812': parse(TO220, ['VIN', 'GND', 'VOUT']),
  'reg-7905': parse(TO220, ['GND', 'VIN', 'VOUT']),
  'reg-lm317': parse(TO220, ['ADJ', 'VOUT', 'VIN']),
  'opamp-lm358': OPAMP_DUAL,
  'opamp-tl072': OPAMP_DUAL,
  'opamp-lm741': OPAMP_SINGLE,
  'opamp-ideal': OPAMP_SINGLE,
  'opamp-lm324': OPAMP_QUAD,
  'logic-gate-and': GATE_1G,
  'logic-gate-nand': GATE_1G,
  'logic-gate-or': GATE_1G,
  'logic-gate-nor': GATE_1G,
  'logic-gate-xor': GATE_1G,
  'logic-gate-not': GATE_1G04,
  'logic-gate-and-3': GATE_1G3,
  'logic-gate-nand-3': GATE_1G3,
  'logic-gate-or-3': GATE_1G3,
  'logic-gate-nor-3': GATE_1G3,
  'logic-gate-and-4': GATE_4IN_AND,
  'logic-gate-nand-4': GATE_4IN_AND,
  'logic-gate-or-4': GATE_4IN_OR,
  'logic-gate-nor-4': GATE_4IN_OR,
  'flip-flop-d': FF_D,
  'flip-flop-jk': FF_JK,
  'flip-flop-t': FF_T,

  // ── Discrete parts that are boxes in the schematic ──────────────────────
  'rgb-led': parse('LED_THT:LED_D5.0mm-4_RGB', ['R', 'COM', 'G', 'B']),
  relay: parse('Relay_THT:Relay_SPDT_SANYOU_SRD_Series_Form_C', ['COM', 'COIL-', 'NO', 'NC', 'COIL+']),
  buzzer: parse('Buzzer_Beeper:Buzzer_12x9.5RM7.6', ['1|+', '2|-|−']),
  'led-bar-graph': parse('Display:HDSP-4830', [
    ...Array.from({ length: 10 }, (_, i) => `A${i + 1}`),
    ...Array.from({ length: 10 }, (_, i) => `C${10 - i}`),
  ]),
  'dip-switch-8': parse('Button_Switch_THT:SW_DIP_SPSTx08_Slide_9.78x22.5mm_W7.62mm_P2.54mm', [
    ...Array.from({ length: 8 }, (_, i) => `${i + 1}a`),
    ...Array.from({ length: 8 }, (_, i) => `${8 - i}b`),
  ]),
  lcd1602: parse('Display:WC1602A', [
    'VSS|GND', 'VDD|VCC', 'V0', 'RS', 'RW', 'E', 'D0', 'D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'A', 'K',
  ]),
  lcd2004: parse('Display:NHD-0420H1Z', [
    'VSS|GND', 'VDD|VCC', 'V0', 'RS', 'RW', 'E', 'D0', 'D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'A', 'K',
  ]),
  a4988: parse('Module:Pololu_Breakout-16_15.2x20.3mm', [
    'GND', 'VDD', '1B', '1A', '2A', '2B', 'GND|GND.2', 'VMOT', 'ENABLE', 'MS1', 'MS2', 'MS3', 'RESET', 'SLEEP',
    'STEP', 'DIR',
  ]),

  // ── Modules on pin headers (pins in the module's own order) ─────────────
  'analog-joystick': header(['VCC', 'VERT', 'HORZ', 'SEL', 'GND']),
  'big-sound-sensor': header(['AOUT', 'GND', 'VCC', 'DOUT']),
  'small-sound-sensor': header(['AOUT', 'GND', 'VCC', 'DOUT']),
  bmp280: header(['SDA', 'SCL', 'GND', 'VCC']),
  ds1307: header(['GND', '5V|VCC', 'SDA', 'SCL', 'SQW']),
  dht22: header(['VCC', 'SDA|DATA', '-', 'GND']),
  'flame-sensor': header(['VCC', 'GND', 'DOUT', 'AOUT']),
  'gas-sensor': header(['AOUT', 'DOUT', 'GND', 'VCC']),
  'heart-beat-sensor': header(['GND', 'VCC', 'OUT']),
  'hc-sr04': header(['VCC', 'TRIG', 'ECHO', 'GND']),
  hx711: header(['VCC', 'DT', 'SCK', 'GND']),
  ili9341: header(['VCC', 'GND', 'CS', 'RST', 'D/C', 'MOSI', 'SCK', 'LED', 'MISO']),
  'ir-receiver': header(['GND', 'VCC', 'DAT']),
  'ky-040': header(['CLK', 'DT', 'SW', 'VCC', 'GND']),
  'lcd1602-i2c': header(['GND', 'VCC', 'SDA', 'SCL']),
  'lcd2004-i2c': header(['GND', 'VCC', 'SDA', 'SCL']),
  'led-ring': header(['GND', 'VCC', 'DIN', 'DOUT']),
  'membrane-keypad': header(['R1', 'R2', 'R3', 'R4', 'C1', 'C2', 'C3', 'C4']),
  'microsd-card': header(['CD', 'DO|MISO', 'GND', 'SCK', 'VCC', 'DI|MOSI', 'CS']),
  mpu6050: header(['VCC', 'GND', 'SCL', 'SDA', 'XDA', 'XCL', 'AD0', 'INT']),
  neopixel: header(['VDD', 'DOUT', 'VSS', 'DIN']),
  'neopixel-matrix': header(['GND', 'VCC', 'DIN', 'DOUT']),
  'ntc-temperature-sensor': header(['GND', 'VCC', 'OUT']),
  'photoresistor-sensor': header(['VCC', 'GND', 'DO', 'AO']),
  'pir-motion-sensor': header(['VCC', 'OUT', 'GND']),
  'rotary-dialer': header(['GND', 'DIAL', 'PULSE']),
  servo: header(['GND', 'V+', 'PWM']),
  ssd1306: header(['DATA', 'CLK', 'DC', 'RST', 'CS', '3V3', 'VIN', 'GND']),
  'ssd1306-i2c': header(['GND', 'VCC', 'SCL', 'SDA']),
  'stepper-motor': header(['A-', 'A+', 'B+', 'B-']),
  'biaxial-stepper': header(['A1-', 'A1+', 'B1+', 'B1-', 'A2-', 'A2+', 'B2+', 'B2-']),
  'tilt-switch': header(['GND', 'VCC', 'OUT']),
  // Off-board sources and meters: a 2-pin connector on the PCB.
  'power-supply': header(['SIG|+', 'GND|−|-']),
  'signal-generator': header(['SIG', 'GND']),
  'instr-ammeter': header(['A+', 'A-']),
  'instr-voltmeter': header(['V+', 'V-']),
};

const EPAPER = header(['GND', 'VCC', 'SCK', 'SDI', 'CS', 'DC', 'RST', 'BUSY']);

/** Real pinout for a component type, or undefined (pin-header fallback). */
export function partPinout(metadataId: string): Pinout | undefined {
  const id = metadataId.toLowerCase();
  if (PART_PINOUTS[id]) return PART_PINOUTS[id];
  if (/^epaper-/.test(id)) return EPAPER;
  return undefined;
}

// ── Matching breadboard pin names onto pads ───────────────────────────────

/** Supply pins are interchangeable within a family (GND, GND.1, GND2 ...). */
export function powerFamily(name: string): string | null {
  const n = name.toUpperCase();
  if (/^(GND|VSS|GROUND|AGND)([._]?\d+)?$/.test(n)) return 'GND';
  if (/^(3V3|3\.3V|3V3_OUT)([._]\d+)?$/.test(n)) return '3V3';
  if (/^5V([._]\d+)?$/.test(n)) return '5V';
  if (/^(VCC|VDD)([._]\d+)?$/.test(n)) return 'VCC';
  if (/^VIN([._]\d+)?$/.test(n)) return 'VIN';
  return null;
}

/**
 * Map breadboard pin names onto pads. Returns pad number → pin names, or
 * null when some name has no pad on this part (caller falls back to a
 * header). One name may land on several pads (T on a JK flip-flop's J+K).
 */
export function matchPads(pinout: Pinout, names: string[]): Map<string, string[]> | null {
  const out = new Map<string, string[]>();
  const add = (pad: string, name: string) => {
    const list = out.get(pad) ?? [];
    if (!list.includes(name)) list.push(name);
    out.set(pad, list);
  };
  const pads = pinout.pads.filter((p) => !p.nc);
  const deferred: string[] = [];
  for (const name of names) {
    let hits = pads.filter((p) => p.aliases.includes(name));
    if (hits.length === 0) {
      const lower = name.toLowerCase();
      hits = pads.filter((p) => p.aliases.some((a) => a.toLowerCase() === lower));
    }
    if (hits.length > 0) {
      // Duplicate supply names (three "GND" pads) are one node; take the first.
      if (hits.length > 1 && hits.every((h) => h.name === hits[0].name)) hits = [hits[0]];
      for (const h of hits) add(h.number, name);
      continue;
    }
    deferred.push(name);
  }
  // Supply pins by family: GND.1 → a free GND pad, 3V3 → 3V3.1 ...
  for (const name of deferred) {
    const fam = powerFamily(name);
    const cands = fam ? pads.filter((p) => p.aliases.some((a) => powerFamily(a) === fam)) : [];
    if (cands.length === 0) return null;
    const free = cands.find((p) => !out.has(p.number)) ?? cands[0];
    add(free.number, name);
  }
  return out;
}
