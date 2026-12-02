/**
 * Oscilloscope store.
 *
 * Two kinds of channel share one screen:
 *
 *   - digital: an MCU pin's HIGH/LOW transitions with timestamps derived
 *     from the CPU cycle counter (drawn as 0 V / logic-high volts).
 *   - analog: the voltage at any wired pin (or across a part) taken from
 *     the SPICE solution, so circuits without a microcontroller — cells,
 *     resistors, capacitors, signal generator — can be probed too.
 *
 * Analog samples live in fixed-size typed arrays outside React state
 * (see `getAnalogTrace`); the panel reads them from its animation loop.
 * Digital samples are mutated in place for the same reason: a fast PWM
 * pin must not trigger a React render per edge.
 *
 * Trigger model — matches a real digital storage scope:
 *
 *   - `auto`   free-running display; the window's right edge tracks the
 *              latest sample. Transient records still line up on a level
 *              crossing when one exists, so a sine stands still.
 *
 *   - `normal` window pins around each triggering edge: the trigger
 *              event lands at `triggerPosition * windowMs` from the
 *              left. The display holds until the next edge.
 *
 *   - `single` arms once: on the first triggering edge after arming the
 *              scope captures, then sets `running = false` so the trace
 *              freezes for inspection. "Single" re-arms.
 *
 * Digital edge detection compares the new sample's state with the previous
 * one on the trigger channel; analog channels trigger when the voltage
 * crosses `triggerLevel` (or the signal's mid level when that is null).
 */

import { create } from 'zustand';
import { readProbeTrace, type ProbePoint, type ProbeSolveView } from '../simulation/spice/probes';
import type { TimeWaveforms } from '../simulation/spice/types';
import { crossesLevel, findCrossings } from '../utils/oscilloscopeMath';

export const MAX_SAMPLES = 6_000;
/** Channels on screen at once. */
export const MAX_CHANNELS = 4;
/** Rolling analog buffer (DC / operating-point circuits). */
export const ANALOG_ROLL_CAPACITY = 4_096;
/** Longest transient record kept per channel; longer ones are decimated. */
export const ANALOG_RECORD_MAX = 8_192;

/** Classic four-channel scope colours: yellow, cyan, magenta, green. */
export const CHANNEL_COLORS = ['#ffd83d', '#3ddcff', '#ff5ccf', '#58f27a'];

export type ChannelKind = 'digital' | 'analog';
export type Coupling = 'DC' | 'AC';

export interface AnalogSource {
  plus: ProbePoint;
  /** Reference pin; null/undefined = ground. */
  minus?: ProbePoint | null;
}

export interface OscChannel {
  id: string;
  kind: ChannelKind;
  /** Board that owns a digital channel ('' for analog channels). */
  boardId: string;
  /** MCU pin for digital channels (-1 for analog channels). */
  pin: number;
  /** SPICE probe points for analog channels. */
  source?: AnalogSource;
  label: string;
  color: string;
  /** Voltage drawn for a HIGH digital level. */
  logicHigh: number;
  voltsPerDiv: number;
  /** Where 0 V sits, in divisions above the centre line. */
  offsetDiv: number;
  coupling: Coupling;
  visible: boolean;
}

export interface OscSample {
  /** Time in milliseconds from simulation start */
  timeMs: number;
  state: boolean;
}

export type TriggerMode = 'auto' | 'normal' | 'single';
export type TriggerEdge = 'rising' | 'falling' | 'either';
export type TriggerStatus = 'idle' | 'armed' | 'triggered' | 'captured';
export type CursorMode = 'off' | 'time' | 'volts';

export interface CursorState {
  mode: CursorMode;
  /** Positions as screen fractions 0..1 (x for time, y from top for volts). */
  a: number;
  b: number;
}

interface OscilloscopeState {
  /** Whether the panel is visible */
  open: boolean;
  /** Whether capture is active (pause/resume independently of simulation) */
  running: boolean;
  /** Milliseconds per horizontal division (10 divisions shown) */
  timeDivMs: number;
  /** Channels currently monitored */
  channels: OscChannel[];
  /** Digital sample buffers keyed by channel id (mutated in place). */
  samples: Record<string, OscSample[]>;

