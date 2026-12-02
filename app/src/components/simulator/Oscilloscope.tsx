/**
 * Oscilloscope panel.
 *
 * Probes any wired point of the circuit (voltage from the SPICE solution,
 * so circuits without a board work too) and any MCU pin (logic level),
 * up to four channels on one screen.
 *
 *  - "+ Probe" lists the circuit's points by part and pin ("LED1 anode"),
 *    the voltage across two-pin parts, and board pins.
 *  - Volts/div and time/div step 1-2-5; Auto set fits the signal.
 *  - Trigger: source, edge, level, mode (auto / normal / single).
 *  - Measurements, two cursors, CSV and PNG export.
 *
 * Rendering runs on one canvas from a throttled requestAnimationFrame
 * loop that reads sample buffers directly; React only renders when a
 * control changes, never per sample.
 */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ReactDOM from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  MAX_CHANNELS,
  acquireAnalog,
  getAnalogTrace,
  isAnalogUnwired,
  useOscilloscopeStore,
  type OscChannel,
  type TriggerEdge,
  type TriggerMode,
  type CursorMode,
} from '../../store/useOscilloscopeStore';
import { useSimulatorStore } from '../../store/useSimulatorStore';
import { useEditorStore } from '../../store/useEditorStore';
import { useElectricalStore } from '../../store/useElectricalStore';
import { channelHints, chooseChannelPin } from '../../utils/oscilloscopeChannelHints';
import {
  listAcrossTargets,
  listNetTargets,
  pickDefaultNet,
  type AcrossTarget,
  type NetTarget,
} from '../../utils/oscilloscopeNets';
import {
  TIME_DIV_STEPS_MS,
  VOLTS_DIV_STEPS,
  V_DIVS,
  formatHertz,
  formatSeconds,
  formatTimeDiv,
  formatVolts,
  formatVoltsDiv,
  stepKnob,
} from '../../utils/oscilloscopeMath';
import { BOARD_PIN_GROUPS } from '../../simulation/spice/boardPinGroups';
import { triggerDownload } from '../../utils/exportFormats';
import { boardDisplayName } from '../../types/board';
import type { BoardKind } from '../../types/board';
import {
  autosetChannel,
  buildScopeCsv,
  computeView,
  drawScope,
  measureChannel,
  plotRect,
  type ScopeView,
} from './oscilloscopeRender';
import './Oscilloscope.css';

/** Return the list of monitorable pins for a given board kind */
function getPinsForBoardKind(boardKind: BoardKind): { pin: number; label: string }[] {
  switch (boardKind) {
    case 'arduino-mega':
      return [
        ...Array.from({ length: 54 }, (_, i) => ({ pin: i, label: `D${i}` })),
        ...Array.from({ length: 16 }, (_, i) => ({ pin: 54 + i, label: `A${i}` })),
      ];
    case 'attiny85':
      return Array.from({ length: 6 }, (_, i) => ({ pin: i, label: `D${i}` }));
    case 'raspberry-pi-pico':
    case 'pi-pico-w':
      return Array.from({ length: 29 }, (_, i) => ({ pin: i, label: `GP${i}` }));
    case 'esp32':
    case 'esp32-devkit-c-v4':
    case 'esp32-cam':
    case 'wemos-lolin32-lite':
      return Array.from({ length: 40 }, (_, i) => ({ pin: i, label: `GPIO${i}` }));
    case 'esp32-s3':
    case 'xiao-esp32-s3':
    case 'arduino-nano-esp32':
      return Array.from({ length: 45 }, (_, i) => ({ pin: i, label: `GPIO${i}` }));
    case 'esp32-c3':
    case 'xiao-esp32-c3':
    case 'aitewinrobot-esp32c3-supermini':
      return Array.from({ length: 22 }, (_, i) => ({ pin: i, label: `GPIO${i}` }));
    case 'raspberry-pi-3':
    case 'raspberry-pi-4':
    case 'raspberry-pi-5':
      return Array.from({ length: 28 }, (_, i) => ({ pin: i, label: `GPIO${i}` }));
    default:
      // arduino-uno, arduino-nano
      return [
        ...Array.from({ length: 14 }, (_, i) => ({ pin: i, label: `D${i}` })),
        ...Array.from({ length: 6 }, (_, i) => ({ pin: 14 + i, label: `A${i}` })),
      ];
  }
}

function logicHighFor(boardKind: BoardKind): number {
  return (BOARD_PIN_GROUPS[boardKind] ?? BOARD_PIN_GROUPS.default).vcc;
}

/** Short label for a net: its first part/pin ("LED1 anode"). */
function shortNetLabel(label: string): string {
  return label.split(' · ')[0];
}

