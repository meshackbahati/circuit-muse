/**
 * Canvas drawing and per-frame view maths for the oscilloscope panel.
 *
 * Channels can live on different clocks:
 *   - `mcu`    digital pins, stamped with simulated CPU time
 *   - `record` SPICE transient records, stamped with SPICE time
 *   - `roll`   SPICE operating-point voltages, stamped with wall time
 * Each clock gets its own window of the same length, so every trace shows
 * its newest (or triggered) data at the same time/div.
 */
import {
  getAnalogTrace,
  resolveTriggerChannelId,
  type OscChannel,
  type OscSample,
  type TriggerEdge,
  type TriggerMode,
  type CursorState,
} from '../../store/useOscilloscopeStore';
import {
  measureWaveform,
  removeDc,
  resampleUniform,
  type WaveformMeasurements,
} from '../../simulation/spice/waveformStats';
import {
  H_DIVS,
  V_DIVS,
  autoset,
  buildCsv,
  findCrossings,
  formatSeconds,
  formatTimeDiv,
  formatVolts,
  formatVoltsDiv,
  placeRecordWindow,
  type AutosetResult,
} from '../../utils/oscilloscopeMath';

export type Domain = 'mcu' | 'record' | 'roll';

export interface DomainWindow {
  start: number;
  end: number;
  /** Trigger time inside this clock, when the trigger lives here. */
  triggerAt: number | null;
}

/** The slice of store state the renderer needs. */
export interface ScopeState {
  running: boolean;
  timeDivMs: number;
  channels: OscChannel[];
  samples: Record<string, OscSample[]>;
  triggerMode: TriggerMode;
  triggerChannelId: string | null;
  triggerEdge: TriggerEdge;
  triggerLevel: number | null;
  triggerPosition: number;
  triggeredAtMs: number | null;
  triggerStatus: string;
  cursors: CursorState;
}

export interface ScopeView {
  windowMs: number;
  windows: Record<Domain, DomainWindow>;
  /** Level the trigger is using right now (volts), when analog. */
  triggerLevel: number | null;
}

export function channelDomain(ch: OscChannel): Domain | null {
  if (ch.kind === 'digital') return 'mcu';
  return getAnalogTrace(ch.id)?.domain ?? null;
}

function midOf(v: ArrayLike<number>, from: number, to: number): number {
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = from; i < to; i++) {
    if (v[i] < lo) lo = v[i];
    if (v[i] > hi) hi = v[i];
  }
  return Number.isFinite(lo) ? (lo + hi) / 2 : 0;
}

