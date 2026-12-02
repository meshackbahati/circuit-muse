/**
 * Parametric footprint geometry for the KiCad footprint names the schematic
 * netlist emits (see schematic/netlist.ts and schematic/footprints.ts).
 *
 * Sizes are read from the name wherever KiCad encodes them (pin count, pitch,
 * row spacing, body size), so one rule covers a whole family instead of a
 * table per part. Pads: pad 1 square, others round/oval, THT drill sizes
 * that fit the usual leads. Unknown names fall back to a 2.54 mm pin header
 * with one pad per pin, flagged `generic` so the UI can warn.
 */
import type { FpGraphic, FpPad, Footprint, PadShape, Pt } from './types';

const P = 2.54;

// ── Small builders ────────────────────────────────────────────────────────

function pad(number: string | number, x: number, y: number, shape: PadShape, w: number, h: number, drill: number): FpPad {
  return { number: String(number), x: r4(x), y: r4(y), shape, w, h, drill };
}

function hole(x: number, y: number, d: number): FpPad {
  return { number: '', x: r4(x), y: r4(y), shape: 'circle', w: d, h: d, drill: d, npth: true };
}

function r4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

function rect(x1: number, y1: number, x2: number, y2: number): FpGraphic[] {
  return [
    { kind: 'line', x1, y1, x2, y2: y1 },
    { kind: 'line', x1: x2, y1, x2, y2 },
    { kind: 'line', x1: x2, y1: y2, x2: x1, y2 },
    { kind: 'line', x1, y1: y2, x2: x1, y2: y1 },
  ];
}

function line(x1: number, y1: number, x2: number, y2: number): FpGraphic {
  return { kind: 'line', x1, y1, x2, y2 };
}

function circle(cx: number, cy: number, r: number): FpGraphic {
  return { kind: 'circle', cx, cy, r };
}

/** Polyline approximation of an arc (degrees, y down, clockwise positive). */
function arc(cx: number, cy: number, r: number, a0: number, a1: number, steps = 10): FpGraphic[] {
  const out: FpGraphic[] = [];
  let prev: Pt | null = null;
  for (let i = 0; i <= steps; i++) {
    const a = ((a0 + ((a1 - a0) * i) / steps) * Math.PI) / 180;
    const p: Pt = [r4(cx + r * Math.cos(a)), r4(cy + r * Math.sin(a))];
    if (prev) out.push(line(prev[0], prev[1], p[0], p[1]));
    prev = p;
  }
  return out;
}

/** Finish a footprint: courtyard from pads + silk, ref text above it. */
function finish(name: string, pads: FpPad[], silk: FpGraphic[], extra: Partial<Footprint> = {}): Footprint {
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  const grow = (x: number, y: number) => {
    x1 = Math.min(x1, x);
    y1 = Math.min(y1, y);
    x2 = Math.max(x2, x);
    y2 = Math.max(y2, y);
  };
  for (const p of pads) {
    grow(p.x - p.w / 2, p.y - p.h / 2);
    grow(p.x + p.w / 2, p.y + p.h / 2);
  }
  for (const g of silk) {
    if (g.kind === 'line') {
      grow(g.x1, g.y1);
      grow(g.x2, g.y2);
    } else {
      grow(g.cx - g.r, g.cy - g.r);
      grow(g.cx + g.r, g.cy + g.r);
    }
  }
  if (!Number.isFinite(x1)) {
    x1 = y1 = -1;
    x2 = y2 = 1;
  }
  const m = 0.5;
  const box = { x1: r4(x1 - m), y1: r4(y1 - m), x2: r4(x2 + m), y2: r4(y2 + m) };
  return { name, pads, silk, box, refAt: [r4((box.x1 + box.x2) / 2), r4(box.y1 - 0.9)], ...extra };
}

const num = (s: string | undefined, fallback: number): number => {
  const v = s === undefined ? NaN : Number(s);
  return Number.isFinite(v) ? v : fallback;
};

// ── Families ──────────────────────────────────────────────────────────────