  // ── Trigger ───────────────────────────────────────────────────────────────
  triggerMode: TriggerMode;
  /** Channel that triggers the scope. `null` = first channel; reset on remove. */
  triggerChannelId: string | null;
  triggerEdge: TriggerEdge;
  /** Analog trigger threshold in volts; null = the signal's mid level. */
  triggerLevel: number | null;
  /**
   * Fraction (0..1) of the visible window where the trigger event lands.
   * 0   = trigger at the left edge (all post-trigger samples)
   * 0.5 = trigger at the centre (default, equal pre and post)
   * 1   = trigger at the right edge (all pre-trigger samples)
   */
  triggerPosition: number;
  /** Time of the most recently latched trigger in the trigger channel's own
   *  time base, or `null` when armed and waiting for an edge. */
  triggeredAtMs: number | null;
  /** Status surface for the UI badge. */
  triggerStatus: TriggerStatus;

  cursors: CursorState;

  // ── Actions ────────────────────────────────────────────────────────────────

  toggleOscilloscope: () => void;
  setCapturing: (running: boolean) => void;
  setTimeDivMs: (ms: number) => void;
  addChannel: (boardId: string, pin: number, pinLabel: string, logicHigh?: number) => void;
  /** Add an analog (SPICE) channel. Returns its id, or null when full/duplicate. */
  addAnalogChannel: (source: AnalogSource, label: string) => string | null;
  updateChannel: (id: string, patch: Partial<Omit<OscChannel, 'id' | 'kind'>>) => void;
  removeChannel: (id: string) => void;
  /** Push one sample; drops the oldest if the buffer is full */
  pushSample: (channelId: string, timeMs: number, state: boolean) => void;
  clearSamples: () => void;

  setTriggerMode: (mode: TriggerMode) => void;
  setTriggerChannel: (channelId: string | null) => void;
  setTriggerEdge: (edge: TriggerEdge) => void;
  setTriggerLevel: (level: number | null) => void;
  setTriggerPosition: (pos: number) => void;
  /** Reset the trigger (re-arm for single-shot, clear "triggered" status). */
  rearmTrigger: () => void;
  setCursors: (patch: Partial<CursorState>) => void;
}

/**
 * Test whether a new sample's state vs. the previous state constitutes a
 * triggering edge under the configured edge mode.  Exported so the
 * trigger logic can be unit-tested in isolation.
 */
export function matchesTriggerEdge(
  prevState: boolean,
  newState: boolean,
  edge: TriggerEdge,
): boolean {
  if (prevState === newState) return false;
  if (edge === 'either') return true;
  if (edge === 'rising' && !prevState && newState) return true;
  if (edge === 'falling' && prevState && !newState) return true;
  return false;
}

/**
 * Resolve the channel id the trigger should listen on.  If the user
 * hasn't explicitly picked one (or picked one that's since been removed),
 * fall back to the first channel — the most common single-channel case.
 */
export function resolveTriggerChannelId(
  triggerChannelId: string | null,
  channels: OscChannel[],
): string | null {
  if (triggerChannelId && channels.some((c) => c.id === triggerChannelId)) {
    return triggerChannelId;
  }
  return channels[0]?.id ?? null;
}

function nextColor(channels: OscChannel[]): string {
  const used = new Set(channels.map((c) => c.color));
  return (
    CHANNEL_COLORS.find((c) => !used.has(c)) ??
    CHANNEL_COLORS[channels.length % CHANNEL_COLORS.length]
  );
}

function pointKey(p: ProbePoint | null | undefined): string {
  return p ? `${p.componentId}:${p.pinName}` : 'gnd';
}

// ── Analog acquisition (outside React state) ─────────────────────────────────

/**
 * One analog channel's captured data. `t` is in milliseconds: SPICE time
 * for `record` traces, wall-clock time for `roll` traces.
 */
export interface AnalogTrace {
  domain: 'record' | 'roll';
  t: Float64Array;
  v: Float64Array;
  length: number;
}

const analogTraces = new Map<string, AnalogTrace>();
const recordSourceSeen = new Map<string, TimeWaveforms>();
const analogUnwired = new Set<string>();
/** Roll-mode single shot: keep capturing until the post-trigger half fills. */
let pendingFreezeAtMs: number | null = null;

export function getAnalogTrace(channelId: string): AnalogTrace | undefined {
  return analogTraces.get(channelId);
}

/** True when the channel's probe is not on a solved net. */
export function isAnalogUnwired(channelId: string): boolean {
  return analogUnwired.has(channelId);
}