/** Work out each clock's visible window for this frame. */
export function computeView(s: ScopeState, nowMs: number): ScopeView {
  const windowMs = H_DIVS * s.timeDivMs;
  const trigId = resolveTriggerChannelId(s.triggerChannelId, s.channels);
  const trigCh = s.channels.find((c) => c.id === trigId) ?? null;
  const trigDomain = trigCh ? channelDomain(trigCh) : null;
  const latched = s.triggerMode !== 'auto' && s.triggeredAtMs !== null;
  const post = (1 - s.triggerPosition) * windowMs;

  // MCU clock: newest digital sample, or the latched trigger.
  let mcuEnd = 0;
  let mcuTrig: number | null = null;
  if (trigDomain === 'mcu' && latched) {
    mcuEnd = s.triggeredAtMs! + post;
    mcuTrig = s.triggeredAtMs;
  } else {
    for (const ch of s.channels) {
      const buf = s.samples[ch.id];
      if (ch.kind === 'digital' && buf && buf.length > 0)
        mcuEnd = Math.max(mcuEnd, buf[buf.length - 1].timeMs);
    }
  }
  mcuEnd = Math.max(mcuEnd, windowMs);

  // Roll clock: newest operating-point sample, or the latched trigger.
  let rollEnd = -Infinity;
  let rollTrig: number | null = null;
  if (trigDomain === 'roll' && latched) {
    rollEnd = s.triggeredAtMs! + post;
    rollTrig = s.triggeredAtMs;
  } else {
    for (const ch of s.channels) {
      const tr = ch.kind === 'analog' ? getAnalogTrace(ch.id) : undefined;
      if (tr && tr.domain === 'roll' && tr.length > 0)
        rollEnd = Math.max(rollEnd, tr.t[tr.length - 1]);
    }
    if (!Number.isFinite(rollEnd)) rollEnd = nowMs;
  }

  // Record clock: line the steady state up on a level crossing.
  let recordEnd = windowMs;
  let recordTrig: number | null = null;
  let level: number | null = null;
  const recCh =
    trigDomain === 'record'
      ? trigCh
      : (s.channels.find((c) => c.kind === 'analog' && getAnalogTrace(c.id)?.domain === 'record') ??
        null);
  const rec = recCh ? getAnalogTrace(recCh.id) : undefined;
  if (rec && rec.length > 1) {
    const last = rec.t[rec.length - 1];
    level = s.triggerLevel ?? midOf(rec.v, Math.floor(rec.length / 2), rec.length);
    const crossings = findCrossings(rec.t, rec.v, rec.length, level, s.triggerEdge);
    const placed = placeRecordWindow(crossings, last, windowMs, s.triggerPosition);
    // No clamp to t ≥ 0: a window longer than the record keeps the trigger
    // where the user put it and shows blank screen before the record.
    recordEnd = placed.windowEnd;
    recordTrig = placed.triggerAt;
  }
  if (trigDomain === 'roll' && trigCh) {
    const tr = getAnalogTrace(trigCh.id);
    level = s.triggerLevel ?? (tr ? midOf(tr.v, 0, tr.length) : null);
  }

  return {
    windowMs,
    triggerLevel: level,
    windows: {
      mcu: { start: mcuEnd - windowMs, end: mcuEnd, triggerAt: mcuTrig },
      roll: { start: rollEnd - windowMs, end: rollEnd, triggerAt: rollTrig },
      record: { start: recordEnd - windowMs, end: recordEnd, triggerAt: recordTrig },
    },
  };
}

/** A channel's raw (time ms, volts) series plus how to interpolate it. */
interface RawSeries {
  t: ArrayLike<number>;
  v: ArrayLike<number>;
  len: number;
  mode: 'linear' | 'hold';
}

/**
 * Digital buffers converted to volts, cached per buffer so a frame does not
 * re-allocate them; rebuilt only when the buffer gains an edge.
 */
const digitalCache = new WeakMap<
  OscSample[],
  { len: number; lastT: number; high: number; series: RawSeries }
>();

function rawSeries(ch: OscChannel, s: ScopeState): RawSeries | null {
  if (ch.kind === 'digital') {
    const buf = s.samples[ch.id];
    if (!buf || buf.length === 0) return null;
    const lastT = buf[buf.length - 1].timeMs;
    const hit = digitalCache.get(buf);
    if (hit && hit.len === buf.length && hit.lastT === lastT && hit.high === ch.logicHigh) {
      return hit.series;
    }
    const t = new Float64Array(buf.length);
    const v = new Float64Array(buf.length);
    for (let i = 0; i < buf.length; i++) {
      t[i] = buf[i].timeMs;
      v[i] = buf[i].state ? ch.logicHigh : 0;
    }
    const series: RawSeries = { t, v, len: buf.length, mode: 'hold' };
    digitalCache.set(buf, { len: buf.length, lastT, high: ch.logicHigh, series });
    return series;
  }
  const tr = getAnalogTrace(ch.id);
  if (!tr || tr.length === 0) return null;
  return { t: tr.t, v: tr.v, len: tr.length, mode: 'linear' };
}

export interface WindowSeries {
  values: Float64Array;
  /** Seconds between values. */
  dt: number;
  /** DC removed by AC coupling (0 for DC coupling). */
  dcRemoved: number;
}

/**
 * The channel's data inside its window on an even grid, with coupling
 * applied. Only the part of the window that holds data is used, so a scope
 * that just started does not count empty screen as 0 V.
 */
