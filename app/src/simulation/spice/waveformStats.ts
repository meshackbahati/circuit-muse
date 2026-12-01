/**
 * Time-domain statistics for SPICE `.tran` waveforms.
 *
 * Used by instruments (voltmeter, ammeter, overlay) to display physically
 * meaningful AC values — RMS for "steady-state AC reading", peak for
 * "scope cursor", and DC component for the underlying bias.
 *
 * Also houses the linear interpolator used by the per-read ADC hook.
 */

/** Root-mean-square: sqrt(mean(x²)). For a pure sine, Vpk/√2. */
export function rms(samples: readonly number[]): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (const s of samples) sumSq += s * s;
  return Math.sqrt(sumSq / samples.length);
}

/** Arithmetic mean (DC component). */
export function mean(samples: readonly number[]): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const s of samples) sum += s;
  return sum / samples.length;
}

/** Maximum absolute value. */
export function peak(samples: readonly number[]): number {
  let p = 0;
  for (const s of samples) {
    const a = Math.abs(s);
    if (a > p) p = a;
  }
  return p;
}

/** Max − min. */
export function peakToPeak(samples: readonly number[]): number {
  if (samples.length === 0) return 0;
  let min = samples[0];
  let max = samples[0];
  for (let i = 1; i < samples.length; i++) {
    const s = samples[i];
    if (s < min) min = s;
    if (s > max) max = s;
  }
  return max - min;
}

/** True if the signal has any AC content above `epsilon` peak-to-peak. */
export function isAC(samples: readonly number[], epsilon = 1e-4): boolean {
  return peakToPeak(samples) > epsilon;
}

/**
 * Element-wise difference of two waveforms sampled on the same time base.
 * If lengths differ, the shorter wins. Used by voltmeter (probe+ − probe−).
 */
export function subtract(a: readonly number[], b: readonly number[]): number[] {
  const n = Math.min(a.length, b.length);
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) out[i] = a[i] - b[i];
  return out;
}

/**
 * Linear interpolation across a (time, value) table. `ts` must be
 * monotonically increasing. Clamps to the endpoints if `t` is outside range.
 * O(log n) via binary search — safe to call at >1 kHz rates.
 */
export function interpolateAt(ts: readonly number[], vs: readonly number[], t: number): number {
  if (ts.length === 0) return 0;
  if (t <= ts[0]) return vs[0];
  const lastIdx = ts.length - 1;
  if (t >= ts[lastIdx]) return vs[lastIdx];
  let lo = 0;
  let hi = lastIdx;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (ts[mid] <= t) lo = mid;
    else hi = mid;
  }
  const t0 = ts[lo];
  const t1 = ts[hi];
  if (t1 === t0) return vs[lo];
  const a = (t - t0) / (t1 - t0);
  return vs[lo] * (1 - a) + vs[hi] * a;
}

// ── Oscilloscope measurements ───────────────────────────────────────────────

/**
 * Standard scope measurements for one channel. Voltages in volts, time in
 * seconds. `frequency`, `period` and `duty` are null when the signal is not
 * periodic within the analysed span (DC, noise, fewer than two cycles).
 */
export interface WaveformMeasurements {
  vmax: number;
  vmin: number;
  vpp: number;
  vavg: number;
  vrms: number;
  frequency: number | null;
  period: number | null;
  /** Fraction of each period spent above the mid level, 0..1. */
  duty: number | null;
}

/** Smallest peak-to-peak swing (V) treated as a real signal for timing. */
const MIN_TIMING_VPP = 1e-3;
/** Hysteresis band as a fraction of Vpp, so noise does not add edges. */
const EDGE_HYSTERESIS = 0.1;
/** Rising-edge intervals may vary this much (relative) and still count as periodic. */
const MAX_PERIOD_JITTER = 0.2;

/**
 * Measure a uniformly sampled waveform. `dt` is the sample spacing in
 * seconds. Edges are found at the mid level (halfway between min and max)
 * with a hysteresis band of 10 % of Vpp, which keeps moderate noise from
 * producing phantom edges.
 */
