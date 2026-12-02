/**
 * Pure helpers behind the oscilloscope panel: 1-2-5 knob steps, autoset,
 * level-crossing trigger search, number formatting and CSV export. Kept
 * free of React and canvas so they can be unit-tested directly.
 */
import type { WaveformMeasurements } from '../simulation/spice/waveformStats';

/** Vertical divisions on the screen (±4 around the centre line). */
export const V_DIVS = 8;
/** Horizontal divisions on the screen. */
export const H_DIVS = 10;

function steps125(minExp: number, maxExp: number): number[] {
  const out: number[] = [];
  for (let e = minExp; e <= maxExp; e++) {
    for (const m of [1, 2, 5]) out.push(Number((m * 10 ** e).toPrecision(3)));
  }
  return out;
}

/** Volts per division, 1 mV … 50 V. */
export const VOLTS_DIV_STEPS = steps125(-3, 1);
/** Milliseconds per division, 1 µs … 1 s. */
export const TIME_DIV_STEPS_MS = steps125(-3, 2).concat([1000]);

/** Index of the step closest (in log terms) to `value`. */
export function nearestStepIndex(steps: readonly number[], value: number): number {
  if (!(value > 0)) return 0;
  let best = 0;
  let bestErr = Infinity;
  for (let i = 0; i < steps.length; i++) {
    const err = Math.abs(Math.log(steps[i] / value));
    if (err < bestErr) {
      bestErr = err;
      best = i;
    }
  }
  return best;
}

/** Turn a knob one click: `dir` = +1 (coarser) or -1 (finer). */
export function stepKnob(steps: readonly number[], value: number, dir: 1 | -1): number {
  const i = nearestStepIndex(steps, value);
  return steps[Math.max(0, Math.min(steps.length - 1, i + dir))];
}

/** Smallest step that is at least `target` (largest step if none is). */
export function stepAtLeast(steps: readonly number[], target: number): number {
  for (const s of steps) if (s >= target * (1 - 1e-9)) return s;
  return steps[steps.length - 1];
}

export interface AutosetResult {
  voltsPerDiv: number;
  /** Where 0 V sits, in divisions above the centre line. */
  offsetDiv: number;
  /** Suggested time base, or null to keep the current one (DC signals). */
  timeDivMs: number | null;
  /** Mid level, a good trigger threshold. */
  triggerLevel: number;
}

/** Divisions the trace may use, leaving half a division of headroom. */
const USABLE_DIVS = 6;
/** Where 0 V goes for one-sided signals: one division above the bottom. */
const GROUND_DIV = -3;
/**
 * Cycles the time base must fit. More than two, so a trace triggered at the
 * centre still has two full periods (and a frequency reading) on screen.
 */
const MIN_CYCLES_ON_SCREEN = 2.5;

/**
 * Pick volts/div, vertical position and time/div the way a bench scope's
 * Auto button does: the signal fills most of the screen, one-sided signals
 * keep 0 V near the bottom edge so the level reads naturally, and the time
 * base shows at least 2.5 cycles.
 */
export function autoset(m: WaveformMeasurements): AutosetResult {
  const { vmax, vmin } = m;
  const vpp = vmax - vmin;
  const triggerLevel = (vmax + vmin) / 2;
  let voltsPerDiv: number;
  let offsetDiv: number;

  const tol = Math.max(vpp * 0.05, 1e-3);
  if (vmin >= -tol && vmax > 1e-3) {
    voltsPerDiv = stepAtLeast(VOLTS_DIV_STEPS, vmax / USABLE_DIVS);
    offsetDiv = GROUND_DIV;
  } else if (vmax <= tol && vmin < -1e-3) {
    voltsPerDiv = stepAtLeast(VOLTS_DIV_STEPS, -vmin / USABLE_DIVS);
    offsetDiv = -GROUND_DIV;
  } else if (vpp > 1e-3) {
    voltsPerDiv = stepAtLeast(VOLTS_DIV_STEPS, vpp / USABLE_DIVS);
    offsetDiv = -triggerLevel / voltsPerDiv;
  } else {
    voltsPerDiv = 1;
    offsetDiv = 0;
  }

  const timeDivMs =
    m.period && m.period > 0
      ? stepAtLeast(TIME_DIV_STEPS_MS, (m.period * 1000 * MIN_CYCLES_ON_SCREEN) / H_DIVS)
      : null;

  return { voltsPerDiv, offsetDiv: Math.round(offsetDiv * 10) / 10, timeDivMs, triggerLevel };
}

export type LevelEdge = 'rising' | 'falling' | 'either';