export function windowSeries(
  ch: OscChannel,
  s: ScopeState,
  view: ScopeView,
  count: number,
  fullWindow = false,
): WindowSeries | null {
  const raw = rawSeries(ch, s);
  const domain = channelDomain(ch);
  if (!raw || !domain) return null;
  const w = view.windows[domain];
  let t0 = w.start;
  let t1 = w.end;
  if (!fullWindow) {
    t0 = Math.max(t0, raw.t[0]);
    if (raw.mode === 'linear') t1 = Math.min(t1, raw.t[raw.len - 1]);
  }
  if (!(t1 > t0)) {
    const last = raw.v[raw.len - 1];
    return { values: Float64Array.of(last), dt: 0, dcRemoved: 0 };
  }
  let values = resampleUniform(raw.t, raw.v, raw.len, t0, t1, count, raw.mode);
  let dcRemoved = 0;
  if (ch.coupling === 'AC') {
    const before = values[0];
    values = removeDc(values);
    dcRemoved = before - values[0];
  }
  return { values, dt: (t1 - t0) / 1000 / Math.max(1, count - 1), dcRemoved };
}

export function measureChannel(
  ch: OscChannel,
  s: ScopeState,
  view: ScopeView,
): WaveformMeasurements | null {
  const series = windowSeries(ch, s, view, 1000);
  if (!series) return null;
  return measureWaveform(series.values, series.dt);
}

/**
 * Autoset measurements use more than the screen: a transient record's
 * second half (past the start-up transient), the last few seconds of a
 * rolling trace, or the whole digital buffer.
 */
export function autosetChannel(ch: OscChannel, s: ScopeState): AutosetResult | null {
  const raw = rawSeries(ch, s);
  if (!raw) return null;
  const end = raw.t[raw.len - 1];
  const tr = ch.kind === 'analog' ? getAnalogTrace(ch.id) : undefined;
  let start = raw.t[0];
  if (tr?.domain === 'record') start = raw.t[0] + (end - raw.t[0]) / 2;
  else if (tr?.domain === 'roll') start = Math.max(raw.t[0], end - 3000);
  if (!(end > start)) {
    const v = raw.v[raw.len - 1];
    return autoset({
      vmax: v,
      vmin: v,
      vpp: 0,
      vavg: v,
      vrms: Math.abs(v),
      frequency: null,
      period: null,
      duty: null,
    });
  }
  const n = 2048;
  let values = resampleUniform(raw.t, raw.v, raw.len, start, end, n, raw.mode);
  if (ch.coupling === 'AC') values = removeDc(values);
  return autoset(measureWaveform(values, (end - start) / 1000 / (n - 1)));
}

/** Captured screen as CSV: every visible channel on the same time grid. */
export function buildScopeCsv(s: ScopeState, view: ScopeView, points = 1000): string {
  const time = new Float64Array(points);
  for (let i = 0; i < points; i++) time[i] = ((i / (points - 1)) * view.windowMs) / 1000;
  const columns = s.channels
    .filter((c) => c.visible)
    .map((c, i) => {
      const series = windowSeries(c, s, view, points, true);
      return {
        name: `CH${s.channels.indexOf(c) + 1 || i + 1} ${c.label}`,
        values: series && series.values.length === points ? series.values : new Float64Array(0),
      };
    });
  return buildCsv(time, columns);
}

// ── Drawing ─────────────────────────────────────────────────────────────────

export const GUTTER_LEFT = 46;
export const GUTTER_BOTTOM = 30;
const PAD = 6;

export interface PlotRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function plotRect(width: number, height: number): PlotRect {
  return {
    x: GUTTER_LEFT,
    y: PAD,
    w: Math.max(10, width - GUTTER_LEFT - PAD),
    h: Math.max(10, height - PAD - GUTTER_BOTTOM),
  };
}