function clearAnalogState(channelId?: string): void {
  if (channelId) {
    analogTraces.delete(channelId);
    recordSourceSeen.delete(channelId);
    analogUnwired.delete(channelId);
    return;
  }
  analogTraces.clear();
  recordSourceSeen.clear();
  analogUnwired.clear();
  pendingFreezeAtMs = null;
}

function makeRecordTrace(timeS: readonly number[], volts: readonly number[]): AnalogTrace {
  const n = Math.min(timeS.length, volts.length);
  const stride = Math.max(1, Math.ceil(n / ANALOG_RECORD_MAX));
  const len = Math.ceil(n / stride);
  const t = new Float64Array(len);
  const v = new Float64Array(len);
  for (let i = 0, j = 0; i < n && j < len; i += stride, j++) {
    t[j] = timeS[i] * 1000;
    v[j] = volts[i];
  }
  return { domain: 'record', t, v, length: len };
}

function pushRoll(
  channelId: string,
  nowMs: number,
  volts: number,
): { prev: number | null; trace: AnalogTrace } {
  let trace = analogTraces.get(channelId);
  if (!trace || trace.domain !== 'roll') {
    trace = {
      domain: 'roll',
      t: new Float64Array(ANALOG_ROLL_CAPACITY),
      v: new Float64Array(ANALOG_ROLL_CAPACITY),
      length: 0,
    };
    analogTraces.set(channelId, trace);
  }
  const prev = trace.length > 0 ? trace.v[trace.length - 1] : null;
  if (trace.length > 0 && nowMs <= trace.t[trace.length - 1]) {
    trace.v[trace.length - 1] = volts; // same instant: keep the newest value
    return { prev, trace };
  }
  if (trace.length >= ANALOG_ROLL_CAPACITY) {
    const drop = ANALOG_ROLL_CAPACITY >> 2;
    trace.t.copyWithin(0, drop, trace.length);
    trace.v.copyWithin(0, drop, trace.length);
    trace.length -= drop;
  }
  trace.t[trace.length] = nowMs;
  trace.v[trace.length] = volts;
  trace.length++;
  return { prev, trace };
}

function midLevel(v: ArrayLike<number>, len: number): number {
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < len; i++) {
    if (v[i] < lo) lo = v[i];
    if (v[i] > hi) hi = v[i];
  }
  return Number.isFinite(lo) ? (lo + hi) / 2 : 0;
}

/**
 * Sample every analog channel from a SPICE solution. Transient records
 * replace the channel's trace (one acquisition per solve); operating-point
 * voltages are appended to a rolling buffer stamped with `nowMs`. Applies
 * the trigger for analog trigger channels. Returns true when any trace
 * changed.
 */
export function acquireAnalog(solve: ProbeSolveView, nowMs: number): boolean {
  const store = useOscilloscopeStore;
  const s = store.getState();
  if (!s.running) return false;
  const analog = s.channels.filter((c) => c.kind === 'analog' && c.source);
  if (analog.length === 0) return false;

  const triggerId = resolveTriggerChannelId(s.triggerChannelId, s.channels);
  const windowMs = 10 * s.timeDivMs;
  const pendingRecords = new Map<string, AnalogTrace>();
  let changed = false;
  let rollTriggered = false;

  for (const ch of analog) {
    const trace = readProbeTrace(solve, ch.source!.plus, ch.source!.minus);
    if (!trace) {
      analogUnwired.add(ch.id);
      continue;
    }
    analogUnwired.delete(ch.id);
    if (trace.kind === 'record') {
      if (
        solve.timeWaveforms &&
        recordSourceSeen.get(ch.id) === solve.timeWaveforms &&
        analogTraces.has(ch.id)
      ) {
        continue;
      }
      pendingRecords.set(ch.id, makeRecordTrace(trace.timeS, trace.volts));
    } else {
      const { prev, trace: roll } = pushRoll(ch.id, nowMs, trace.volts);
      changed = true;
      if (ch.id === triggerId && s.triggerMode !== 'auto' && prev !== null) {
        const level = s.triggerLevel ?? midLevel(roll.v, roll.length);
        const armed =
          s.triggerMode === 'normal' ||
          (s.triggerStatus !== 'captured' && pendingFreezeAtMs === null);
        if (armed && crossesLevel(prev, trace.volts, level, s.triggerEdge)) rollTriggered = true;
      }
    }
  }

  // Record trigger: normal/single only accept an acquisition with an edge.
  if (pendingRecords.size > 0) {
    let accept = true;
    const trig = triggerId ? pendingRecords.get(triggerId) : undefined;
    if (trig && s.triggerMode !== 'auto') {
      const level = s.triggerLevel ?? midLevel(trig.v, trig.length);
      const hasEdge = findCrossings(trig.t, trig.v, trig.length, level, s.triggerEdge).length > 0;
      accept = hasEdge;
      if (hasEdge) {
        store.setState(
          s.triggerMode === 'single'
            ? { triggerStatus: 'captured', running: false }
            : { triggerStatus: 'triggered' },
        );
      } else if (s.triggerStatus !== 'armed') {
        store.setState({ triggerStatus: 'armed' });
      }
    }
    if (accept) {
      for (const [id, tr] of pendingRecords) {
        analogTraces.set(id, tr);
        if (solve.timeWaveforms) recordSourceSeen.set(id, solve.timeWaveforms);
      }
      changed = true;
    }
  }

  if (rollTriggered) {
    if (s.triggerMode === 'single') {
      pendingFreezeAtMs = nowMs + (1 - s.triggerPosition) * windowMs;
    }
    store.setState({ triggeredAtMs: nowMs, triggerStatus: 'triggered' });
  }
  if (pendingFreezeAtMs !== null && nowMs >= pendingFreezeAtMs) {
    pendingFreezeAtMs = null;
    store.setState({ running: false, triggerStatus: 'captured' });
  }
  return changed;
}

