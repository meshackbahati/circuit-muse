/**
 * Oscilloscope maths: measurements, AC coupling, autoset, 1-2-5 knobs,
 * level-crossing trigger placement and CSV export.
 */
import { describe, it, expect } from 'vitest';
import { measureWaveform, removeDc, resampleUniform } from '../simulation/spice/waveformStats';
import {
  TIME_DIV_STEPS_MS,
  VOLTS_DIV_STEPS,
  autoset,
  buildCsv,
  findCrossings,
  formatHertz,
  formatSeconds,
  formatVolts,
  placeRecordWindow,
  stepKnob,
} from '../utils/oscilloscopeMath';

const FS = 100_000; // 100 kS/s
const DT = 1 / FS;

function generate(n: number, f: (t: number) => number): number[] {
  return Array.from({ length: n }, (_, i) => f(i * DT));
}

/** Deterministic pseudo-noise in [-1, 1]. */
function noise(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return (s / 4294967296) * 2 - 1;
  };
}

describe('measureWaveform', () => {
  it('sine 5 Vpk, 1 kHz: Vpp 10, RMS 3.54, avg 0, f 1 kHz', () => {
    const v = generate(1000, (t) => 5 * Math.sin(2 * Math.PI * 1000 * t)); // 10 cycles
    const m = measureWaveform(v, DT);
    expect(m.vmax).toBeCloseTo(5, 2);
    expect(m.vmin).toBeCloseTo(-5, 2);
    expect(m.vpp).toBeCloseTo(10, 2);
    expect(m.vavg).toBeCloseTo(0, 3);
    expect(m.vrms).toBeCloseTo(5 / Math.SQRT2, 2);
    expect(m.frequency!).toBeCloseTo(1000, 0);
    expect(m.period!).toBeCloseTo(1e-3, 6);
    expect(m.duty!).toBeCloseTo(0.5, 1);
  });

  it('square 0-5 V, 1 kHz, 25 % duty', () => {
    const v = generate(2000, (t) => ((t * 1000) % 1 < 0.25 ? 5 : 0));
    const m = measureWaveform(v, DT);
    expect(m.vpp).toBeCloseTo(5, 6);
    expect(m.vavg).toBeCloseTo(1.25, 2);
    expect(m.vrms).toBeCloseTo(Math.sqrt(0.25 * 25), 2);
    expect(m.frequency!).toBeCloseTo(1000, 0);
    expect(m.duty!).toBeCloseTo(0.25, 2);
  });

  it('DC 9 V: no frequency, period or duty', () => {
    const m = measureWaveform(new Array(500).fill(9), DT);
    expect(m.vmax).toBe(9);
    expect(m.vmin).toBe(9);
    expect(m.vpp).toBe(0);
    expect(m.vavg).toBe(9);
    expect(m.vrms).toBeCloseTo(9, 9);
    expect(m.frequency).toBeNull();
    expect(m.period).toBeNull();
    expect(m.duty).toBeNull();
  });

  it('noisy sine still reads 1 kHz (hysteresis rejects noise edges)', () => {
    const rnd = noise(42);
    const v = generate(1000, (t) => 2 * Math.sin(2 * Math.PI * 1000 * t) + 0.15 * rnd());
    const m = measureWaveform(v, DT);
    expect(m.frequency!).toBeGreaterThan(980);
    expect(m.frequency!).toBeLessThan(1020);
    expect(m.vrms).toBeCloseTo(2 / Math.SQRT2, 1);
  });

  it('noise on a DC line is not reported as a frequency', () => {
    const rnd = noise(7);
    const v = generate(1000, () => 9 + 0.05 * rnd());
    const m = measureWaveform(v, DT);
    expect(m.vavg).toBeCloseTo(9, 1);
    expect(m.frequency).toBeNull();
  });

  it('fewer than two cycles gives no frequency', () => {
    const v = generate(150, (t) => Math.sin(2 * Math.PI * 1000 * t));
    expect(measureWaveform(v, DT).frequency).toBeNull();
  });
});

describe('AC coupling', () => {
  it('removes the DC level and keeps the swing', () => {
    const v = generate(1000, (t) => 5 + 1 * Math.sin(2 * Math.PI * 1000 * t));
    const dc = measureWaveform(v, DT);
    const ac = measureWaveform(removeDc(v), DT);
    expect(dc.vavg).toBeCloseTo(5, 3);
    expect(ac.vavg).toBeCloseTo(0, 6);
    expect(ac.vpp).toBeCloseTo(dc.vpp, 9);
    expect(ac.vrms).toBeCloseTo(1 / Math.SQRT2, 2);
    expect(ac.frequency!).toBeCloseTo(1000, 0);
  });
});

describe('resampleUniform', () => {
  it('holds logic levels between edges', () => {
    const out = resampleUniform([0, 1, 2], [0, 5, 0], 3, 0, 3, 7, 'hold');
    expect(Array.from(out)).toEqual([0, 0, 5, 5, 0, 0, 0]);
  });

  it('interpolates analog samples', () => {
    const out = resampleUniform([0, 2], [0, 4], 2, 0, 2, 3, 'linear');
    expect(Array.from(out)).toEqual([0, 2, 4]);
  });
});