function lowerBound(t: ArrayLike<number>, len: number, x: number): number {
  let lo = 0;
  let hi = len;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (t[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function drawGrid(ctx: CanvasRenderingContext2D, r: PlotRect): void {
  ctx.fillStyle = '#071014';
  ctx.fillRect(r.x, r.y, r.w, r.h);
  const dx = r.w / H_DIVS;
  const dy = r.h / V_DIVS;
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(110, 160, 175, 0.18)';
  ctx.beginPath();
  for (let d = 0; d <= H_DIVS; d++) {
    const x = Math.round(r.x + d * dx) + 0.5;
    ctx.moveTo(x, r.y);
    ctx.lineTo(x, r.y + r.h);
  }
  for (let d = 0; d <= V_DIVS; d++) {
    const y = Math.round(r.y + d * dy) + 0.5;
    ctx.moveTo(r.x, y);
    ctx.lineTo(r.x + r.w, y);
  }
  ctx.stroke();
  // Centre axes with fifth-division ticks, like a bench scope graticule.
  ctx.strokeStyle = 'rgba(150, 200, 215, 0.35)';
  ctx.beginPath();
  const cx = Math.round(r.x + r.w / 2) + 0.5;
  const cy = Math.round(r.y + r.h / 2) + 0.5;
  ctx.moveTo(r.x, cy);
  ctx.lineTo(r.x + r.w, cy);
  ctx.moveTo(cx, r.y);
  ctx.lineTo(cx, r.y + r.h);
  for (let i = 0; i <= H_DIVS * 5; i++) {
    const x = Math.round(r.x + (i * dx) / 5) + 0.5;
    ctx.moveTo(x, cy - 3);
    ctx.lineTo(x, cy + 3);
  }
  for (let i = 0; i <= V_DIVS * 5; i++) {
    const y = Math.round(r.y + (i * dy) / 5) + 0.5;
    ctx.moveTo(cx - 3, y);
    ctx.lineTo(cx + 3, y);
  }
  ctx.stroke();
}

function voltsToY(v: number, ch: OscChannel, r: PlotRect): number {
  const dy = r.h / V_DIVS;
  return r.y + r.h / 2 - (v / ch.voltsPerDiv + ch.offsetDiv) * dy;
}

function drawTrace(
  ctx: CanvasRenderingContext2D,
  ch: OscChannel,
  s: ScopeState,
  view: ScopeView,
  r: PlotRect,
): void {
  const raw = rawSeries(ch, s);
  const domain = channelDomain(ch);
  if (!raw || !domain) return;
  const w = view.windows[domain];
  const span = w.end - w.start;
  const toX = (t: number) => r.x + ((t - w.start) / span) * r.w;
  let dc = 0;
  if (ch.coupling === 'AC') {
    const series = windowSeries(ch, s, view, 256);
    dc = series ? series.dcRemoved : 0;
  }
  const yOf = (v: number) => voltsToY(v - dc, ch, r);

  ctx.save();
  ctx.beginPath();
  ctx.rect(r.x, r.y, r.w, r.h);
  ctx.clip();
  ctx.strokeStyle = ch.color;
  ctx.lineWidth = 1.5;
  ctx.lineJoin = 'round';
  ctx.beginPath();

  const from = Math.max(0, lowerBound(raw.t, raw.len, w.start) - 1);
  const to = Math.min(raw.len, lowerBound(raw.t, raw.len, w.end) + 1);
  if (raw.len === 1 || to - from <= 0) {
    // One value (or none inside the window): a flat line at the last level.
    const idx = Math.max(0, Math.min(raw.len - 1, from));
    const y = yOf(raw.v[idx]);
    ctx.moveTo(r.x, y);
    ctx.lineTo(r.x + r.w, y);
    ctx.stroke();
    ctx.restore();
    return;
  }

  if (raw.mode === 'hold') {
    let y = yOf(raw.v[from]);
    ctx.moveTo(Math.max(r.x, toX(raw.t[from])), y);
    for (let i = from + 1; i < to; i++) {
      const x = toX(raw.t[i]);
      ctx.lineTo(x, y);
      y = yOf(raw.v[i]);
      ctx.lineTo(x, y);
    }
    // A logic level holds until the next edge (or the newest clock time).
    ctx.lineTo(r.x + r.w, y);
  } else {
    // Min/max per pixel column keeps long records cheap and spikes visible.
    let col = Number.NaN;
    let firstY = 0;
    let lastY = 0;
    let minY = 0;
    let maxY = 0;
    let started = false;
    const flush = () => {
      if (Number.isNaN(col)) return;
      if (!started) {
        ctx.moveTo(col, firstY);
        started = true;
      } else {
        ctx.lineTo(col, firstY);
      }
      if (minY !== maxY) {
        ctx.lineTo(col, minY);
        ctx.lineTo(col, maxY);
      }
      ctx.lineTo(col, lastY);
    };
    for (let i = from; i < to; i++) {
      const x = Math.round(toX(raw.t[i]));
      const y = yOf(raw.v[i]);
      if (x !== col) {
        flush();
        col = x;
        firstY = lastY = minY = maxY = y;
      } else {
        lastY = y;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    flush();
    // A rolling trace's newest value holds to the right edge.
    if (domain === 'roll') ctx.lineTo(r.x + r.w, lastY);
  }
  ctx.stroke();
  ctx.restore();
}

export interface DrawOptions {
  selectedId: string | null;
  statusText: string;
}

/** Draw the whole screen: graticule, traces, markers, labels, cursors. */
export function drawScope(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  s: ScopeState,
  view: ScopeView,
  opts: DrawOptions,
): void {
  const r = plotRect(width, height);
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#0b1215';
  ctx.fillRect(0, 0, width, height);
  drawGrid(ctx, r);
  const dx = r.w / H_DIVS;
  const dy = r.h / V_DIVS;
  ctx.font = '10px ui-monospace, Menlo, Consolas, monospace';
  ctx.textBaseline = 'middle';

  const visible = s.channels.filter((c) => c.visible);
  const selected = s.channels.find((c) => c.id === opts.selectedId) ?? visible[0] ?? null;

  // Volt labels for the selected channel down the left gutter.
  if (selected) {
    ctx.fillStyle = selected.color;
    ctx.textAlign = 'right';
    for (let d = 0; d <= V_DIVS; d += 2) {
      const divFromCentre = V_DIVS / 2 - d;
      const v = (divFromCentre - selected.offsetDiv) * selected.voltsPerDiv;
      ctx.fillText(
        formatVolts(Math.abs(v) < 1e-12 ? 0 : v).replace(' ', ''),
        r.x - 5,
        r.y + d * dy,
      );
    }
  }

  // Trigger time marker (any clock that holds the trigger).
  const trigId = resolveTriggerChannelId(s.triggerChannelId, s.channels);
  const trigCh = s.channels.find((c) => c.id === trigId) ?? null;
  const trigDomain = trigCh ? channelDomain(trigCh) : null;
  const trigWin = trigDomain ? view.windows[trigDomain] : null;
  let timeZero: number | null = null;
  if (
    trigWin &&
    trigWin.triggerAt !== null &&
    trigWin.triggerAt >= trigWin.start &&
    trigWin.triggerAt <= trigWin.end
  ) {
    timeZero = trigWin.triggerAt;
    const x = Math.round(r.x + ((trigWin.triggerAt - trigWin.start) / view.windowMs) * r.w) + 0.5;
    ctx.strokeStyle = 'rgba(255, 152, 0, 0.8)';
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(x, r.y);
    ctx.lineTo(x, r.y + r.h);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#ff9800';
    ctx.textAlign = 'left';
    ctx.fillText('T', x + 3, r.y + 7);
  }

  for (const ch of visible) drawTrace(ctx, ch, s, view, r);

  // Ground markers: a tab with the channel number where its 0 V sits.
  ctx.textAlign = 'center';
  // Reverse order so CH1's marker sits on top when markers overlap.
  [...visible].reverse().forEach((ch) => {
    const n = s.channels.indexOf(ch) + 1;
    const y = Math.max(r.y + 6, Math.min(r.y + r.h - 6, r.y + r.h / 2 - ch.offsetDiv * dy));
    ctx.fillStyle = ch.color;
    ctx.beginPath();
    ctx.moveTo(r.x, y - 6);
    ctx.lineTo(r.x + 10, y - 6);
    ctx.lineTo(r.x + 15, y);
    ctx.lineTo(r.x + 10, y + 6);
    ctx.lineTo(r.x, y + 6);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = '#071014';
    ctx.fillText(String(n), r.x + 6, y + 0.5);
  });

  // Trigger level arrow on the right edge for analog trigger channels.
  if (trigCh && trigCh.kind === 'analog' && trigCh.visible && view.triggerLevel !== null) {
    const y = voltsToY(view.triggerLevel, trigCh, r);
    if (y >= r.y && y <= r.y + r.h) {
      ctx.fillStyle = '#ff9800';
      ctx.beginPath();
      ctx.moveTo(r.x + r.w, y);
      ctx.lineTo(r.x + r.w - 8, y - 5);
      ctx.lineTo(r.x + r.w - 8, y + 5);
      ctx.closePath();
      ctx.fill();
    }
  }

  // Cursors.
  if (s.cursors.mode !== 'off') {
    ctx.strokeStyle = 'rgba(235, 240, 245, 0.85)';
    ctx.setLineDash([5, 4]);
    ctx.fillStyle = '#ebf0f5';
    ctx.textAlign = 'left';
    for (const [name, f] of [
      ['A', s.cursors.a],
      ['B', s.cursors.b],
    ] as const) {
      ctx.beginPath();
      if (s.cursors.mode === 'time') {
        const x = Math.round(r.x + f * r.w) + 0.5;
        ctx.moveTo(x, r.y);
        ctx.lineTo(x, r.y + r.h);
        ctx.stroke();
        ctx.fillText(name, x + 3, r.y + r.h - 8);
      } else {
        const y = Math.round(r.y + f * r.h) + 0.5;
        ctx.moveTo(r.x, y);
        ctx.lineTo(r.x + r.w, y);
        ctx.stroke();
        ctx.fillText(name, r.x + r.w - 12, y - 7);
      }
    }
    ctx.setLineDash([]);
  }

  // Time labels along the bottom, relative to the trigger when it is shown.
  ctx.fillStyle = '#8fa3ad';
  ctx.textAlign = 'center';
  const labelY = r.y + r.h + 8;
  // Label from the trigger only when it sits at the chosen trigger position;
  // otherwise the ticks would read odd values like "-84 ns".
  let zeroFrac = 0;
  if (timeZero !== null && trigWin) {
    const f = (timeZero - trigWin.start) / view.windowMs;
    if (Math.abs(f - s.triggerPosition) < 0.01) zeroFrac = s.triggerPosition;
  }
  for (let d = 0; d <= H_DIVS; d += 2) {
    const tMs = (d / H_DIVS - zeroFrac) * view.windowMs;
    const label = formatSeconds(Math.abs(tMs) < 1e-12 ? 0 : tMs / 1000).replace(' ', '');
    const x = r.x + d * dx;
    ctx.textAlign = d === 0 ? 'left' : d === H_DIVS ? 'right' : 'center';
    ctx.fillText(label, x, labelY);
  }

  // Scale line: per-channel V/div + coupling, time/div, status.
  const scaleY = height - 8;
  ctx.textAlign = 'left';
  let x = 4;
  for (const ch of visible) {
    const text = `${s.channels.indexOf(ch) + 1}: ${formatVoltsDiv(ch.voltsPerDiv)}${ch.coupling === 'AC' ? ' AC' : ''}`;
    ctx.fillStyle = ch.color;
    ctx.fillText(text, x, scaleY);
    x += ctx.measureText(text).width + 12;
  }
  ctx.fillStyle = '#d7e1e6';
  const tText = formatTimeDiv(s.timeDivMs);
  ctx.fillText(tText, x, scaleY);
  x += ctx.measureText(tText).width + 12;
  ctx.fillStyle = s.running ? '#58f27a' : '#ff6b6b';
  ctx.fillText(opts.statusText, x, scaleY);
}