function armedStatus(mode: TriggerMode): TriggerStatus {
  return mode === 'auto' ? 'idle' : 'armed';
}

export const useOscilloscopeStore = create<OscilloscopeState>((set, get) => ({
  open: false,
  running: true,
  timeDivMs: 1,
  channels: [],
  samples: {},

  triggerMode: 'auto',
  triggerChannelId: null,
  triggerEdge: 'rising',
  triggerLevel: null,
  triggerPosition: 0.5,
  triggeredAtMs: null,
  triggerStatus: 'idle',

  cursors: { mode: 'off', a: 0.3, b: 0.7 },

  toggleOscilloscope: () => set((s) => ({ open: !s.open })),

  setCapturing: (running) => {
    pendingFreezeAtMs = null;
    set({ running });
  },

  setTimeDivMs: (ms) => set({ timeDivMs: ms }),

  addChannel: (boardId: string, pin: number, pinLabel: string, logicHigh = 5) => {
    const { channels } = get();
    // Deduplicate by (boardId, pin)
    if (channels.some((c) => c.kind === 'digital' && c.boardId === boardId && c.pin === pin))
      return;
    if (channels.length >= MAX_CHANNELS) return;

    const id = `osc-ch-${boardId}-${pin}`;
    const lane = channels.length;
    const channel: OscChannel = {
      id,
      kind: 'digital',
      boardId,
      pin,
      label: pinLabel,
      color: nextColor(channels),
      logicHigh,
      // One division per logic swing, each channel in its own lane so
      // several pins read like a logic analyser.
      voltsPerDiv: 5,
      offsetDiv: 2.5 - lane * 2,
      coupling: 'DC',
      visible: true,
    };
    set((s) => ({
      channels: [...s.channels, channel],
      samples: { ...s.samples, [id]: [] },
    }));
  },

  addAnalogChannel: (source, label) => {
    const { channels } = get();
    const id = `osc-an-${pointKey(source.plus)}-${pointKey(source.minus)}`;
    if (channels.some((c) => c.id === id)) return null;
    if (channels.length >= MAX_CHANNELS) return null;
    const channel: OscChannel = {
      id,
      kind: 'analog',
      boardId: '',
      pin: -1,
      source,
      label,
      color: nextColor(channels),
      logicHigh: 5,
      voltsPerDiv: 1,
      offsetDiv: -3,
      coupling: 'DC',
      visible: true,
    };
    clearAnalogState(id);
    set((s) => ({ channels: [...s.channels, channel] }));
    return id;
  },

  updateChannel: (id, patch) => {
    if (patch.source) clearAnalogState(id);
    set((s) => ({
      channels: s.channels.map((c) => (c.id === id ? { ...c, ...patch } : c)),
    }));
  },

  removeChannel: (id) => {
    clearAnalogState(id);
    set((s) => {
      const { [id]: _removed, ...rest } = s.samples;
      // If the removed channel was the trigger source, fall back to the
      // first remaining channel via the resolver — keeps the trigger
      // working without forcing the user to re-pick.
      const remainingChannels = s.channels.filter((c) => c.id !== id);
      const nextTriggerCh = s.triggerChannelId === id ? null : s.triggerChannelId;
      return {
        channels: remainingChannels,
        samples: rest,
        triggerChannelId: nextTriggerCh,
      };
    });
  },

  pushSample: (channelId, timeMs, state) => {
    const s = get();
    if (!s.running) return;

    const buf = s.samples[channelId];
    if (!buf) return;

    // Trigger detection happens BEFORE we mutate the buffer so we can
    // peek at the previous state on the trigger channel.  Auto mode
    // skips this entirely — the scope free-runs.
    let nextTriggeredAtMs = s.triggeredAtMs;
    let nextRunning: boolean = s.running;
    let nextStatus = s.triggerStatus;

    if (s.triggerMode !== 'auto') {
      const triggerChId = resolveTriggerChannelId(s.triggerChannelId, s.channels);
      if (triggerChId === channelId && buf.length > 0) {
        const prevState = buf[buf.length - 1].state;
        const single = s.triggerMode === 'single';
        // Single-shot: once we've captured (status === 'captured'),
        // ignore further edges until the user explicitly re-arms.
        const captureLocked = single && s.triggerStatus === 'captured';
        if (!captureLocked && matchesTriggerEdge(prevState, state, s.triggerEdge)) {
          nextTriggeredAtMs = timeMs;
          if (single) {
            nextRunning = false;
            nextStatus = 'captured';
          } else {
            nextStatus = 'triggered';
          }
        }
      }
    }

    // Mutate in place: the panel reads buffers from its animation loop, so
    // a fast pin must not cost a React update (and an array copy) per edge.
    if (buf.length >= MAX_SAMPLES) buf.shift();
    buf.push({ timeMs, state });

    if (
      nextTriggeredAtMs !== s.triggeredAtMs ||
      nextRunning !== s.running ||
      nextStatus !== s.triggerStatus
    ) {
      set({ triggeredAtMs: nextTriggeredAtMs, running: nextRunning, triggerStatus: nextStatus });
    }
  },

  clearSamples: () => {
    const { channels } = get();
    const fresh: Record<string, OscSample[]> = {};
    channels.forEach((c) => {
      if (c.kind === 'digital') fresh[c.id] = [];
    });
    clearAnalogState();
    set({
      samples: fresh,
      triggeredAtMs: null,
      // Clearing samples re-arms whatever mode we're in.
      triggerStatus: armedStatus(get().triggerMode),
    });
  },

  setTriggerMode: (mode) => {
    pendingFreezeAtMs = null;
    set((s) => ({
      triggerMode: mode,
      // Switching modes is implicitly a re-arm — drop any latched trigger
      // and set the status appropriate to the new mode.
      triggeredAtMs: null,
      triggerStatus: armedStatus(mode),
      // If switching to a capture mode while paused, resume capture so
      // the next edge can land.  The user can pause manually after if
      // they want.
      running: mode === 'auto' ? s.running : true,
    }));
  },

  setTriggerChannel: (channelId) => {
    pendingFreezeAtMs = null;
    set({
      triggerChannelId: channelId,
      triggeredAtMs: null,
      triggerStatus: armedStatus(get().triggerMode),
    });
  },

  setTriggerEdge: (edge) => {
    pendingFreezeAtMs = null;
    set({
      triggerEdge: edge,
      triggeredAtMs: null,
      triggerStatus: armedStatus(get().triggerMode),
    });
  },

  setTriggerLevel: (level) => {
    set({ triggerLevel: level === null || Number.isFinite(level) ? level : null });
  },

  setTriggerPosition: (pos) => {
    set({ triggerPosition: Math.max(0, Math.min(1, pos)) });
  },

  rearmTrigger: () => {
    pendingFreezeAtMs = null;
    // A fresh single shot must wait for a new transient record too.
    recordSourceSeen.clear();
    set((s) => ({
      triggeredAtMs: null,
      triggerStatus: armedStatus(s.triggerMode),
      running: true,
    }));
  },

  setCursors: (patch) => {
    set((s) => ({
      cursors: {
        ...s.cursors,
        ...patch,
        a: Math.max(0, Math.min(1, patch.a ?? s.cursors.a)),
        b: Math.max(0, Math.min(1, patch.b ?? s.cursors.b)),
      },
    }));
  },
}));
