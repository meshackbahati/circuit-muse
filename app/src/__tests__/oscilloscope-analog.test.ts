/**
 * Analog oscilloscope channels: a probe bound to a SPICE net in a circuit
 * with no microcontroller, readable net names, transient records vs
 * rolling DC capture, and the analog trigger modes.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  acquireAnalog,
  getAnalogTrace,
  isAnalogUnwired,
  useOscilloscopeStore,
  MAX_CHANNELS,
} from '../store/useOscilloscopeStore';
import { readProbeTrace, type ProbeSolveView } from '../simulation/spice/probes';
import { listAcrossTargets, listNetTargets, pickDefaultNet } from '../utils/oscilloscopeNets';
import {
  buildScopeCsv,
  computeView,
  measureChannel,
} from '../components/simulator/oscilloscopeRender';
import type { ComponentForSpice } from '../simulation/spice/types';
import type { Wire } from '../types/wire';

const initialState = useOscilloscopeStore.getState();

beforeEach(() => {
  useOscilloscopeStore.setState({
    ...initialState,
    channels: [],
    samples: {},
    running: true,
    timeDivMs: 1,
    triggerMode: 'auto',
    triggerChannelId: null,
    triggerEdge: 'rising',
    triggerLevel: null,
    triggerPosition: 0.5,
    triggeredAtMs: null,
    triggerStatus: 'idle',
  });
  useOscilloscopeStore.getState().clearSamples();
});

const w = (id: string, a: [string, string], b: [string, string]): Wire =>
  ({
    id,
    start: { componentId: a[0], pinName: a[1] },
    end: { componentId: b[0], pinName: b[1] },
  }) as Wire;

describe('analog probe on a board-free RC circuit (SPICE .tran)', () => {
  it(
    'binds to the capacitor net, reads a 1 kHz record, and measures it',
    { timeout: 30_000 },
    async () => {
      const { solveInput } = await import('./helpers/solveInput');
      // Signal generator (1 kHz square, 0..5 V) → R1 1k → C1 10n → GND. τ = 10 µs.
      const components: ComponentForSpice[] = [
        {
          id: 'sg1',
          metadataId: 'signal-generator',
          properties: { waveform: 'square', frequency: 1000, amplitude: 2.5, offset: 2.5 },
        },
        { id: 'r1', metadataId: 'resistor', properties: { value: '1k' } },
        { id: 'c1', metadataId: 'capacitor', properties: { value: '10n' } },
      ];
      const wires = [
        w('w1', ['sg1', 'SIG'], ['r1', '1']),
        w('w2', ['r1', '2'], ['c1', '1']),
        w('w3', ['c1', '2'], ['sg1', 'GND']),
      ];
      const solve = await solveInput({
        components,
        wires,
        boards: [],
        analysis: { kind: 'tran', step: '5e-6', stop: '5e-3' },
      });
      expect(solve.timeWaveforms).toBeDefined();

      // Readable names for the student.
      const nets = listNetTargets(solve.pinNetMap, components);
      const labels = nets.map((n) => n.label);
      expect(labels).toContain('GEN1 output · R1 pin 1');
      expect(labels.some((l) => l.startsWith('R1 pin 2') || l.startsWith('C1 pin 1'))).toBe(true);
      expect(labels[0].startsWith('Ground (0 V)')).toBe(true);
      const across = listAcrossTargets(solve.pinNetMap, components).map((a) => a.label);
      expect(across).toEqual(expect.arrayContaining(['Across R1', 'Across C1']));

      // Default probe: the net that moves the most (generator output).
      const def = pickDefaultNet(nets, solve.nodeVoltages, solve.timeWaveforms!.nodes);
      expect(def?.label.startsWith('GEN1 output')).toBe(true);

      // Raw probe read: a record, 0..5 V.
      const trace = readProbeTrace(solve, { componentId: 'c1', pinName: '1' });
      expect(trace?.kind).toBe('record');

      // Through the store: channel bound to C1 pin 1.
      const store = useOscilloscopeStore.getState();
      const id = store.addAnalogChannel({ plus: { componentId: 'c1', pinName: '1' } }, 'C1 pin 1')!;
      expect(acquireAnalog(solve, 0)).toBe(true);
      const tr = getAnalogTrace(id)!;
      expect(tr.domain).toBe('record');
      expect(tr.length).toBeGreaterThan(100);
      expect(tr.t[tr.length - 1]).toBeCloseTo(5, 1); // ms

      // Same solve again: nothing new to acquire.
      expect(acquireAnalog(solve, 10)).toBe(false);

      useOscilloscopeStore.getState().setTimeDivMs(0.5);
      const s = useOscilloscopeStore.getState();
      const view = computeView(s, 0);
      const m = measureChannel(s.channels[0], s, view)!;
      expect(m.vmax).toBeGreaterThan(4.8);
      expect(m.vmin).toBeLessThan(0.2);
      expect(m.frequency!).toBeGreaterThan(950);
      expect(m.frequency!).toBeLessThan(1050);
      expect(m.duty!).toBeGreaterThan(0.4);
      expect(m.duty!).toBeLessThan(0.6);

      // Voltage across R1 (differential) swings both ways.
      const acrossId = store.addAnalogChannel(
        { plus: { componentId: 'r1', pinName: '1' }, minus: { componentId: 'r1', pinName: '2' } },
        'Across R1',
      )!;
      acquireAnalog({ ...solve, timeWaveforms: { ...solve.timeWaveforms! } }, 20);
      const ar = getAnalogTrace(acrossId)!;
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = 0; i < ar.length; i++) {
        lo = Math.min(lo, ar.v[i]);
        hi = Math.max(hi, ar.v[i]);
      }
      expect(hi).toBeGreaterThan(2);
      expect(lo).toBeLessThan(-2);

      // CSV of the screen: header + 1000 rows.
      const csv = buildScopeCsv(
        useOscilloscopeStore.getState(),
        computeView(useOscilloscopeStore.getState(), 0),
      );
      const lines = csv.trimEnd().split('\n');
      expect(lines[0]).toBe('time_s,CH1 C1 pin 1 (V),CH2 Across R1 (V)');
      expect(lines).toHaveLength(1001);
    },
  );
});

describe('analog probe on a battery circuit (SPICE .op)', () => {
  it(
    'rolls the DC voltage of a divider powered by a 9 V battery',
    { timeout: 30_000 },
    async () => {
      const { solveInput } = await import('./helpers/solveInput');
      const components: ComponentForSpice[] = [
        { id: 'bat1', metadataId: 'battery-9v', properties: {} },
        { id: 'r1', metadataId: 'resistor', properties: { value: '10k' } },
        { id: 'r2', metadataId: 'resistor', properties: { value: '10k' } },
      ];
      const wires = [
        w('w1', ['bat1', '+'], ['r1', '1']),
        w('w2', ['r1', '2'], ['r2', '1']),
        w('w3', ['r2', '2'], ['bat1', '−']),
      ];
      // Battery minus is not a GND-named pin, so reference the probe to it.
      const solve = await solveInput({ components, wires, boards: [], analysis: { kind: 'op' } });
      const store = useOscilloscopeStore.getState();
      const id = store.addAnalogChannel(
        { plus: { componentId: 'r1', pinName: '2' }, minus: { componentId: 'bat1', pinName: '−' } },
        'R1 pin 2',
      )!;
      acquireAnalog(solve, 1000);
      acquireAnalog(solve, 1050);
      acquireAnalog(solve, 1100);
      const tr = getAnalogTrace(id)!;
      expect(tr.domain).toBe('roll');
      expect(tr.length).toBe(3);
      expect(tr.v[2]).toBeCloseTo(4.5, 1); // 9 V halved (battery ESR is tiny next to 20k)
      const s = useOscilloscopeStore.getState();
      const m = measureChannel(s.channels[0], s, computeView(s, 1100))!;
      expect(m.vavg).toBeCloseTo(4.5, 1);
      expect(m.frequency).toBeNull();
    },
  );
});

describe('analog channel bookkeeping', () => {
  const dcSolve = (v: number): ProbeSolveView => ({
    nodeVoltages: { n0: v },
    pinNetMap: new Map([
      ['bat1:+', 'n0'],
      ['bat1:GND', '0'],
    ]),
  });

  it('flags an unwired probe instead of inventing a value', () => {
    const id = useOscilloscopeStore
      .getState()
      .addAnalogChannel({ plus: { componentId: 'r9', pinName: '1' } }, 'R9 pin 1')!;
    acquireAnalog(dcSolve(9), 0);
    expect(isAnalogUnwired(id)).toBe(true);
    expect(getAnalogTrace(id)).toBeUndefined();
  });

  it('caps channels at four with distinct colours and no duplicates', () => {
    const s = useOscilloscopeStore.getState();
    const plus = (pin: string) => ({ plus: { componentId: 'r1', pinName: pin } });
    expect(s.addAnalogChannel(plus('1'), 'a')).not.toBeNull();
    expect(s.addAnalogChannel(plus('1'), 'dup')).toBeNull();
    s.addAnalogChannel(plus('2'), 'b');
    s.addChannel('uno', 13, 'D13');
    s.addAnalogChannel(plus('3'), 'c');
    expect(s.addAnalogChannel(plus('4'), 'e')).toBeNull();
    const chans = useOscilloscopeStore.getState().channels;
    expect(chans).toHaveLength(MAX_CHANNELS);
    expect(new Set(chans.map((c) => c.color)).size).toBe(MAX_CHANNELS);
  });

  it('Run/Stop freezes analog acquisition', () => {
    const id = useOscilloscopeStore
      .getState()
      .addAnalogChannel({ plus: { componentId: 'bat1', pinName: '+' } }, 'BAT1 +')!;
    acquireAnalog(dcSolve(9), 0);
    useOscilloscopeStore.getState().setCapturing(false);
    acquireAnalog(dcSolve(5), 50);
    expect(getAnalogTrace(id)!.length).toBe(1);
    useOscilloscopeStore.getState().setCapturing(true);
    acquireAnalog(dcSolve(5), 100);
    expect(getAnalogTrace(id)!.length).toBe(2);
  });
});

describe('analog trigger modes', () => {
  const pinNetMap = new Map([
    ['gen:SIG', 'n0'],
    ['gen:GND', '0'],
  ]);
  /** A transient record of a 1 kHz square, optionally flat (no edges). */
  const record = (flat = false): ProbeSolveView => {
    const time = Array.from({ length: 401 }, (_, i) => i * 1e-5); // 4 ms
    const v = time.map((t) => (flat ? 1 : (t * 1000) % 1 < 0.5 ? 5 : 0));
    return {
      nodeVoltages: { n0: v[v.length - 1] },
      pinNetMap,
      timeWaveforms: { time, nodes: new Map([['n0', v]]), branches: new Map() },
    };
  };
  const rollSolve = (v: number): ProbeSolveView => ({ nodeVoltages: { n0: v }, pinNetMap });

  const addGen = () =>
    useOscilloscopeStore
      .getState()
      .addAnalogChannel({ plus: { componentId: 'gen', pinName: 'SIG' } }, 'GEN1 output')!;

  it('auto mode accepts every record and lines the window up on an edge', () => {
    const id = addGen();
    acquireAnalog(record(true), 0);
    expect(getAnalogTrace(id)!.v[10]).toBe(1);
    acquireAnalog(record(), 0);
    expect(getAnalogTrace(id)!.v[10]).toBe(5);
    const s = useOscilloscopeStore.getState();
    const view = computeView(s, 0);
    expect(view.windows.record.triggerAt).not.toBeNull();
    // Trigger sits at the centre of a 10 ms window? No: 1 ms/div → 10 ms > 4 ms record.
    useOscilloscopeStore.getState().setTimeDivMs(0.2);
    const v2 = computeView(useOscilloscopeStore.getState(), 0);
    expect(v2.windows.record.end).toBeLessThanOrEqual(4 + 1e-9);
    expect(v2.windows.record.triggerAt! - v2.windows.record.start).toBeCloseTo(1, 6);
  });

  it('normal mode holds the last triggered record when a new one has no edge', () => {
    const id = addGen();
    useOscilloscopeStore.getState().setTriggerMode('normal');
    acquireAnalog(record(), 0);
    expect(useOscilloscopeStore.getState().triggerStatus).toBe('triggered');
    acquireAnalog(record(true), 0);
    expect(getAnalogTrace(id)!.v[10]).toBe(5); // held
    expect(useOscilloscopeStore.getState().triggerStatus).toBe('armed');
  });

  it('single mode on a record captures once and stops', () => {
    addGen();
    useOscilloscopeStore.getState().setTriggerMode('single');
    acquireAnalog(record(true), 0);
    expect(useOscilloscopeStore.getState().running).toBe(true);
    acquireAnalog(record(), 0);
    expect(useOscilloscopeStore.getState().running).toBe(false);
    expect(useOscilloscopeStore.getState().triggerStatus).toBe('captured');
  });

  it('single mode on a rolling trace fills the post-trigger half, then stops', () => {
    const id = addGen();
    const s = useOscilloscopeStore.getState();
    s.setTimeDivMs(10); // 100 ms window, trigger at centre → 50 ms after the edge
    s.setTriggerLevel(2.5);
    s.setTriggerMode('single');
    acquireAnalog(rollSolve(0), 0);
    acquireAnalog(rollSolve(5), 10); // rising through 2.5 V
    expect(useOscilloscopeStore.getState().triggeredAtMs).toBe(10);
    expect(useOscilloscopeStore.getState().running).toBe(true);
    acquireAnalog(rollSolve(0), 40); // a second edge must not re-trigger
    expect(useOscilloscopeStore.getState().triggeredAtMs).toBe(10);
    acquireAnalog(rollSolve(5), 61);
    expect(useOscilloscopeStore.getState().running).toBe(false);
    expect(useOscilloscopeStore.getState().triggerStatus).toBe('captured');
    acquireAnalog(rollSolve(1), 70);
    expect(getAnalogTrace(id)!.length).toBe(4);
  });

  it('falling edge with a level only fires on the way down', () => {
    addGen();
    const s = useOscilloscopeStore.getState();
    s.setTriggerLevel(2.5);
    s.setTriggerEdge('falling');
    s.setTriggerMode('normal');
    acquireAnalog(rollSolve(0), 0);
    acquireAnalog(rollSolve(5), 10);
    expect(useOscilloscopeStore.getState().triggeredAtMs).toBeNull();
    acquireAnalog(rollSolve(0), 20);
    expect(useOscilloscopeStore.getState().triggeredAtMs).toBe(20);
  });
});

describe('digital channels on the same screen', () => {
  it('measure a 500 Hz, 3.3 V pin as volts', () => {
    const s = useOscilloscopeStore.getState();
    s.addChannel('pico', 2, 'GP2', 3.3);
    const id = useOscilloscopeStore.getState().channels[0].id;
    for (let i = 0; i <= 20; i++) s.pushSample(id, i, i % 2 === 1); // 1 ms high, 1 ms low
    const st = useOscilloscopeStore.getState();
    expect(st.samples[id]).toHaveLength(21);
    const m = measureChannel(st.channels[0], st, computeView(st, 0))!;
    expect(m.vmax).toBeCloseTo(3.3, 6);
    expect(m.vmin).toBe(0);
    expect(Math.abs(m.frequency! - 500)).toBeLessThan(2.5); // 0.5 % grid quantisation
    expect(m.duty!).toBeCloseTo(0.5, 1);
  });
});