/** Probe points for the current circuit, from the latest solve. */
function useProbeTargets(): { nets: NetTarget[]; across: AcrossTarget[] } {
  const pinNetMap = useElectricalStore((s) => s.pinNetMap);
  const components = useSimulatorStore((s) => s.components);
  const boards = useSimulatorStore((s) => s.boards);
  return useMemo(() => {
    const boardList = boards.map((b) => ({ id: b.id, name: boardDisplayName(b) }));
    return {
      nets: listNetTargets(pinNetMap, components, boardList),
      across: listAcrossTargets(pinNetMap, components),
    };
  }, [pinNetMap, components, boards]);
}

/** Add the default digital channel for a board (sketch-aware). */
function addBoardDefaultChannel(boardId: string | null): void {
  const sim = useSimulatorStore.getState();
  const board = sim.boards.find((b) => b.id === boardId) ?? sim.boards[0];
  if (!board) return;
  const wired = new Set<string>();
  for (const wire of sim.wires) {
    if (wire.start.componentId === board.id) wired.add(wire.start.pinName);
    if (wire.end.componentId === board.id) wired.add(wire.end.pinName);
  }
  const pins = getPinsForBoardKind(board.boardKind);
  const editor = useEditorStore.getState();
  const group = editor.fileGroups[board.activeFileGroupId] ?? [];
  const files = group.length > 0 ? group : editor.files;
  const hints = channelHints(files.map((file) => file.content ?? '').join('\n'));
  const selectedPin = chooseChannelPin(
    pins.map((pin) => pin.pin),
    wired,
    hints.pins,
  );
  const choice = pins.find((pin) => pin.pin === selectedPin);
  const osc = useOscilloscopeStore.getState();
  if (choice) osc.addChannel(board.id, choice.pin, choice.label, logicHighFor(board.boardKind));
  if (hints.timeDivMs !== null) osc.setTimeDivMs(hints.timeDivMs);
}

// ── Probe picker ─────────────────────────────────────────────────────────────

interface ProbePickerProps {
  anchorRect: DOMRect;
  dropdownRef: React.RefObject<HTMLDivElement | null>;
  onClose: () => void;
  onAdded: (id: string | null) => void;
}