export function measureWaveform(values: ArrayLike<number>, dt: number): WaveformMeasurements {
  const n = values.length;
  if (n === 0) {
    return { vmax: 0, vmin: 0, vpp: 0, vavg: 0, vrms: 0, frequency: null, period: null, duty: null };
  }
  let vmax = -Infinity;
  let vmin = Infinity;
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const v = values[i];
    if (v > vmax) vmax = v;
    if (v < vmin) vmin = v;
    sum += v;
    sumSq += v * v;
  }
  const vpp = vmax - vmin;
  const base: WaveformMeasurements = {
    vmax,
    vmin,
    vpp,
    vavg: sum / n,
    vrms: Math.sqrt(sumSq / n),
    frequency: null,
    period: null,
    duty: null,
  };
  if (!(vpp > MIN_TIMING_VPP) || !(dt > 0) || n < 4) return base;

  const mid = (vmax + vmin) / 2;
  const hi = mid + vpp * EDGE_HYSTERESIS;
  const lo = mid - vpp * EDGE_HYSTERESIS;
  // Rising edges as fractional sample indices at the mid-level crossing.
  const rising: number[] = [];
  let state: 'high' | 'low' | null = null;
  let lastUp = -1;
  for (let i = 0; i < n; i++) {
    const v = values[i];
    if (i > 0) {
      const p = values[i - 1];
      if (p < mid && v >= mid) lastUp = i - 1 + (mid - p) / (v - p);
    }
    if (v >= hi) {
      if (state === 'low' && lastUp >= 0) rising.push(lastUp);
      state = 'high';
    } else if (v <= lo) {
      state = 'low';
    }
  }
  if (rising.length < 2) return base;

  const intervals: number[] = [];
  for (let i = 1; i < rising.length; i++) intervals.push(rising[i] - rising[i - 1]);
  const avg = (rising[rising.length - 1] - rising[0]) / intervals.length;
  if (!(avg > 0)) return base;
  let worst = 0;
  for (const iv of intervals) worst = Math.max(worst, Math.abs(iv - avg) / avg);
  if (worst > MAX_PERIOD_JITTER) return base;

  const first = Math.ceil(rising[0]);
  const last = Math.floor(rising[rising.length - 1]);
  let above = 0;
  let total = 0;
  for (let i = first; i < last; i++) {
    total++;
    if (values[i] >= mid) above++;
  }
  const period = avg * dt;
  return {
    ...base,
    period,
    frequency: 1 / period,
    duty: total > 0 ? above / total : null,
  };
}

/** AC coupling: subtract the mean so only the varying part remains. */
export function removeDc(values: ArrayLike<number>): Float64Array {
  const n = values.length;
  const out = new Float64Array(n);
  if (n === 0) return out;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += values[i];
  const m = sum / n;
  for (let i = 0; i < n; i++) out[i] = values[i] - m;
  return out;
}

/**
 * Resample the first `len` points of a (time, value) series onto `count`
 * evenly spaced points between `t0` and `t1`. `hold` keeps the previous
 * value until the next sample (logic signals); `linear` interpolates
 * (analog signals). Times before the first sample take the first value.
 * The series must be sorted by time.
 */
export function resampleUniform(
  ts: ArrayLike<number>,
  vs: ArrayLike<number>,
  len: number,
  t0: number,
  t1: number,
  count: number,
  mode: 'linear' | 'hold' = 'linear',
): Float64Array {
  const out = new Float64Array(Math.max(0, count));
  if (len === 0 || count === 0) return out;
  const step = count > 1 ? (t1 - t0) / (count - 1) : 0;
  let j = 0;
  for (let k = 0; k < count; k++) {
    const t = t0 + k * step;
    while (j + 1 < len && ts[j + 1] <= t) j++;
    if (t <= ts[0]) {
      out[k] = vs[0];
    } else if (j + 1 >= len || mode === 'hold') {
      out[k] = vs[j];
    } else {
      const ta = ts[j];
      const tb = ts[j + 1];
      const a = tb > ta ? (t - ta) / (tb - ta) : 0;
      out[k] = vs[j] * (1 - a) + vs[j + 1] * a;
    }
  }
  return out;
}