/** True when the step prev → cur crosses `level` in the chosen direction. */
export function crossesLevel(prev: number, cur: number, level: number, edge: LevelEdge): boolean {
  const up = prev < level && cur >= level;
  const down = prev > level && cur <= level;
  if (edge === 'rising') return up;
  if (edge === 'falling') return down;
  return up || down;
}

/** Times (same unit as `ts`) where the series crosses `level`, interpolated. */
export function findCrossings(
  ts: ArrayLike<number>,
  vs: ArrayLike<number>,
  len: number,
  level: number,
  edge: LevelEdge,
): number[] {
  const out: number[] = [];
  for (let i = 1; i < len; i++) {
    const p = vs[i - 1];
    const c = vs[i];
    if (!crossesLevel(p, c, level, edge)) continue;
    const a = c !== p ? (level - p) / (c - p) : 0;
    out.push(ts[i - 1] + a * (ts[i] - ts[i - 1]));
  }
  return out;
}

/**
 * Place the display window over a stored record so a trigger crossing sits
 * at `position` (0 = left edge, 1 = right edge). Uses the latest crossing
 * that still leaves a full window inside the record, so the steady state
 * is shown rather than the start-up transient. Returns the window's end.
 */
export function placeRecordWindow(
  crossings: readonly number[],
  recordEnd: number,
  windowLen: number,
  position: number,
): { windowEnd: number; triggerAt: number | null } {
  const post = (1 - position) * windowLen;
  for (let i = crossings.length - 1; i >= 0; i--) {
    if (crossings[i] + post <= recordEnd + 1e-12) {
      return { windowEnd: crossings[i] + post, triggerAt: crossings[i] };
    }
  }
  if (crossings.length > 0) {
    return { windowEnd: crossings[0] + post, triggerAt: crossings[0] };
  }
  return { windowEnd: recordEnd, triggerAt: null };
}

// ── Formatting ──────────────────────────────────────────────────────────────

function trim(n: number, digits: number): string {
  return Number(n.toPrecision(digits)).toString();
}

/** Format with an SI prefix, rounding first so 999.99 µ reads as 1 m. */
function withPrefix(
  x: number | null | undefined,
  unit: string,
  prefixes: Array<[number, string]>,
): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return '--';
  const r = Number(x.toPrecision(3));
  const a = Math.abs(r);
  if (a === 0) return `0 ${unit}`;
  for (const [scale, p] of prefixes) {
    if (a >= scale) return `${trim(r / scale, 3)} ${p}${unit}`;
  }
  const [scale, p] = prefixes[prefixes.length - 1];
  return `${trim(r / scale, 3)} ${p}${unit}`;
}

export function formatVolts(v: number | null | undefined): string {
  return withPrefix(v, 'V', [
    [1, ''],
    [1e-3, 'm'],
    [1e-6, 'µ'],
  ]);
}

export function formatSeconds(s: number | null | undefined): string {
  return withPrefix(s, 's', [
    [1, ''],
    [1e-3, 'm'],
    [1e-6, 'µ'],
    [1e-9, 'n'],
  ]);
}

export function formatHertz(hz: number | null | undefined): string {
  if (hz === null || hz === undefined || !Number.isFinite(hz) || hz <= 0) return '--';
  if (hz >= 1e6) return `${trim(hz / 1e6, 3)} MHz`;
  if (hz >= 1e3) return `${trim(hz / 1e3, 3)} kHz`;
  return `${trim(hz, 3)} Hz`;
}

export function formatTimeDiv(ms: number): string {
  return `${formatSeconds(ms / 1000)}/div`;
}

export function formatVoltsDiv(v: number): string {
  return `${formatVolts(v)}/div`;
}

// ── CSV export ──────────────────────────────────────────────────────────────

export interface CsvColumn {
  name: string;
  values: ArrayLike<number>;
}

function csvCell(text: string): string {
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csvNumber(v: number): string {
  return Number.isFinite(v) ? trim(v, 7) : '';
}

/**
 * Captured trace as CSV: a `time_s` column (seconds from the left edge of
 * the screen) followed by one voltage column per channel. Rows share the
 * time column, so every channel is resampled onto the same grid first.
 */
export function buildCsv(timeS: ArrayLike<number>, columns: CsvColumn[]): string {
  const lines = [['time_s', ...columns.map((c) => `${c.name} (V)`)].map(csvCell).join(',')];
  for (let i = 0; i < timeS.length; i++) {
    const row = [csvNumber(timeS[i])];
    for (const c of columns) row.push(i < c.values.length ? csvNumber(c.values[i]) : '');
    lines.push(row.join(','));
  }
  return `${lines.join('\n')}\n`;
}
