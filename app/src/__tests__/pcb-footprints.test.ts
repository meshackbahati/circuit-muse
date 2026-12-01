/**
 * PCB footprint generator: pad counts, pitches and drills per family, and
 * every footprint name the netlist emits for the examples has a drawing.
 */
import { describe, it, expect } from 'vitest';
import { generateFootprint } from '../pcb/footprints';
import { partSources } from '../pcb/design';
import { buildSchematicNetlist } from '../schematic/netlist';
import { exampleProjects } from '../data/examples';
import { exampleToSchematicInput } from './schematic-helpers';
import type { Footprint } from '../pcb/types';

const pad = (fp: Footprint, n: string) => fp.pads.find((p) => p.number === n)!;
const dist = (fp: Footprint, a: string, b: string) => {
  const p = pad(fp, a);
  const q = pad(fp, b);
  return Math.hypot(p.x - q.x, p.y - q.y);
};

describe('footprint generator', () => {
  it('pin headers 1xN and 2xN at 2.54 mm', () => {
    const h = generateFootprint('Connector_PinHeader_2.54mm:PinHeader_1x08_P2.54mm_Vertical');
    expect(h.pads).toHaveLength(8);
    expect(dist(h, '1', '2')).toBeCloseTo(2.54);
    expect(dist(h, '1', '8')).toBeCloseTo(7 * 2.54);
    expect(pad(h, '1').shape).toBe('rect');
    expect(pad(h, '2').shape).toBe('circle');
    expect(pad(h, '1').drill).toBeCloseTo(1.0);
    const d = generateFootprint('Connector_PinSocket_2.54mm:PinSocket_2x20_P2.54mm_Vertical');
    expect(d.pads).toHaveLength(40);
    expect(dist(d, '1', '2')).toBeCloseTo(2.54); // across the rows
    expect(dist(d, '1', '3')).toBeCloseTo(2.54); // down a row
    expect(pad(d, '2').y).toBeCloseTo(pad(d, '1').y);
  });

  it('DIP-N with row spacing from the name', () => {
    for (const n of [4, 6, 8, 14, 16]) {
      const fp = generateFootprint(`Package_DIP:DIP-${n}_W7.62mm`);
      expect(fp.pads).toHaveLength(n);
      expect(dist(fp, '1', '2')).toBeCloseTo(2.54);
      expect(dist(fp, '1', String(n))).toBeCloseTo(7.62);
      expect(pad(fp, '1').drill).toBeCloseTo(0.8);
    }
    const wide = generateFootprint('Package_DIP:DIP-28_W15.24mm');
    expect(dist(wide, '1', '28')).toBeCloseTo(15.24);
  });

  it('transistor packages', () => {
    const to92 = generateFootprint('Package_TO_SOT_THT:TO-92_Inline');
    expect(to92.pads).toHaveLength(3);
    expect(dist(to92, '1', '2')).toBeCloseTo(1.27);
    const to220 = generateFootprint('Package_TO_SOT_THT:TO-220-3_Vertical');
    expect(to220.pads).toHaveLength(3);
    expect(dist(to220, '1', '3')).toBeCloseTo(5.08);
    const to3 = generateFootprint('Package_TO_SOT_THT:TO-3');
    expect(dist(to3, '1', '2')).toBeCloseTo(10.92);
    expect(to3.pads.filter((p) => p.number === '3')).toHaveLength(2); // case holes
  });

  it('axial parts take the pitch from the name', () => {
    const r = generateFootprint('Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P10.16mm_Horizontal');
    expect(r.pads).toHaveLength(2);
    expect(dist(r, '1', '2')).toBeCloseTo(10.16);
    const r2 = generateFootprint('Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P7.62mm_Horizontal');
    expect(dist(r2, '1', '2')).toBeCloseTo(7.62);
    const d = generateFootprint('Diode_THT:D_DO-41_SOD81_P10.16mm_Horizontal');
    expect(dist(d, '1', '2')).toBeCloseTo(10.16);
    expect(pad(d, '1').drill).toBeGreaterThanOrEqual(1.0);
    const l = generateFootprint('Inductor_THT:L_Axial_L5.3mm_D2.2mm_P10.16mm_Horizontal_Vishay_IM-1');
    expect(dist(l, '1', '2')).toBeCloseTo(10.16);
  });

  it('capacitors, LEDs, switches, pots, batteries', () => {
    expect(dist(generateFootprint('Capacitor_THT:C_Disc_D5.0mm_W2.5mm_P5.00mm'), '1', '2')).toBeCloseTo(5);
    expect(dist(generateFootprint('Capacitor_THT:CP_Radial_D5.0mm_P2.00mm'), '1', '2')).toBeCloseTo(2);
    expect(dist(generateFootprint('Capacitor_THT:CP_Radial_D8.0mm_P3.50mm'), '1', '2')).toBeCloseTo(3.5);
    const led5 = generateFootprint('LED_THT:LED_D5.0mm');
    expect(led5.pads).toHaveLength(2);
    expect(dist(led5, '1', '2')).toBeCloseTo(2.54);
    expect(generateFootprint('LED_THT:LED_D3.0mm').pads).toHaveLength(2);
    const rgb = generateFootprint('LED_THT:LED_D5.0mm-4_RGB');
    expect(rgb.pads).toHaveLength(4);
    expect(dist(rgb, '1', '4')).toBeCloseTo(3 * 1.27);
    const btn = generateFootprint('Button_Switch_THT:SW_PUSH_6mm');
    expect(btn.pads).toHaveLength(4);
    expect(btn.pads.filter((p) => p.number === '1')).toHaveLength(2);
    expect(dist(btn, '1', '2')).toBeCloseTo(4.5);
    const slide = generateFootprint('Button_Switch_THT:SW_Slide_SPDT_Straight_CK_OS102011MS2Q');
    expect(slide.pads.filter((p) => !p.npth)).toHaveLength(3);
    expect(generateFootprint('Potentiometer_THT:Potentiometer_Bourns_3386P_Vertical').pads).toHaveLength(3);
    const bat = generateFootprint('Battery:BatteryHolder_MPD_BA9VPC_1xPP3', ['1', '2']);
    expect(bat.pads).toHaveLength(2);
    expect(dist(bat, '1', '2')).toBeCloseTo(5.08);
    const tb = generateFootprint('TerminalBlock:TerminalBlock_bornier-3_P5.08mm');
    expect(tb.pads).toHaveLength(3);
    expect(dist(tb, '1', '3')).toBeCloseTo(10.16);
    const fuse = generateFootprint('Fuse:Fuseholder_Cylinder-5x20mm_Schurter_0031_8201_Horizontal_Open');
    expect(fuse.pads).toHaveLength(2);
    expect(dist(fuse, '1', '2')).toBeGreaterThan(20);
  });

  it('Arduino Uno shield headers at real coordinates; Nano as 2x15 DIP', () => {
    const uno = generateFootprint('Module:Arduino_UNO_R3');
    const pads = uno.pads.filter((p) => !p.npth);
    expect(pads).toHaveLength(32);
    expect(uno.pads.filter((p) => p.npth)).toHaveLength(4);
    // D7 (pad 22) to D8 (pad 23): the famous 0.16" gap.
    expect(dist(uno, '22', '23')).toBeCloseTo(0.16 * 25.4, 3);
    // Top and bottom headers are 1.9" apart.
    expect(pad(uno, '1').y - pad(uno, '15').y).toBeCloseTo(1.9 * 25.4, 3);
    // VIN (8) to A0 (9): 0.2".
    expect(dist(uno, '8', '9')).toBeCloseTo(0.2 * 25.4, 3);
    const nano = generateFootprint('Module:Arduino_Nano');
    expect(nano.pads).toHaveLength(30);
    expect(dist(nano, '1', '30')).toBeCloseTo(15.24);
  });

  it('SMD SOT-23 pads have no drill', () => {
    const s = generateFootprint('Package_TO_SOT_SMD:SOT-23-5');
    expect(s.pads).toHaveLength(5);
    expect(s.pads.every((p) => p.drill === 0)).toBe(true);
    expect(s.smd).toBe(true);
    expect(generateFootprint('Package_TO_SOT_SMD:SOT-23-6').pads).toHaveLength(6);
  });

  it('unknown names fall back to a header sized to the pads, flagged generic', () => {
    const fp = generateFootprint('Foo:Bar_Thing', ['1', '2', '3', '4', '5']);
    expect(fp.generic).toBe(true);
    expect(fp.pads).toHaveLength(5);
    expect(dist(fp, '1', '2')).toBeCloseTo(2.54);
    // A known name that lacks a pad the netlist needs also falls back.
    expect(generateFootprint('LED_THT:LED_D5.0mm', ['1', '2', '3']).generic).toBe(true);
  });

  it('every footprint used by the examples has a drawing (no generic fallback)', () => {
    const generic = new Set<string>();
    for (const ex of exampleProjects) {
      const nl = buildSchematicNetlist(exampleToSchematicInput(ex));
      for (const s of partSources(nl).parts) if (s.footprint.generic) generic.add(s.footprint.name);
    }
    expect([...generic]).toEqual([]);
  }, 120_000);
});