/** Pin header / socket, `rows` x `n`, KiCad numbering (row-major). */
export function pinHeader(name: string, rows: number, n: number, pitch = P): Footprint {
  const size = pitch >= 2 ? 1.7 : pitch * 0.67;
  const drill = pitch >= 2 ? 1.0 : pitch * 0.4;
  const pads: FpPad[] = [];
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < rows; c++) {
      const k = i * rows + c + 1;
      pads.push(pad(k, c * pitch, i * pitch, k === 1 ? 'rect' : 'circle', size, size, drill));
    }
  }
  const h = pitch / 2;
  const silk = rect(-h - 0.08, -h - 0.08, (rows - 1) * pitch + h + 0.08, (n - 1) * pitch + h + 0.08);
  return finish(name, pads, silk);
}

/** Dual in-line: pad 1 top-left, down the left row, back up the right row. */
export function dip(name: string, n: number, w = 7.62, pitch = P, opts: { size?: number; drill?: number } = {}): Footprint {
  const half = Math.ceil(n / 2);
  const size = opts.size ?? 1.6;
  const drill = opts.drill ?? 0.8;
  const pads: FpPad[] = [];
  for (let i = 0; i < half; i++) pads.push(pad(i + 1, 0, i * pitch, i === 0 ? 'rect' : 'oval', size, size, drill));
  for (let i = 0; i < n - half; i++) pads.push(pad(half + i + 1, w, (half - 1 - i) * pitch, 'oval', size, size, drill));
  const inset = Math.min(1.27, w / 6);
  const bx1 = inset;
  const bx2 = w - inset;
  const by1 = -1.33;
  const by2 = (half - 1) * pitch + 1.33;
  const mid = w / 2;
  const silk = [
    line(bx1, by1, mid - 1, by1),
    ...arc(mid, by1, 1, 180, 0, 6),
    line(mid + 1, by1, bx2, by1),
    line(bx2, by1, bx2, by2),
    line(bx2, by2, bx1, by2),
    line(bx1, by2, bx1, by1),
  ];
  return finish(name, pads, silk);
}

function axial(name: string, pitch: number, bodyL: number, bodyD: number, drill: number, size: number): Footprint {
  const pads = [pad(1, 0, 0, 'rect', size, size, drill), pad(2, pitch, 0, 'circle', size, size, drill)];
  const bx1 = (pitch - bodyL) / 2;
  const bx2 = bx1 + bodyL;
  const silk: FpGraphic[] = [...rect(bx1, -bodyD / 2, bx2, bodyD / 2)];
  if (bx1 > size / 2 + 0.3) silk.push(line(size / 2 + 0.2, 0, bx1, 0), line(bx2, 0, pitch - size / 2 - 0.2, 0));
  if (/^Diode/.test(name)) silk.push(line(bx1 + bodyL * 0.15, -bodyD / 2, bx1 + bodyL * 0.15, bodyD / 2));
  return finish(name, pads, silk);
}

function twoPinTerminal(name: string, pitch = 5.08): Footprint {
  const pads = [pad(1, 0, 0, 'rect', 2.4, 2.4, 1.2), pad(2, pitch, 0, 'circle', 2.4, 2.4, 1.2)];
  const silk = [...rect(-2.5, -3.2, pitch + 2.5, 3.2), line(-0.6, -2.4, 0.6, -2.4), line(0, -3, 0, -1.8)];
  return finish(name, pads, silk);
}