describe('autoset', () => {
  it('1 kHz 5 V square → 1 V/div, 0 V near the bottom, 0.5 ms/div (5 cycles), level 2.5 V', () => {
    const v = generate(2000, (t) => ((t * 1000) % 1 < 0.5 ? 5 : 0));
    const r = autoset(measureWaveform(v, DT));
    expect(r.voltsPerDiv).toBe(1);
    expect(r.offsetDiv).toBe(-3);
    // whole trace on screen: 0 V at -3 div, 5 V at +2 div (screen is ±4)
    expect(5 / r.voltsPerDiv + r.offsetDiv).toBeLessThanOrEqual(4);
    expect(r.timeDivMs).toBe(0.5);
    expect(r.triggerLevel).toBeCloseTo(2.5, 6);
  });

  it('9 V DC line → 2 V/div, trace on screen, time base unchanged', () => {
    const r = autoset(measureWaveform(new Array(200).fill(9), DT));
    expect(r.voltsPerDiv).toBe(2);
    const y = 9 / r.voltsPerDiv + r.offsetDiv;
    expect(y).toBeGreaterThan(-4);
    expect(y).toBeLessThan(4);
    expect(r.timeDivMs).toBeNull();
  });

  it('bipolar sine is centred', () => {
    const v = generate(1000, (t) => 3 * Math.sin(2 * Math.PI * 500 * t));
    const r = autoset(measureWaveform(v, DT));
    expect(r.voltsPerDiv).toBe(1);
    expect(Math.abs(r.offsetDiv)).toBeLessThan(0.2);
    expect(r.timeDivMs).toBe(0.5); // 2 ms period → 5 ms over 10 div
  });
});

describe('1-2-5 knobs', () => {
  it('steps volts/div and time/div through 1-2-5', () => {
    expect(stepKnob(VOLTS_DIV_STEPS, 1, 1)).toBe(2);
    expect(stepKnob(VOLTS_DIV_STEPS, 2, 1)).toBe(5);
    expect(stepKnob(VOLTS_DIV_STEPS, 5, 1)).toBe(10);
    expect(stepKnob(VOLTS_DIV_STEPS, 0.01, -1)).toBe(0.005);
    expect(stepKnob(TIME_DIV_STEPS_MS, 1, -1)).toBe(0.5);
    expect(stepKnob(TIME_DIV_STEPS_MS, 1000, 1)).toBe(1000); // clamps at the end
  });
});

describe('level-crossing trigger placement', () => {
  const ts = Array.from({ length: 1001 }, (_, i) => i * 0.01); // ms, 10 ms record
  const vs = ts.map((t) => Math.sin(2 * Math.PI * t)); // 1 kHz in ms units

  it('finds rising and falling crossings', () => {
    const rising = findCrossings(ts, vs, ts.length, 0.5, 'rising');
    const falling = findCrossings(ts, vs, ts.length, 0.5, 'falling');
    expect(rising.length).toBe(10);
    expect(falling.length).toBe(10);
    expect(rising[0]).toBeCloseTo(1 / 12, 2);
    expect(falling[0]).toBeCloseTo(5 / 12, 2);
  });

  it('places the latest crossing that keeps a full window inside the record', () => {
    const rising = findCrossings(ts, vs, ts.length, 0, 'rising');
    const { windowEnd, triggerAt } = placeRecordWindow(rising, 10, 2, 0.5);
    expect(windowEnd).toBeLessThanOrEqual(10 + 1e-9);
    expect(triggerAt).not.toBeNull();
    expect(windowEnd - triggerAt!).toBeCloseTo(1, 9);
    expect(Math.sin(2 * Math.PI * triggerAt!)).toBeCloseTo(0, 2);
  });

  it('falls back to the record end with no crossing', () => {
    expect(placeRecordWindow([], 10, 2, 0.5)).toEqual({ windowEnd: 10, triggerAt: null });
  });
});

describe('formatting', () => {
  it('uses readable units', () => {
    expect(formatVolts(2.5)).toBe('2.5 V');
    expect(formatVolts(0.05)).toBe('50 mV');
    expect(formatSeconds(0.0002)).toBe('200 µs');
    expect(formatSeconds(0.00099999)).toBe('1 ms'); // rounds before picking the unit
    expect(formatVolts(0)).toBe('0 V');
    expect(formatVolts(-0.5)).toBe('-500 mV');
    expect(formatHertz(1000)).toBe('1 kHz');
    expect(formatHertz(null)).toBe('--');
  });
});

describe('CSV export', () => {
  it('writes a time_s column then one volts column per channel', () => {
    const csv = buildCsv(Float64Array.of(0, 0.001, 0.002), [
      { name: 'CH1 LED1 anode', values: Float64Array.of(0, 2.5, 5) },
      { name: 'CH2 Across R1, top', values: Float64Array.of(1, 1, 1) },
    ]);
    const lines = csv.trimEnd().split('\n');
    expect(lines[0]).toBe('time_s,CH1 LED1 anode (V),"CH2 Across R1, top (V)"');
    expect(lines[1]).toBe('0,0,1');
    expect(lines[2]).toBe('0.001,2.5,1');
    expect(lines[3]).toBe('0.002,5,1');
    expect(lines).toHaveLength(4);
    expect(csv.endsWith('\n')).toBe(true);
  });

  it('leaves cells empty for channels without data', () => {
    const csv = buildCsv(Float64Array.of(0, 1), [{ name: 'CH1', values: new Float64Array(0) }]);
    expect(csv).toBe('time_s,CH1 (V)\n0,\n1,\n');
  });
});