const ProbePicker: React.FC<ProbePickerProps> = ({ anchorRect, dropdownRef, onClose, onAdded }) => {
  const { nets, across } = useProbeTargets();
  const boards = useSimulatorStore((s) => s.boards);
  const activeBoardId = useSimulatorStore((s) => s.activeBoardId);
  const channels = useOscilloscopeStore((s) => s.channels);
  const [tab, setTab] = useState<'circuit' | 'board'>('circuit');
  const [selectedBoardId, setSelectedBoardId] = useState<string>(
    activeBoardId ?? boards[0]?.id ?? '',
  );
  const full = channels.length >= MAX_CHANNELS;

  const selectedBoard = boards.find((b) => b.id === selectedBoardId) ?? boards[0];
  const pins = selectedBoard ? getPinsForBoardKind(selectedBoard.boardKind) : [];
  const activePins = new Set(
    channels
      .filter((c) => c.kind === 'digital' && c.boardId === selectedBoard?.id)
      .map((c) => c.pin),
  );

  const top = Math.max(8, anchorRect.bottom + 4);
  const style: React.CSSProperties = {
    position: 'fixed',
    left: Math.min(anchorRect.left, window.innerWidth - 300),
    // Open downward when there is room, otherwise upward from the button.
    ...(top + 260 < window.innerHeight
      ? { top }
      : { bottom: window.innerHeight - anchorRect.top + 4 }),
    zIndex: 9999,
  };

  const addNet = (t: NetTarget) => {
    onAdded(
      useOscilloscopeStore.getState().addAnalogChannel({ plus: t.point }, shortNetLabel(t.label)),
    );
    onClose();
  };
  const addAcross = (t: AcrossTarget) => {
    onAdded(
      useOscilloscopeStore.getState().addAnalogChannel({ plus: t.plus, minus: t.minus }, t.label),
    );
    onClose();
  };

  return ReactDOM.createPortal(
    <div
      ref={dropdownRef}
      className="osc-picker"
      style={style}
      role="dialog"
      aria-label="Add a probe"
    >
      <div className="osc-picker-tabs" role="tablist">
        <button
          role="tab"
          aria-selected={tab === 'circuit'}
          className={`osc-picker-tab${tab === 'circuit' ? ' active' : ''}`}
          onClick={() => setTab('circuit')}
        >
          Circuit voltage
        </button>
        {boards.length > 0 && (
          <button
            role="tab"
            aria-selected={tab === 'board'}
            className={`osc-picker-tab${tab === 'board' ? ' active' : ''}`}
            onClick={() => setTab('board')}
          >
            Board pin
          </button>
        )}
      </div>
      {full && (
        <div className="osc-picker-note">
          All {MAX_CHANNELS} channels are in use. Remove one first.
        </div>
      )}

      {tab === 'circuit' ? (
        <div className="osc-picker-list">
          {nets.filter((t) => t.net !== '0').length === 0 && (
            <div className="osc-picker-note">
              Wire up a circuit and it will appear here. Every connected point can be probed.
            </div>
          )}
          {nets
            .filter((t) => t.net !== '0')
            .map((t) => (
              <button
                key={`n-${t.net}`}
                className="osc-picker-item"
                disabled={full}
                onClick={() => addNet(t)}
                title={`Voltage at ${t.label}, measured from ground`}
              >
                {t.label}
              </button>
            ))}
          {across.length > 0 && <div className="osc-picker-heading">Voltage across a part</div>}
          {across.map((t) => (
            <button
              key={`x-${t.componentId}`}
              className="osc-picker-item"
              disabled={full}
              onClick={() => addAcross(t)}
              title={`${t.label}: ${t.plus.pinName} minus ${t.minus.pinName}`}
            >
              {t.label}
            </button>
          ))}
        </div>
      ) : (
        <>
          {boards.length > 1 && (
            <div className="osc-picker-board-tabs">
              {boards.map((b) => (
                <button
                  key={b.id}
                  className={`osc-picker-board-tab${b.id === selectedBoard?.id ? ' active' : ''}`}
                  onClick={() => setSelectedBoardId(b.id)}
                >
                  {boardDisplayName(b)}
                </button>
              ))}
            </div>
          )}
          <div className="osc-picker-pins">
            {pins.map(({ pin, label }) => {
              const added = activePins.has(pin);
              return (
                <button
                  key={pin}
                  className={`osc-pin-btn${added ? ' osc-pin-btn-active' : ''}`}
                  disabled={added || full}
                  onClick={() => {
                    if (!selectedBoard) return;
                    useOscilloscopeStore
                      .getState()
                      .addChannel(
                        selectedBoard.id,
                        pin,
                        label,
                        logicHighFor(selectedBoard.boardKind),
                      );
                    onAdded(`osc-ch-${selectedBoard.id}-${pin}`);
                    onClose();
                  }}
                  title={added ? 'Already added' : `Monitor ${label}`}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </>
      )}
    </div>,
    document.body,
  );
};

// ── Channel card ─────────────────────────────────────────────────────────────

const MEASURE_KEYS: Array<[string, string]> = [
  ['vpp', 'Vpp'],
  ['vavg', 'Avg'],
  ['vrms', 'RMS'],
  ['vmax', 'Max'],
  ['vmin', 'Min'],
  ['freq', 'Freq'],
  ['period', 'Per'],
  ['duty', 'Duty'],
];

interface ChannelCardProps {
  channel: OscChannel;
  index: number;
  selected: boolean;
  onSelect: () => void;
  registerMeasure: (id: string, el: HTMLDivElement | null) => void;
  nets: NetTarget[];
  across: AcrossTarget[];
}

const ChannelCard: React.FC<ChannelCardProps> = ({
  channel: ch,
  index,
  selected,
  onSelect,
  registerMeasure,
  nets,
  across,
}) => {
  const { t } = useTranslation();
  const update = useOscilloscopeStore((s) => s.updateChannel);
  const remove = useOscilloscopeStore((s) => s.removeChannel);
  const pinNetMap = useElectricalStore((s) => s.pinNetMap);

  // Current probe as a select value: "n|<net>" or "x|<componentId>".
  let sourceValue = '';
  if (ch.kind === 'analog' && ch.source) {
    const { plus, minus } = ch.source;
    if (minus) {
      const hit = across.find(
        (a) =>
          a.plus.componentId === plus.componentId &&
          a.plus.pinName === plus.pinName &&
          a.minus.componentId === minus.componentId &&
          a.minus.pinName === minus.pinName,
      );
      sourceValue = hit ? `x|${hit.componentId}` : '';
    } else {
      const net = pinNetMap.get(`${plus.componentId}:${plus.pinName}`);
      sourceValue = net ? `n|${net}` : '';
    }
  }

  const onSource = (value: string) => {
    const [kind, key] = value.split('|');
    if (kind === 'n') {
      const target = nets.find((n) => n.net === key);
      if (target)
        update(ch.id, { source: { plus: target.point }, label: shortNetLabel(target.label) });
    } else if (kind === 'x') {
      const target = across.find((a) => a.componentId === key);
      if (target)
        update(ch.id, { source: { plus: target.plus, minus: target.minus }, label: target.label });
    }
  };

  return (
    <div
      className={`osc-card${selected ? ' is-selected' : ''}${ch.visible ? '' : ' is-hidden'}`}
      style={{ '--ch-color': ch.color } as React.CSSProperties}
      onClick={onSelect}
    >
      <div className="osc-card-top">
        <button
          className="osc-card-chip"
          onClick={(e) => {
            e.stopPropagation();
            update(ch.id, { visible: !ch.visible });
          }}
          title={ch.visible ? 'Hide this trace' : 'Show this trace'}
          aria-pressed={ch.visible}
        >
          {index + 1}
        </button>
        <span className="osc-card-name" title={ch.label}>
          {ch.label}
        </span>
        <button
          className="osc-card-remove"
          onClick={(e) => {
            e.stopPropagation();
            remove(ch.id);
          }}
          title={t('editor.oscilloscope.removeChannel', { label: ch.label })}
          aria-label={t('editor.oscilloscope.removeChannel', { label: ch.label })}
        >
          ×
        </button>
      </div>

      {ch.kind === 'analog' && (
        <select
          className="osc-select osc-card-source"
          value={sourceValue}
          onChange={(e) => onSource(e.target.value)}
          onClick={(e) => e.stopPropagation()}
          title="Probe point"
        >
          {sourceValue === '' && <option value="">{ch.label} (not wired)</option>}
          {nets
            .filter((n) => n.net !== '0')
            .map((n) => (
              <option key={n.net} value={`n|${n.net}`}>
                {n.label}
              </option>
            ))}
          {across.map((a) => (
            <option key={a.componentId} value={`x|${a.componentId}`}>
              {a.label}
            </option>
          ))}
        </select>
      )}

      <div className="osc-card-row" onClick={(e) => e.stopPropagation()}>
        <div className="osc-knob" title="Volts per division">
          <button
            onClick={() =>
              update(ch.id, { voltsPerDiv: stepKnob(VOLTS_DIV_STEPS, ch.voltsPerDiv, -1) })
            }
            aria-label="Fewer volts per division"
          >
            −
          </button>
          <span>{formatVoltsDiv(ch.voltsPerDiv)}</span>
          <button
            onClick={() =>
              update(ch.id, { voltsPerDiv: stepKnob(VOLTS_DIV_STEPS, ch.voltsPerDiv, 1) })
            }
            aria-label="More volts per division"
          >
            +
          </button>
        </div>
        <div className="osc-knob osc-knob-small" title="Vertical position">
          <button
            onClick={() => update(ch.id, { offsetDiv: Math.max(-V_DIVS, ch.offsetDiv - 0.5) })}
            aria-label="Move trace down"
          >
            ▾
          </button>
          <button
            onClick={() => update(ch.id, { offsetDiv: Math.min(V_DIVS, ch.offsetDiv + 0.5) })}
            aria-label="Move trace up"
          >
            ▴
          </button>
        </div>
        <button
          className={`osc-toggle${ch.coupling === 'AC' ? ' is-on' : ''}`}
          onClick={() => update(ch.id, { coupling: ch.coupling === 'AC' ? 'DC' : 'AC' })}
          title={
            ch.coupling === 'AC'
              ? 'AC coupling: the DC level is removed'
              : 'DC coupling: shows the full voltage'
          }
        >
          {ch.coupling}
        </button>
      </div>

      <div className="osc-measure" ref={(el) => registerMeasure(ch.id, el)}>
        {MEASURE_KEYS.map(([k, label]) => (
          <span key={k} className="osc-measure-cell">
            <span className="osc-measure-label">{label}</span>
            <span className="osc-measure-value" data-k={k}>
              --
            </span>
          </span>
        ))}
        <span className="osc-measure-note" data-k="note" />
      </div>
    </div>
  );
};

// ── Main component ─────────────────────────────────────────────────────────

export const Oscilloscope: React.FC = () => {
  const { t } = useTranslation();
  const channels = useOscilloscopeStore((s) => s.channels);
  const running = useOscilloscopeStore((s) => s.running);
  const timeDivMs = useOscilloscopeStore((s) => s.timeDivMs);
  const triggerMode = useOscilloscopeStore((s) => s.triggerMode);
  const triggerChannelId = useOscilloscopeStore((s) => s.triggerChannelId);
  const triggerEdge = useOscilloscopeStore((s) => s.triggerEdge);
  const triggerLevel = useOscilloscopeStore((s) => s.triggerLevel);
  const triggerStatus = useOscilloscopeStore((s) => s.triggerStatus);
  const cursorMode = useOscilloscopeStore((s) => s.cursors.mode);
  const boardsCount = useSimulatorStore((s) => s.boards.length);
  const activeBoardId = useSimulatorStore((s) => s.activeBoardId);
  const pinNetMapSize = useElectricalStore((s) => s.pinNetMap.size);
  const { nets, across } = useProbeTargets();

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showPicker, setShowPicker] = useState(false);
  const [pickerAnchor, setPickerAnchor] = useState<DOMRect | null>(null);
  const [expanded, setExpanded] = useState(false);
  const addBtnRef = useRef<HTMLButtonElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const screenRef = useRef<HTMLDivElement>(null);
  const cursorReadoutRef = useRef<HTMLDivElement>(null);
  const measureEls = useRef(new Map<string, HTMLDivElement>());
  const viewRef = useRef<ScopeView | null>(null);
  const dirtyRef = useRef(true);
  const selectedRef = useRef<string | null>(null);
  const pendingAutosetRef = useRef<string | null>(null);
  const defaultChannelAdded = useRef(false);

  const hasScreen = channels.length > 0;
  const effectiveSelected = channels.some((c) => c.id === selectedId)
    ? selectedId
    : (channels[0]?.id ?? null);
  selectedRef.current = effectiveSelected;

  const registerMeasure = useCallback((id: string, el: HTMLDivElement | null) => {
    if (el) measureEls.current.set(id, el);
    else measureEls.current.delete(id);
  }, []);

  // First channel: a sketch-aware pin when a board exists, otherwise the
  // most active point of the circuit (signal generator output, cell +).
  useEffect(() => {
    if (defaultChannelAdded.current || channels.length > 0) return;
    if (boardsCount > 0) {
      defaultChannelAdded.current = true;
      addBoardDefaultChannel(activeBoardId);
      return;
    }
    if (pinNetMapSize === 0) return; // wait for the first solve
    defaultChannelAdded.current = true;
    const el = useElectricalStore.getState();
    const target = pickDefaultNet(nets, el.nodeVoltages, el.timeWaveforms?.nodes);
    if (!target) return;
    const id = useOscilloscopeStore
      .getState()
      .addAnalogChannel({ plus: target.point }, shortNetLabel(target.label));
    pendingAutosetRef.current = id;
  }, [boardsCount, activeBoardId, channels.length, pinNetMapSize, nets]);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [expanded]);

  // Close the picker on an outside click.
  useEffect(() => {
    if (!showPicker) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!addBtnRef.current?.contains(target) && !dropdownRef.current?.contains(target)) {
        setShowPicker(false);
        setPickerAnchor(null);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showPicker]);

  const runAutoset = useCallback((onlyId?: string) => {
    const store = useOscilloscopeStore.getState();
    let timeDiv: number | null = null;
    let hasRoll = false;
    const trigId = store.triggerChannelId ?? store.channels[0]?.id;
    for (const ch of store.channels) {
      if (onlyId && ch.id !== onlyId) continue;
      if (!ch.visible) continue;
      const res = autosetChannel(ch, store);
      if (!res) continue;
      if (ch.kind === 'analog' && getAnalogTrace(ch.id)?.domain === 'roll') hasRoll = true;
      if (ch.kind === 'analog') {
        store.updateChannel(ch.id, { voltsPerDiv: res.voltsPerDiv, offsetDiv: res.offsetDiv });
      }
      if (res.timeDivMs !== null && (timeDiv === null || ch.id === trigId)) timeDiv = res.timeDivMs;
    }
    if (timeDiv !== null) store.setTimeDivMs(timeDiv);
    // DC only: a 2 s rolling window, unless other channels own the time base.
    else if (hasRoll && (!onlyId || store.channels.length === 1)) store.setTimeDivMs(200);
    // Mid-level trigger follows the signal as it changes.
    store.setTriggerLevel(null);
    dirtyRef.current = true;
  }, []);

  // ── Animation loop: acquire, draw, update readouts ─────────────────────
  useEffect(() => {
    let raf = 0;
    let lastDraw = 0;
    let lastReadout = 0;
    const markDirty = () => {
      dirtyRef.current = true;
    };
    const unsubOsc = useOscilloscopeStore.subscribe(markDirty);
    // Capture every published solve (MCU edges re-solve between frames).
    const unsubEl = useElectricalStore.subscribe((st) => {
      if (acquireAnalog(st, performance.now())) dirtyRef.current = true;
    });

    const frame = (ts: number) => {
      raf = requestAnimationFrame(frame);
      if (ts - lastDraw < 50) return; // ~20 fps is plenty for a scope
      lastDraw = ts;
      const s = useOscilloscopeStore.getState();
      const now = performance.now();
      if (s.running && acquireAnalog(useElectricalStore.getState(), now)) dirtyRef.current = true;

      const pending = pendingAutosetRef.current;
      if (pending && getAnalogTrace(pending)) {
        pendingAutosetRef.current = null;
        runAutoset(pending);
      }

      const hasDigital = s.channels.some((c) => c.kind === 'digital');
      const live =
        s.running &&
        (s.channels.some((c) => c.kind === 'analog' && getAnalogTrace(c.id)?.domain === 'roll') ||
          (hasDigital && useSimulatorStore.getState().boards.some((b) => b.running)));
      const canvas = canvasRef.current;
      if (!canvas || (!dirtyRef.current && !live)) return;
      dirtyRef.current = false;

      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const dpr = window.devicePixelRatio || 1;
      const width = canvas.width / dpr;
      const height = canvas.height / dpr;
      const view = computeView(s, now);
      viewRef.current = view;
      const status = !s.running
        ? s.triggerStatus === 'captured'
          ? 'STOP · captured'
          : 'STOP'
        : s.triggerMode === 'auto'
          ? 'RUN'
          : s.triggerStatus === 'triggered'
            ? "RUN · Trig'd"
            : 'RUN · Armed';
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawScope(ctx, width, height, s, view, {
        selectedId: selectedRef.current,
        statusText: status,
      });

      if (ts - lastReadout > 250) {
        lastReadout = ts;
        updateReadouts(s, view);
      }
    };

    const updateReadouts = (
      s: ReturnType<typeof useOscilloscopeStore.getState>,
      view: ScopeView,
    ) => {
      for (const ch of s.channels) {
        const el = measureEls.current.get(ch.id);
        if (!el) continue;
        const m = measureChannel(ch, s, view);
        const set = (k: string, text: string) => {
          const cell = el.querySelector<HTMLElement>(`[data-k="${k}"]`);
          if (cell && cell.textContent !== text) cell.textContent = text;
        };
        set('vpp', formatVolts(m?.vpp));
        set('vavg', formatVolts(m?.vavg));
        set('vrms', formatVolts(m?.vrms));
        set('vmax', formatVolts(m?.vmax));
        set('vmin', formatVolts(m?.vmin));
        set('freq', formatHertz(m?.frequency));
        set('period', formatSeconds(m?.period));
        set('duty', m?.duty != null ? `${(m.duty * 100).toFixed(1)}%` : '--');
        set(
          'note',
          ch.kind === 'analog' && isAnalogUnwired(ch.id)
            ? 'Probe is not on a solved net. Wire it into the circuit.'
            : !m
              ? ch.kind === 'digital'
                ? 'Waiting for the sketch to drive this pin.'
                : 'Waiting for the circuit to solve.'
              : '',
        );
      }
      const out = cursorReadoutRef.current;
      if (out) out.textContent = cursorText(s, view, selectedRef.current);
    };

    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      unsubOsc();
      unsubEl();
    };
  }, [runAutoset]);

  // Keep the canvas backing store matched to its box (and the DPR).
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const wrap = screenRef.current;
    if (!canvas || !wrap) return;
    const resize = () => {
      const { width, height } = wrap.getBoundingClientRect();
      if (width === 0 || height === 0) return;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      dirtyRef.current = true;
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(wrap);
    return () => observer.disconnect();
  }, [hasScreen]);

  useEffect(() => {
    dirtyRef.current = true;
  }, [effectiveSelected]);

  // ── Cursor dragging and wheel zoom on the screen ───────────────────────
  const dragRef = useRef<'a' | 'b' | null>(null);
  const cursorFrac = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current!;
    const box = canvas.getBoundingClientRect();
    const r = plotRect(box.width, box.height);
    const mode = useOscilloscopeStore.getState().cursors.mode;
    return mode === 'time' ? (e.clientX - box.left - r.x) / r.w : (e.clientY - box.top - r.y) / r.h;
  };
  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const { cursors, setCursors } = useOscilloscopeStore.getState();
    if (cursors.mode === 'off') return;
    const f = cursorFrac(e);
    const which = Math.abs(f - cursors.a) <= Math.abs(f - cursors.b) ? 'a' : 'b';
    dragRef.current = which;
    setCursors({ [which]: f });
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!dragRef.current) return;
    useOscilloscopeStore.getState().setCursors({ [dragRef.current]: cursorFrac(e) });
  };
  const onPointerUp = () => {
    dragRef.current = null;
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    // Wheel = time/div, Shift+wheel = selected channel volts/div.
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const dir = e.deltaY > 0 ? 1 : -1;
      const s = useOscilloscopeStore.getState();
      if (e.shiftKey) {
        const ch = s.channels.find((c) => c.id === selectedRef.current);
        if (ch)
          s.updateChannel(ch.id, { voltsPerDiv: stepKnob(VOLTS_DIV_STEPS, ch.voltsPerDiv, dir) });
      } else {
        s.setTimeDivMs(stepKnob(TIME_DIV_STEPS_MS, s.timeDivMs, dir));
      }
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [hasScreen]);

  // ── Export ─────────────────────────────────────────────────────────────
  const exportCsv = () => {
    const s = useOscilloscopeStore.getState();
    const view = viewRef.current ?? computeView(s, performance.now());
    triggerDownload(new Blob([buildScopeCsv(s, view)], { type: 'text/csv' }), 'scope-capture.csv');
  };
  const exportPng = () => {
    canvasRef.current?.toBlob((blob) => {
      if (blob) triggerDownload(blob, 'scope-screen.png');
    }, 'image/png');
  };

  const togglePicker = () => {
    if (showPicker) {
      setShowPicker(false);
      setPickerAnchor(null);
    } else {
      setPickerAnchor(addBtnRef.current?.getBoundingClientRect() ?? null);
      setShowPicker(true);
    }
  };

  const store = useOscilloscopeStore.getState();
  const trigCh = channels.find((c) => c.id === (triggerChannelId ?? channels[0]?.id));
  const levelStep = trigCh ? trigCh.voltsPerDiv / 5 : 0.1;

  const statusLabel =
    triggerStatus === 'triggered' ? "Trig'd" : triggerStatus === 'captured' ? 'Captured' : 'Armed';

  return (
    <>
      {expanded && (
        <div className="osc-backdrop" onClick={() => setExpanded(false)} aria-hidden="true" />
      )}
      <div className={`osc-container${expanded ? ' osc-container-expanded' : ''}`}>
        <div className="osc-header">
          <span className="osc-title">
            <span className={`osc-live-dot${running ? ' is-live' : ''}`} />
            {t('editor.oscilloscope.title')}
          </span>

          <button
            ref={addBtnRef}
            className="osc-btn"
            onClick={togglePicker}
            title="Probe a point in the circuit or a board pin"
            aria-expanded={showPicker}
          >
            + Probe
          </button>
          {showPicker && pickerAnchor && (
            <ProbePicker
              anchorRect={pickerAnchor}
              dropdownRef={dropdownRef}
              onClose={() => {
                setShowPicker(false);
                setPickerAnchor(null);
              }}
              onAdded={(id) => {
                if (id) {
                  setSelectedId(id);
                  pendingAutosetRef.current = id;
                }
              }}
            />
          )}

          <button
            className={`osc-btn osc-run${running ? ' is-running' : ' is-stopped'}`}
            onClick={() => store.setCapturing(!running)}
            title={running ? 'Freeze the screen' : 'Resume capture'}
          >
            {running ? 'Stop' : 'Run'}
          </button>
          <button
            className={`osc-btn${triggerMode === 'single' ? ' osc-btn-active' : ''}`}
            onClick={() =>
              triggerMode === 'single' ? store.rearmTrigger() : store.setTriggerMode('single')
            }
            title="Capture one triggered sweep, then stop"
          >
            Single
          </button>
          <button
            className="osc-btn"
            onClick={() => runAutoset()}
            title="Fit every trace and pick a time base"
          >
            Auto set
          </button>

          <span className="osc-sep" />

          <div className="osc-knob" title="Time per division (mouse wheel on the screen)">
            <button
              onClick={() => store.setTimeDivMs(stepKnob(TIME_DIV_STEPS_MS, timeDivMs, -1))}
              aria-label="Faster time base"
            >
              −
            </button>
            <span>{formatTimeDiv(timeDivMs)}</span>
            <button
              onClick={() => store.setTimeDivMs(stepKnob(TIME_DIV_STEPS_MS, timeDivMs, 1))}
              aria-label="Slower time base"
            >
              +
            </button>
          </div>

          <span className="osc-sep" />

          <span className="osc-group" role="group" aria-label="Trigger">
            <span className="osc-label">Trig</span>
            <select
              className="osc-select"
              value={triggerChannelId ?? channels[0]?.id ?? ''}
              onChange={(e) => store.setTriggerChannel(e.target.value || null)}
              title="Trigger source"
              disabled={channels.length === 0}
            >
              {channels.map((c, i) => (
                <option key={c.id} value={c.id}>
                  CH{i + 1}
                </option>
              ))}
            </select>
            <select
              className="osc-select"
              value={triggerEdge}
              onChange={(e) => store.setTriggerEdge(e.target.value as TriggerEdge)}
              title="Trigger edge"
            >
              <option value="rising">↑ Rise</option>
              <option value="falling">↓ Fall</option>
              <option value="either">⇅ Both</option>
            </select>
            <select
              className="osc-select"
              value={triggerMode}
              onChange={(e) => store.setTriggerMode(e.target.value as TriggerMode)}
              title="Trigger mode"
            >
              <option value="auto">Auto</option>
              <option value="normal">Normal</option>
              <option value="single">Single</option>
            </select>
            {trigCh?.kind === 'analog' && (
              <div className="osc-knob" title="Trigger level">
                <button
                  onClick={() =>
                    store.setTriggerLevel(
                      (triggerLevel ?? viewRef.current?.triggerLevel ?? 0) - levelStep,
                    )
                  }
                  aria-label="Lower trigger level"
                >
                  −
                </button>
                <span>{triggerLevel === null ? 'Lvl 50%' : formatVolts(triggerLevel)}</span>
                <button
                  onClick={() =>
                    store.setTriggerLevel(
                      (triggerLevel ?? viewRef.current?.triggerLevel ?? 0) + levelStep,
                    )
                  }
                  aria-label="Raise trigger level"
                >
                  +
                </button>
              </div>
            )}
            {trigCh?.kind === 'analog' && triggerLevel !== null && (
              <button
                className="osc-btn"
                onClick={() => store.setTriggerLevel(null)}
                title="Trigger at the signal's mid level"
              >
                50%
              </button>
            )}
            {triggerMode !== 'auto' && (
              <span className={`osc-trigger-status osc-trigger-status-${triggerStatus}`}>
                {statusLabel}
              </span>
            )}
          </span>

          <span className="osc-sep" />

          <select
            className="osc-select"
            value={cursorMode}
            onChange={(e) => store.setCursors({ mode: e.target.value as CursorMode })}
            title="Cursors: drag them on the screen"
          >
            <option value="off">Cursors off</option>
            <option value="time">Time cursors</option>
            <option value="volts">Volt cursors</option>
          </select>

          <span className="osc-header-end">
            <button
              className="osc-btn"
              onClick={exportCsv}
              disabled={channels.length === 0}
              title="Save the trace on screen as CSV"
            >
              CSV
            </button>
            <button
              className="osc-btn"
              onClick={exportPng}
              disabled={channels.length === 0}
              title="Save the screen as a PNG image"
            >
              PNG
            </button>
            <button
              className="osc-btn osc-btn-danger"
              onClick={store.clearSamples}
              title={t('editor.oscilloscope.clearTitle')}
            >
              {t('editor.oscilloscope.clear')}
            </button>
            <button
              className="osc-btn"
              onClick={() => setExpanded((v) => !v)}
              title={
                expanded ? 'Return the scope to the panel' : 'Expand the scope to a large display'
              }
            >
              {expanded ? 'Collapse' : 'Expand'}
            </button>
          </span>
        </div>

        {channels.length === 0 ? (
          <div className="osc-empty">
            <span>{t('editor.oscilloscope.noChannels')}</span>
            <span className="osc-empty-hint">
              Use + Probe to watch any point of your circuit. Batteries, resistors, capacitors and
              the signal generator all work without a board.
            </span>
            {boardsCount > 0 && (
              <button
                className="osc-btn"
                onClick={() => addBoardDefaultChannel(activeBoardId)}
                type="button"
              >
                Monitor the active board
              </button>
            )}
          </div>
        ) : (
          <div className="osc-body">
            <div className="osc-screen-col">
              <div ref={screenRef} className="osc-screen">
                <canvas
                  ref={canvasRef}
                  className={`osc-canvas${cursorMode !== 'off' ? ' has-cursors' : ''}`}
                  onPointerDown={onPointerDown}
                  onPointerMove={onPointerMove}
                  onPointerUp={onPointerUp}
                  onPointerCancel={onPointerUp}
                  aria-label="Oscilloscope screen"
                  role="img"
                />
              </div>
              {cursorMode !== 'off' && (
                <div ref={cursorReadoutRef} className="osc-cursor-readout" aria-live="polite" />
              )}
            </div>
            <div className="osc-side">
              {channels.map((ch, i) => (
                <ChannelCard
                  key={ch.id}
                  channel={ch}
                  index={i}
                  selected={ch.id === effectiveSelected}
                  onSelect={() => setSelectedId(ch.id)}
                  registerMeasure={registerMeasure}
                  nets={nets}
                  across={across}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    </>
  );
};

/** Cursor readout: Δt and 1/Δt, or both levels and ΔV on the selected channel. */
function cursorText(
  s: ReturnType<typeof useOscilloscopeStore.getState>,
  view: ScopeView,
  selectedId: string | null,
): string {
  const { mode, a, b } = s.cursors;
  if (mode === 'time') {
    const dt = (Math.abs(b - a) * view.windowMs) / 1000;
    return `A ${formatSeconds((a * view.windowMs) / 1000)}   B ${formatSeconds((b * view.windowMs) / 1000)}   Δt ${formatSeconds(dt)}   1/Δt ${formatHertz(dt > 0 ? 1 / dt : null)}`;
  }
  if (mode === 'volts') {
    const ch = s.channels.find((c) => c.id === selectedId) ?? s.channels[0];
    if (!ch) return '';
    const volts = (f: number) => ((0.5 - f) * V_DIVS - ch.offsetDiv) * ch.voltsPerDiv;
    const va = volts(a);
    const vb = volts(b);
    const n = s.channels.indexOf(ch) + 1;
    return `CH${n}   A ${formatVolts(va)}   B ${formatVolts(vb)}   ΔV ${formatVolts(Math.abs(va - vb))}`;
  }
  return '';
}