function arduinoUno(name: string): Footprint {
  const inch = (v: number) => v * 25.4;
  // Shield coordinates (inches from the board's lower-left corner).
  const W = inch(2.7);
  const H = inch(2.1);
  const at = (xi: number, yi: number): Pt => [inch(xi), H - inch(yi)];
  const pads: FpPad[] = [];
  const add = (n: number, xi: number, yi: number) => {
    const [x, y] = at(xi, yi);
    pads.push(pad(n, x, y, n === 1 ? 'rect' : 'circle', 1.7, 1.7, 1.0));
  };
  for (let i = 0; i < 8; i++) add(1 + i, 1.0 + i * 0.1, 0.1); // NC IOREF RESET 3V3 5V GND GND VIN
  for (let i = 0; i < 6; i++) add(9 + i, 1.9 + i * 0.1, 0.1); // A0..A5
  for (let i = 0; i < 8; i++) add(15 + i, 2.6 - i * 0.1, 2.0); // D0..D7
  for (let i = 0; i < 10; i++) add(23 + i, 1.74 - i * 0.1, 2.0); // D8..D13 GND AREF SDA SCL
  const holes = [at(0.55, 0.1), at(0.6, 2.0), at(2.6, 0.3), at(2.6, 1.4)].map(([x, y]) => hole(x, y, 3.2));
  const silk = [
    ...rect(0, 0, W, H),
    // USB and power jack positions on the Uno (left edge), as reminders.
    ...rect(-6.35, inch(2.1 - 1.725), 9.5, inch(2.1 - 1.275)),
    ...rect(-1.9, inch(2.1 - 0.475), 11.6, inch(2.1 - 0.125)),
  ];
  const fp = finish(name, [...pads, ...holes], [], { refAt: [W / 2, H / 2], shield: true, fab: silk });
  // Courtyard = the Uno board itself (used for the default board size).
  return { ...fp, box: { x1: 0, y1: 0, x2: r4(W), y2: r4(H) } };
}

function moduleDip(name: string, n: number, w: number, bw: number, bh: number, drill = 1.0): Footprint {
  const base = dip(name, n, w, P, { size: 1.7, drill });
  const half = Math.ceil(n / 2);
  const cx = w / 2;
  const cy = ((half - 1) * P) / 2;
  const silk = rect(cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2);
  return finish(name, base.pads, silk, { refAt: [cx, cy] });
}

function displayHeader(name: string, n: number, bw: number, bh: number, ox: number, oy: number): Footprint {
  const pads: FpPad[] = [];
  for (let i = 0; i < n; i++) pads.push(pad(i + 1, i * P, 0, i === 0 ? 'rect' : 'circle', 1.7, 1.7, 1.0));
  const silk = rect(ox, oy, ox + bw, oy + bh);
  return finish(name, pads, silk, { refAt: [ox + bw / 2, oy + bh / 2] });
}

function sot23(name: string, n: 5 | 6): Footprint {
  const pw = 0.6;
  const ph = 1.1;
  const pads: FpPad[] = [];
  const xs = [-0.95, 0, 0.95];
  for (let i = 0; i < 3; i++) pads.push(pad(i + 1, xs[i], 1.1, 'rect', pw, ph, 0));
  const top = n === 5 ? [0.95, -0.95] : [0.95, 0, -0.95];
  top.forEach((x, i) => pads.push(pad(4 + i, x, -1.1, 'rect', pw, ph, 0)));
  const silk = [line(-1.5, -0.4, -1.5, 0.4), line(1.5, -0.4, 1.5, 0.4), circle(-1.9, 1.5, 0.15)];
  return finish(name, pads, silk, { smd: true });
}

// ── Main entry ────────────────────────────────────────────────────────────

/**
 * Footprint for a KiCad footprint name. `padNumbers` are the pad numbers
 * the netlist uses for this part; when the name is unknown, or does not
 * carry every one of them, a pin header with that many pads is used.
 */
export function generateFootprint(name: string, padNumbers: string[] = []): Footprint {
  const fp = known(name);
  if (fp) {
    const have = new Set(fp.pads.map((p) => p.number));
    if (padNumbers.every((n) => have.has(n))) return fp;
  }
  return genericFootprint(name, padNumbers);
}

/** Generic fallback: 1xN header (pads numbered 1..N). */
export function genericFootprint(name: string, padNumbers: string[]): Footprint {
  const max = Math.max(1, padNumbers.length, ...padNumbers.map((n) => Number(n)).filter((v) => Number.isFinite(v)));
  const fp = pinHeader(name || `Connector_PinHeader_2.54mm:PinHeader_1x${String(max).padStart(2, '0')}_P2.54mm_Vertical`, 1, max);
  return { ...fp, generic: true };
}

function known(full: string): Footprint | null {
  const name = full.includes(':') ? full.slice(full.indexOf(':') + 1) : full;
  let m: RegExpMatchArray | null;

  if ((m = name.match(/^Pin(?:Header|Socket)_(\d+)x(\d+)_P([\d.]+)mm/))) {
    return pinHeader(full, num(m[1], 1), num(m[2], 1), num(m[3], P));
  }
  if ((m = name.match(/^DIP-(\d+)_W([\d.]+)mm/))) return dip(full, num(m[1], 8), num(m[2], 7.62));
  if ((m = name.match(/^SW_DIP_SPSTx(\d+)_.*_W([\d.]+)mm_P([\d.]+)mm/))) {
    return dip(full, num(m[1], 4) * 2, num(m[2], 7.62), num(m[3], P));
  }
  if (/^TO-92/.test(name)) {
    const pads = [0, 1, 2].map((i) => pad(i + 1, i * 1.27, 0, i === 0 ? 'rect' : 'oval', 1.05, 1.5, 0.75));
    const silk = [line(-0.53, 1.85, 3.07, 1.85), ...arc(1.27, 0, 2.6, 135, 405, 14)];
    return finish(full, pads, silk);
  }
  if (/^TO-220-3_Vertical/.test(name)) {
    const pads = [0, 1, 2].map((i) => pad(i + 1, i * P, 0, i === 0 ? 'rect' : 'oval', 1.905, 2.0, 1.1));
    const silk = [...rect(-2.58, -3.27, 7.66, 1.25), line(-2.58, -1.76, 7.66, -1.76)];
    return finish(full, pads, silk);
  }
  if (/^TO-3$|^TO-3_/.test(name)) {
    // Pins B (1) and E (2) 10.92 mm apart; the case (collector, pad 3) is
    // bolted through the two mounting holes 30.15 mm apart.
    const cx = 5.46;
    const cy = -4.2;
    const pads = [
      pad(1, 0, 0, 'rect', 2.6, 2.6, 1.5),
      pad(2, 10.92, 0, 'circle', 2.6, 2.6, 1.5),
      pad(3, cx - 15.075, cy, 'circle', 7, 7, 4.1),
      pad(3, cx + 15.075, cy, 'circle', 7, 7, 4.1),
    ];
    const silk = [circle(cx, cy, 12.7), ...arc(cx - 15.075, cy, 5.2, 120, 240, 6), ...arc(cx + 15.075, cy, 5.2, -60, 60, 6)];
    return finish(full, pads, silk, { refAt: [cx, cy] });
  }
  if (/^(R_Axial|L_Axial|D_)/.test(name) || /^Resistor|^Inductor|^Diode/.test(full)) {
    const pitch = num(name.match(/_P([\d.]+)mm/)?.[1], 10.16);
    const isDiode = /^D_/.test(name) || /^Diode/.test(full);
    let bodyL = num(name.match(/_L([\d.]+)mm/)?.[1], NaN);
    let bodyD = num(name.match(/_D([\d.]+)mm/)?.[1], NaN);
    if (/DO-41/.test(name)) {
      bodyL = 5.2;
      bodyD = 2.7;
    }
    if (!Number.isFinite(bodyL)) bodyL = Math.min(pitch * 0.6, 6.3);
    if (!Number.isFinite(bodyD)) bodyD = 2.5;
    const big = isDiode && /DO-41|DO-201|DO-15/.test(name);
    return axial(full, pitch, bodyL, bodyD, big ? 1.1 : 0.8, big ? 2.2 : 1.6);
  }
  if ((m = name.match(/^C_Disc_D([\d.]+)mm_W([\d.]+)mm_P([\d.]+)mm/)) || (m = name.match(/^C_Rect_L([\d.]+)mm_W([\d.]+)mm_P([\d.]+)mm/))) {
    const d = num(m[1], 5);
    const w = num(m[2], 2.5);
    const pitch = num(m[3], 5);
    const pads = [pad(1, 0, 0, 'rect', 1.6, 1.6, 0.8), pad(2, pitch, 0, 'circle', 1.6, 1.6, 0.8)];
    return finish(full, pads, rect(pitch / 2 - d / 2, -w / 2, pitch / 2 + d / 2, w / 2));
  }
  if ((m = name.match(/^C[P]?_Radial_D([\d.]+)mm_.*?P([\d.]+)mm/)) || (m = name.match(/^C[P]?_Radial_D([\d.]+)mm_P([\d.]+)mm/))) {
    const d = num(m[1], 5);
    const pitch = num(m[2], 2);
    const pads = [pad(1, 0, 0, 'rect', 1.6, 1.6, 0.8), pad(2, pitch, 0, 'circle', 1.6, 1.6, 0.8)];
    const silk = [circle(pitch / 2, 0, d / 2 + 0.12)];
    if (/^CP_/.test(name)) silk.push(line(-1.8, -d / 2 + 0.3, -1.0, -d / 2 + 0.3), line(-1.4, -d / 2 - 0.1, -1.4, -d / 2 + 0.7));
    return finish(full, pads, silk);
  }
  if ((m = name.match(/^LED_D([\d.]+)mm(-4_RGB)?/))) {
    const d = num(m[1], 5);
    if (m[2]) {
      const pitch = 1.27;
      const pads = [0, 1, 2, 3].map((i) => pad(i + 1, i * pitch, 0, i === 0 ? 'rect' : 'oval', 0.95, 1.8, 0.6));
      const cx = (3 * pitch) / 2;
      return finish(full, pads, [...arc(cx, 0, d / 2 + 0.4, -150, 150, 16), line(cx - (d / 2 + 0.4) * 0.866, -(d / 2 + 0.4) * 0.5, cx - (d / 2 + 0.4) * 0.866, (d / 2 + 0.4) * 0.5)]);
    }
    const pads = [pad(1, 0, 0, 'rect', 1.8, 1.8, 0.9), pad(2, P, 0, 'circle', 1.8, 1.8, 0.9)];
    const r = d / 2 + 0.3;
    const cx = P / 2;
    // Circle with the flat (cathode, pad 1) side.
    const flatX = cx - r * 0.85;
    const a = (Math.acos(0.85) * 180) / Math.PI;
    return finish(full, pads, [...arc(cx, 0, r, -180 + a, 180 - a, 18), line(flatX, -r * Math.sin((a * Math.PI) / 180), flatX, r * Math.sin((a * Math.PI) / 180))]);
  }
  if (/^SW_PUSH_6mm/.test(name)) {
    const pads = [
      pad(1, 0, 0, 'rect', 2, 2, 1.1),
      pad(1, 6.5, 0, 'circle', 2, 2, 1.1),
      pad(2, 0, 4.5, 'circle', 2, 2, 1.1),
      pad(2, 6.5, 4.5, 'circle', 2, 2, 1.1),
    ];
    return finish(full, pads, [...rect(0.25, -0.75, 6.25, 5.25), circle(3.25, 2.25, 1.75)]);
  }
  if (/^SW_Slide/.test(name)) {
    const pads = [0, 1, 2].map((i) => pad(i + 1, i * 2, 0, i === 0 ? 'rect' : 'oval', 1.2, 2.0, 0.9));
    const holes = [hole(-2.1, 0, 1.5), hole(6.1, 0, 1.5)];
    return finish(full, [...pads, ...holes], rect(-3.3, -2.2, 7.3, 2.2));
  }
  if (/^Potentiometer/.test(name)) {
    const pads = [0, 1, 2].map((i) => pad(i + 1, i * P, 0, i === 0 ? 'rect' : 'circle', 1.8, 1.8, 1.0));
    return finish(full, pads, [...rect(-2.21, -6.1, 7.29, 3.4), circle(P, -1.35, 2.2)]);
  }
  if (/^Battery/.test(full) || /^BatteryHolder/.test(name)) return twoPinTerminal(full);
  if ((m = name.match(/^TerminalBlock.*?_(?:1x|bornier-)(\d+)_P([\d.]+)mm/))) {
    const n = num(m[1], 2);
    const pitch = num(m[2], 5.08);
    const pads = Array.from({ length: n }, (_, i) => pad(i + 1, i * pitch, 0, i === 0 ? 'rect' : 'circle', 2.4, 2.4, 1.2));
    return finish(full, pads, rect(-2.5, -3.2, (n - 1) * pitch + 2.5, 3.2));
  }
  if ((m = name.match(/^Fuseholder_Cylinder-([\d.]+)x([\d.]+)mm/))) {
    // Open 5x20 mm clip holder: one lead per clip.
    const len = num(m[2], 20);
    const pitch = len + 2.6;
    const pads = [pad(1, 0, 0, 'rect', 2.6, 2.6, 1.3), pad(2, pitch, 0, 'circle', 2.6, 2.6, 1.3)];
    return finish(full, pads, rect(-2.5, -4.5, pitch + 2.5, 4.5));
  }
  if (/^Arduino_UNO/.test(name)) return arduinoUno(full);
  if (/^Arduino_Nano/.test(name)) return moduleDip(full, 30, 15.24, 18, 43.18);
  if (/^RaspberryPi_Pico/.test(name)) return moduleDip(full, 40, 17.78, 21, 51);
  if ((m = name.match(/^Pololu_Breakout-(\d+)_([\d.]+)x([\d.]+)mm/))) {
    return moduleDip(full, num(m[1], 16), 12.7, num(m[2], 15.2), num(m[3], 20.3));
  }
  if (/^WC1602A/.test(name)) return displayHeader(full, 16, 80, 36, -8, -3.5);
  if (/^NHD-0420/.test(name)) return displayHeader(full, 16, 98, 60, -8, -3.5);
  if (/^HDSP-48/.test(name)) return dip(full, 20, 7.62);
  if (/^Relay_SPDT_SANYOU_SRD/.test(name)) {
    const pads = [
      pad(1, 0, 0, 'rect', 2.5, 2.5, 1.3), // COM
      pad(2, 1.95, -5.95, 'circle', 2.5, 2.5, 1.3), // coil
      pad(3, 14.15, -6.05, 'circle', 2.5, 2.5, 1.3), // NO
      pad(4, 14.15, 6.05, 'circle', 2.5, 2.5, 1.3), // NC
      pad(5, 1.95, 6.05, 'circle', 2.5, 2.5, 1.3), // coil
    ];
    return finish(full, pads, rect(-1.6, -7.9, 17.8, 7.9));
  }
  if ((m = name.match(/^Buzzer_([\d.]+)x([\d.]+)RM([\d.]+)/))) {
    const d = num(m[1], 12);
    const pitch = num(m[3], 7.6);
    const pads = [pad(1, 0, 0, 'rect', 2, 2, 1.0), pad(2, pitch, 0, 'circle', 2, 2, 1.0)];
    return finish(full, pads, [circle(pitch / 2, 0, d / 2), line(-0.5, -2.2, 0.5, -2.2), line(0, -2.7, 0, -1.7)]);
  }
  if (/^SOT-23-5/.test(name)) return sot23(full, 5);
  if (/^SOT-23-6/.test(name)) return sot23(full, 6);
  return null;
}

/** Every footprint family the generator knows (for tests / docs). */
export const KNOWN_FAMILIES = [
  'PinHeader_RxN',
  'PinSocket_RxN',
  'DIP-N_W',
  'SW_DIP_SPSTxN',
  'TO-92_Inline',
  'TO-220-3_Vertical',
  'TO-3',
  'R_Axial / L_Axial / D_* (pitch from name)',
  'C_Disc / C_Rect',
  'C_Radial / CP_Radial',
  'LED_D3.0mm / LED_D5.0mm / LED_D5.0mm-4_RGB',
  'SW_PUSH_6mm',
  'SW_Slide',
  'Potentiometer_*',
  'Battery* (2-pin terminal)',
  'TerminalBlock_1xN / bornier-N',
  'Fuseholder_Cylinder',
  'Arduino_UNO_R3 / Arduino_Nano',
  'RaspberryPi_Pico',
  'Pololu_Breakout',
  'WC1602A / NHD-0420H1Z / HDSP-4830',
  'Relay SANYOU SRD',
  'Buzzer',
  'SOT-23-5 / SOT-23-6',
];
