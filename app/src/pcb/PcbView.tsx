/**
 * PCB view: lay the circuit out on a board, route it, check it, and export
 * Gerbers / KiCad / a home-etching print. Plain SVG in millimetres.
 *
 * The layout (placement, tracks) lives in the PCB store and is saved with
 * the project; it follows circuit edits (new parts are dropped into free
 * space, removed parts disappear, nothing else moves).
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, CircleDot, Download, MousePointer2, RotateCw, ShieldAlert, ShieldCheck, Spline, Trash2, Wand2, X } from 'lucide-react';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { buildSchematicNetlist } from '../schematic/netlist';
import { schematicInputFrom, schematicSignature } from '../schematic/fromStore';
import { buildDesign, fitBoard, syncLayout } from './design';
import { connectivity } from './connectivity';
import { runDrc, type DrcIssue } from './drc';
import { clearRouting, deleteItem, hitTest, movePart, newId, rotatePart, type Hit } from './edit';
import { partSilk, refPosition } from './gerber';
import { r4, snap, snap45 } from './geometry';
import { usePcbStore } from './store';
import type { CopperLayer, PcbDesign, PcbLayout, PlacedPad, Pt } from './types';
import './PcbView.css';

interface Props {
  onClose: () => void;
}

type Tool = 'select' | 'route' | 'via';

interface RouteDraft {
  net: string;
  layer: CopperLayer;
  width: number;
  pts: Pt[];
}

interface ViewBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

const WIDTHS = [0.3, 0.4, 0.5, 0.8, 1, 1.5];
const UNDO_LIMIT = 40;

export default function PcbView({ onClose }: Props) {
  const boards = useSimulatorStore((s) => s.boards);
  const components = useSimulatorStore((s) => s.components);
  const wires = useSimulatorStore((s) => s.wires);
  const projectName = useWorkspaceStore((s) => s.projectName || 'circuit-muse-project');
  const stored = usePcbStore((s) => s.layout);
  const setStored = usePcbStore((s) => s.setLayout);

  const signature = useMemo(() => schematicSignature(boards, components, wires), [boards, components, wires]);
  const netlist = useMemo(
    () => buildSchematicNetlist(schematicInputFrom(boards, components, wires)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [signature],
  );

  // Forward annotation: bring the saved layout in line with the circuit.
  const layout = useMemo(() => syncLayout(netlist, stored), [netlist, stored]);
  useEffect(() => {
    // Save only a real change: an equal layout in a new object must not
    // trigger another render (that is how the view looped before).
    if (layout !== stored && JSON.stringify(layout) !== JSON.stringify(stored)) setStored(layout);
  }, [layout, stored, setStored]);

  const undo = useRef<PcbLayout[]>([]);
  const commit = useCallback(
    (next: PcbLayout) => {
      undo.current.push(layout);
      if (undo.current.length > UNDO_LIMIT) undo.current.shift();
      setStored(next.board.auto ? fitBoard(netlist, next) : next);
    },
    [layout, netlist, setStored],
  );
  const undoLast = useCallback(() => {
    const prev = undo.current.pop();
    if (prev) setStored(prev);
  }, [setStored]);

  const [tool, setTool] = useState<Tool>('select');
  const [layer, setLayer] = useState<CopperLayer>('F');
  const [selected, setSelected] = useState<Hit | null>(null);
  const [route, setRoute] = useState<RouteDraft | null>(null);
  const [cursor, setCursor] = useState<Pt | null>(null);
  const [drag, setDrag] = useState<{ id: string; dx: number; dy: number; x: number; y: number } | null>(null);
  const [drcOpen, setDrcOpen] = useState(false);
  const [issue, setIssue] = useState<DrcIssue | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [routeOpen, setRouteOpen] = useState(false);
  const [toner, setToner] = useState(false);

  // While dragging, draw the part at the pointer (the store is updated on drop).
  const shown = useMemo(() => (drag ? movePart(layout, drag.id, drag.x, drag.y) : layout), [layout, drag]);
  const design = useMemo(() => buildDesign(netlist, shown), [netlist, shown]);
  const conn = useMemo(() => connectivity(design), [design]);
  const drc = useMemo(() => (drcOpen ? runDrc(design) : null), [drcOpen, design]);

  const empty = design.parts.length === 0;
  const s = layout.settings;
  const powerNets = useMemo(() => new Set(design.nets.filter((n) => n.power).map((n) => n.name)), [design.nets]);
  const highlightNet = route?.net ?? (selected && selected.kind !== 'part' ? selected.net : null);

  // ── Actions ─────────────────────────────────────────────────────────────

  const flash = (text: string) => setMessage(text);

  const finishRoute = useCallback(
    (draft: RouteDraft, end?: Pt) => {
      const pts = end ? [...draft.pts, end] : draft.pts;
      const clean = pts.filter((p, i) => i === 0 || p[0] !== pts[i - 1][0] || p[1] !== pts[i - 1][1]);
      if (clean.length >= 2) {
        commit({
          ...layout,
          traces: [...layout.traces, { id: newId('t'), net: draft.net, layer: draft.layer, width: draft.width, pts: clean }],
        });
      }
      setRoute(null);
    },
    [commit, layout],
  );

  const placeViaAndSwitch = useCallback(() => {
    if (!route) return;
    const at = route.pts[route.pts.length - 1];
    const other: CopperLayer = route.layer === 'F' ? 'B' : 'F';
    const traces = route.pts.length >= 2 ? [...layout.traces, { id: newId('t'), net: route.net, layer: route.layer, width: route.width, pts: route.pts }] : layout.traces;
    commit({ ...layout, traces, vias: [...layout.vias, { id: newId('v'), net: route.net, x: at[0], y: at[1], size: s.viaSize, drill: s.viaDrill }] });
    setRoute({ ...route, layer: other, pts: [at] });
    setLayer(other);
  }, [route, layout, commit, s.viaSize, s.viaDrill]);

  const rotateSelected = useCallback(() => {
    if (selected?.kind !== 'part') return;
    const part = design.parts.find((p) => p.sourceId === selected.sourceId);
    commit(rotatePart(layout, selected.sourceId, part?.footprint, layout.settings.grid * 2));
  }, [selected, layout, commit, design.parts]);

  const deleteSelected = useCallback(() => {
    if (selected && (selected.kind === 'trace' || selected.kind === 'via')) {
      commit(deleteItem(layout, selected));
      setSelected(null);
    }
  }, [selected, layout, commit]);

  const autoroute = async (mode: 'two' | 'bottom') => {
    setRouteOpen(false);
    setBusy('Routing…');
    setMessage(null);
    try {
      const { runAutoroute } = await import('./runAutoroute');
      const res = await runAutoroute(design, { layers: mode });
      commit(res.layout);
      if (res.failed === 0) flash(res.routed ? `Routed ${res.routed} connection${res.routed === 1 ? '' : 's'}.` : 'Everything is already connected.');
      else if (mode === 'bottom') flash(`Routed ${res.routed}. ${res.failed} need a wire jumper (thin lines): ${res.failedNets.join(', ')}.`);
      else flash(`Routed ${res.routed}. ${res.failed} left as thin lines (${res.failedNets.join(', ')}): move parts apart or route them by hand.`);
    } catch (err) {
      flash(`Autoroute failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(null);
    }
  };

  const runExport = async (what: string, job: (dl: typeof import('./download')) => Promise<void> | void) => {
    setExportOpen(false);
    setBusy(`${what}…`);
    try {
      await job(await import('./download'));
    } catch (err) {
      flash(`${what} failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(null);
    }
  };

  // ── Keyboard ────────────────────────────────────────────────────────────

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        undoLast();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'escape') {
        if (route) setRoute(null);
        else setSelected(null);
      } else if (k === 'r') rotateSelected();
      else if (k === 'delete' || k === 'backspace') {
        if (route) {
          if (route.pts.length > 1) setRoute({ ...route, pts: route.pts.slice(0, -1) });
          else setRoute(null);
        } else deleteSelected();
      } else if (k === 'v' && route) placeViaAndSwitch();
      else if (k === 'l') setLayer((l) => (l === 'F' ? 'B' : 'F'));
      else if (k === 'x') setTool('route');
      else if (k === 's') setTool('select');
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [route, rotateSelected, deleteSelected, placeViaAndSwitch, undoLast]);

  // ── Pointer ─────────────────────────────────────────────────────────────

  const onBoardDown = (p: Pt, tol: number): boolean => {
    setMessage(null);
    const hit = hitTest(design, p[0], p[1], layer, tol);
    if (tool === 'select') {
      if (hit?.kind === 'pad' || hit?.kind === 'part') {
        const id = hit.kind === 'part' ? hit.sourceId : design.parts[design.pads[hit.index].part].sourceId;
        const pl = layout.parts[id];
        setSelected({ kind: 'part', sourceId: id });
        setDrag({ id, dx: p[0] - pl.x, dy: p[1] - pl.y, x: pl.x, y: pl.y });
        return true;
      }
      if (hit) {
        setSelected(hit);
        return true;
      }
      setSelected(null);
      return false;
    }
    if (tool === 'via') {
      if (hit?.kind === 'trace') {
        const g = s.grid;
        commit({ ...layout, vias: [...layout.vias, { id: newId('v'), net: hit.net, x: r4(snap(p[0], g)), y: r4(snap(p[1], g)), size: s.viaSize, drill: s.viaDrill }] });
      } else flash('Click on a track to put a via on it.');
      return true;
    }
    // Route tool.
    if (!route) {
      if (!hit || hit.kind === 'part') return false;
      if (!hit.net) {
        flash('That pad is not connected to anything in the circuit.');
        return true;
      }
      let start: Pt = [r4(snap(p[0], s.grid)), r4(snap(p[1], s.grid))];
      let lay = layer;
      if (hit.kind === 'pad') {
        const pad = design.pads[hit.index];
        start = [pad.x, pad.y];
        if (pad.drill === 0) lay = 'F';
      } else if (hit.kind === 'via') {
        const v = layout.vias.find((q) => q.id === hit.id)!;
        start = [v.x, v.y];
      } else lay = hit.layer;
      setLayer(lay);
      setRoute({ net: hit.net, layer: lay, width: powerNets.has(hit.net) ? s.powerWidth : s.traceWidth, pts: [start] });
      return true;
    }
    const last = route.pts[route.pts.length - 1];
    if (hit && hit.kind !== 'part' && hit.net === route.net) {
      if (hit.kind === 'pad') {
        const pad = design.pads[hit.index];
        if (pad.drill === 0 && route.layer === 'B') {
          flash('This pad is on the top layer only: switch layer (V adds a via).');
          return true;
        }
        if (route.pts.length > 1 || last[0] !== pad.x || last[1] !== pad.y) finishRoute(route, [pad.x, pad.y]);
        return true;
      }
      if (hit.kind === 'via') {
        const v = layout.vias.find((q) => q.id === hit.id)!;
        finishRoute(route, [v.x, v.y]);
        return true;
      }
      if (hit.kind === 'trace' && hit.layer === route.layer) {
        finishRoute(route, snap45(last, p, s.grid));
        return true;
      }
    }
    if (hit && hit.kind !== 'part' && hit.net && hit.net !== route.net) {
      flash(`That belongs to ${hit.net}; this track is ${route.net}.`);
      return true;
    }
    const next = snap45(last, p, s.grid);
    if (next[0] !== last[0] || next[1] !== last[1]) setRoute({ ...route, pts: [...route.pts, next] });
    return true;
  };

  const onBoardMove = (p: Pt) => {
    if (drag) {
      const g = s.grid * 2;
      setDrag({ ...drag, x: r4(snap(p[0] - drag.dx, g)), y: r4(snap(p[1] - drag.dy, g)) });
      return;
    }
    if (route) setCursor(snap45(route.pts[route.pts.length - 1], p, s.grid));
    else setCursor(null);
  };

  const onBoardUp = () => {
    if (drag) {
      const pl = layout.parts[drag.id];
      if (pl && (pl.x !== drag.x || pl.y !== drag.y)) commit(movePart(layout, drag.id, drag.x, drag.y));
      setDrag(null);
    }
  };

  const onDoubleClick = () => {
    if (route && route.pts.length >= 2) finishRoute(route);
  };

  // ── Board size ──────────────────────────────────────────────────────────

  const setBoardSize = (w: number, h: number) => {
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 5 || h < 5 || w > 500 || h > 500) return;
    commit({ ...layout, board: { w: r4(w), h: r4(h), auto: false } });
  };
  const setSetting = (key: keyof PcbLayout['settings'], v: number) => {
    if (!Number.isFinite(v) || v <= 0) return;
    commit({ ...layout, settings: { ...layout.settings, [key]: v } });
  };

  const unrouted = conn.unrouted;
  const errors = drc?.errors ?? 0;

  return (
    <div className="pcb-view" role="region" aria-label="PCB designer">
      <div className="pcb-toolbar">
        <span className="pcb-title">PCB</span>
        {!empty && (
          <span className="pcb-meta">
            {design.parts.length} parts · {unrouted === 0 ? 'all connected' : `${unrouted} unrouted`}
          </span>
        )}
        <span className="pcb-sep" aria-hidden="true" />
        <div className="pcb-seg" role="group" aria-label="Tool">
          {(
            [
              ['select', 'Select', 'Move parts (drag), R rotates, Delete removes a track (S)', MousePointer2],
              ['route', 'Route', 'Click a pad, click to bend, click the other pad (X). V = via, Backspace = undo point', Spline],
              ['via', 'Via', 'Click a track to add a via', CircleDot],
            ] as Array<[Tool, string, string, typeof Spline]>
          ).map(([t, label, hint, Icon]) => (
            <button
              key={t}
              type="button"
              className={`pcb-seg-btn${tool === t ? ' is-on' : ''}`}
              aria-pressed={tool === t}
              title={hint}
              disabled={empty}
              onClick={() => {
                setTool(t);
                setRoute(null);
              }}
            >
              <Icon size={14} strokeWidth={2} aria-hidden="true" />
              <span className="pcb-seg-label">{label}</span>
            </button>
          ))}
        </div>
        <div className="pcb-seg" role="group" aria-label="Copper layer">
          {(['F', 'B'] as CopperLayer[]).map((l) => (
            <button
              key={l}
              type="button"
              className={`pcb-seg-btn pcb-layer pcb-layer--${l}${layer === l ? ' is-on' : ''}`}
              aria-pressed={layer === l}
              title={`${l === 'F' ? 'Top' : 'Bottom'} copper (L switches)`}
              disabled={empty}
              onClick={() => {
                setLayer(l);
                if (route && route.layer !== l) setRoute({ ...route, layer: l });
              }}
            >
              <span className="pcb-swatch" aria-hidden="true" />
              <span className="pcb-layer-label">{l === 'F' ? 'Top' : 'Bottom'}</span>
            </button>
          ))}
        </div>
        {selected?.kind === 'part' && (
          <button type="button" className="pcb-btn" onClick={rotateSelected} title="Rotate the selected part 90° (R)">
            <RotateCw size={14} strokeWidth={2} aria-hidden="true" />
            Rotate
          </button>
        )}
        {selected && selected.kind !== 'part' && (
          <button type="button" className="pcb-btn" onClick={deleteSelected} title="Delete the selected track or via (Delete)">
            <Trash2 size={14} strokeWidth={2} aria-hidden="true" />
            Delete
          </button>
        )}
        <span className="pcb-spacer" />
        <div className="pcb-menu-wrap">
          <button type="button" className="pcb-btn" disabled={empty || !!busy} onClick={() => setRouteOpen((v) => !v)} aria-expanded={routeOpen}>
            <Wand2 size={14} strokeWidth={2} aria-hidden="true" />
            <span className="pcb-btn-label">Autoroute</span>
            <ChevronDown size={13} strokeWidth={2} aria-hidden="true" className="pcb-chev" />
          </button>
          {routeOpen && (
            <div className="pcb-menu" role="menu">
              <button type="button" role="menuitem" onClick={() => autoroute('two')}>
                <strong>Two layers</strong>
                <span>Top + bottom with vias (board house)</span>
              </button>
              <button type="button" role="menuitem" onClick={() => autoroute('bottom')}>
                <strong>Single sided</strong>
                <span>Bottom copper only (home etching)</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setRouteOpen(false);
                  commit(clearRouting(layout));
                }}
              >
                <strong>Remove all tracks</strong>
                <span>Start routing again</span>
              </button>
            </div>
          )}
        </div>
        <button
          type="button"
          className={`pcb-btn pcb-drc-chip${drc ? (errors + drc.unrouted === 0 ? ' is-ok' : ' is-bad') : ''}${drcOpen ? ' is-open' : ''}`}
          disabled={empty}
          aria-pressed={drcOpen}
          onClick={() => {
            setDrcOpen((v) => !v);
            setIssue(null);
          }}
          title="Design rule check: clearance, shorts, tracks off the board, unrouted nets"
        >
          {drc && errors + drc.unrouted > 0 ? (
            <ShieldAlert size={14} strokeWidth={2} aria-hidden="true" />
          ) : (
            <ShieldCheck size={14} strokeWidth={2} aria-hidden="true" />
          )}
          {drc ? (errors + drc.unrouted === 0 ? 'No issues' : `${errors + drc.unrouted} issue${errors + drc.unrouted === 1 ? '' : 's'}`) : 'Check'}
        </button>
        <div className="pcb-menu-wrap">
          <button type="button" className="pcb-btn pcb-btn--primary" disabled={empty || !!busy} onClick={() => setExportOpen((v) => !v)} aria-expanded={exportOpen}>
            <Download size={14} strokeWidth={2} aria-hidden="true" />
            <span className="pcb-btn-label">Export</span>
            <ChevronDown size={13} strokeWidth={2} aria-hidden="true" className="pcb-chev" />
          </button>
          {exportOpen && (
            <div className="pcb-menu pcb-menu--right" role="menu">
              <button type="button" role="menuitem" onClick={() => runExport('Saving Gerbers', (dl) => dl.downloadGerbers(design, projectName))}>
                <strong>Gerbers + drill (.zip)</strong>
                <span>Upload to JLCPCB, PCBWay…</span>
              </button>
              <button type="button" role="menuitem" onClick={() => runExport('Saving the KiCad board', (dl) => dl.downloadKicadPcb(design, projectName))}>
                <strong>KiCad board (.kicad_pcb)</strong>
                <span>Continue in KiCad 8+</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => runExport('Printing', (dl) => dl.printBoard(design, projectName, { tonerTransfer: toner }))}
              >
                <strong>Print for home etching</strong>
                <span>1:1 copper, drill guide, placement</span>
              </button>
              <label className="pcb-menu-check">
                <input type="checkbox" checked={toner} onChange={(e) => setToner(e.target.checked)} />
                Mirror for toner transfer
              </label>
            </div>
          )}
        </div>
        <button type="button" className="pcb-btn pcb-close" onClick={onClose} aria-label="Close PCB view">
          <X size={15} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>

      {empty ? (
        <div className="pcb-empty">
          <p className="pcb-empty-title">No board yet</p>
          <p className="pcb-empty-body">Add parts on the circuit canvas and wire them up. They are placed on a board here, ready to route.</p>
        </div>
      ) : (
        <div className="pcb-body">
          <PcbCanvas
            design={design}
            ratsnest={conn.ratsnest}
            layer={layer}
            tool={tool}
            selected={selected}
            highlightNet={highlightNet}
            route={route}
            cursor={cursor}
            issues={drc?.issues ?? []}
            issue={issue}
            onDown={onBoardDown}
            onMove={onBoardMove}
            onUp={onBoardUp}
            onDoubleClick={onDoubleClick}
          />
          {drcOpen && drc && (
            <aside className="pcb-drc" aria-label="Design rule check">
              <div className="pcb-drc-head">
                {errors === 0 && drc.unrouted === 0 ? (
                  <span className="pcb-ok">No problems found</span>
                ) : (
                  <span>
                    {errors} error{errors === 1 ? '' : 's'} · {drc.unrouted} unrouted
                  </span>
                )}
              </div>
              <ul>
                {drc.issues.map((it, i) => (
                  <li key={i}>
                    <button
                      type="button"
                      className={`pcb-issue pcb-issue--${it.kind}${issue === it ? ' is-active' : ''}`}
                      onClick={() => setIssue(issue === it ? null : it)}
                    >
                      {it.message}
                    </button>
                  </li>
                ))}
              </ul>
            </aside>
          )}
        </div>
      )}

      {!empty && (
        <div className="pcb-statusbar">
          <label title="Board width (mm)">
            W
            <input
              type="number"
              min={5}
              max={500}
              step={0.5}
              value={layout.board.w}
              onChange={(e) => setBoardSize(Number(e.target.value), layout.board.h)}
            />
          </label>
          <label title="Board height (mm)">
            H
            <input
              type="number"
              min={5}
              max={500}
              step={0.5}
              value={layout.board.h}
              onChange={(e) => setBoardSize(layout.board.w, Number(e.target.value))}
            />
          </label>
          <span className="pcb-unit">mm</span>
          <label className="pcb-check" title="Fit the board to the parts">
            <input
              type="checkbox"
              checked={layout.board.auto}
              onChange={(e) => commit({ ...layout, board: { ...layout.board, auto: e.target.checked } })}
            />
            Auto size
          </label>
          <span className="pcb-sep" aria-hidden="true" />
          <label title="Width of signal tracks (power nets use the power width)">
            Track
            <select value={s.traceWidth} onChange={(e) => setSetting('traceWidth', Number(e.target.value))}>
              {WIDTHS.map((w) => (
                <option key={w} value={w}>
                  {w} mm
                </option>
              ))}
            </select>
          </label>
          <label title="Width of power tracks (GND, +5V, …)">
            Power
            <select value={s.powerWidth} onChange={(e) => setSetting('powerWidth', Number(e.target.value))}>
              {WIDTHS.map((w) => (
                <option key={w} value={w}>
                  {w} mm
                </option>
              ))}
            </select>
          </label>
          <label title="Minimum copper-to-copper gap">
            Clearance
            <select value={s.clearance} onChange={(e) => setSetting('clearance', Number(e.target.value))}>
              {[0.2, 0.25, 0.3, 0.4, 0.5].map((c) => (
                <option key={c} value={c}>
                  {c} mm
                </option>
              ))}
            </select>
          </label>
          <span className="pcb-spacer" />
          <span className="pcb-status" role="status">
            {busy ?? message ?? (route ? `Routing ${route.net} on ${route.layer === 'F' ? 'top' : 'bottom'}: click to bend, click a pad to finish, V = via, Esc = cancel` : design.warnings[0] ?? '')}
          </span>
        </div>
      )}
    </div>
  );
}

// ── Canvas ────────────────────────────────────────────────────────────────

interface CanvasProps {
  design: PcbDesign;
  ratsnest: Array<{ net: string; a: Pt; b: Pt }>;
  layer: CopperLayer;
  tool: Tool;
  selected: Hit | null;
  highlightNet: string | null;
  route: RouteDraft | null;
  cursor: Pt | null;
  issues: DrcIssue[];
  issue: DrcIssue | null;
  onDown: (p: Pt, tol: number) => boolean;
  onMove: (p: Pt) => void;
  onUp: () => void;
  onDoubleClick: () => void;
}

function fit(design: PcbDesign): ViewBox {
  const { w, h } = design.layout.board;
  const pad = Math.max(6, Math.max(w, h) * 0.08);
  return { x: -pad, y: -pad, w: w + pad * 2, h: h + pad * 2 };
}

function PcbCanvas(props: CanvasProps) {
  const { design, issue } = props;
  const svgRef = useRef<SVGSVGElement>(null);
  const [vb, setVb] = useState<ViewBox>(() => fit(design));
  const pan = useRef<{ x: number; y: number; vb: ViewBox } | null>(null);
  const captured = useRef(false);

  const fitKey = `${design.layout.board.w}x${design.layout.board.h}`;
  const lastFit = useRef(fitKey);
  useEffect(() => {
    // Re-fit only on big size changes (not while the auto board grows a bit).
    if (lastFit.current === fitKey) return;
    lastFit.current = fitKey;
    setVb((v) => {
      const f = fit(design);
      return f.w > v.w || f.h > v.h ? f : v;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitKey]);

  // Centre on the DRC issue picked in the list.
  useEffect(() => {
    if (!issue) return;
    setVb((v) => {
      const w = Math.min(v.w, 30);
      const h = (v.h / v.w) * w;
      return { x: issue.x - w / 2, y: issue.y - h / 2, w, h };
    });
  }, [issue]);

  const toSvg = useCallback((clientX: number, clientY: number): Pt | null => {
    const svg = svgRef.current;
    const m = svg?.getScreenCTM();
    if (!svg || !m) return null;
    const p = svg.createSVGPoint();
    p.x = clientX;
    p.y = clientY;
    const q = p.matrixTransform(m.inverse());
    return [q.x, q.y];
  }, []);
  const mmPerPx = () => {
    const m = svgRef.current?.getScreenCTM();
    return m ? 1 / m.a : 0.1;
  };

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = toSvg(e.clientX, e.clientY);
      if (!p) return;
      const k = Math.exp(Math.sign(e.deltaY) * Math.min(Math.abs(e.deltaY), 120) * 0.0015);
      setVb((v) => {
        const w = Math.min(Math.max(v.w * k, 4), 2000);
        const sc = w / v.w;
        return { x: p[0] - (p[0] - v.x) * sc, y: p[1] - (p[1] - v.y) * sc, w, h: v.h * sc };
      });
    };
    svg.addEventListener('wheel', onWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onWheel);
  }, [toSvg]);

  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    const p = toSvg(e.clientX, e.clientY);
    if (!p) return;
    if (e.button === 0 && props.onDown(p, mmPerPx() * 5)) {
      captured.current = true;
      svgRef.current?.setPointerCapture?.(e.pointerId);
      return;
    }
    if (e.button === 0 || e.button === 1) {
      pan.current = { x: e.clientX, y: e.clientY, vb };
      svgRef.current?.setPointerCapture?.(e.pointerId);
    }
  };
  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const d = pan.current;
    if (d) {
      const scale = 1 / mmPerPx();
      setVb({ ...d.vb, x: d.vb.x - (e.clientX - d.x) / scale, y: d.vb.y - (e.clientY - d.y) / scale });
      return;
    }
    const p = toSvg(e.clientX, e.clientY);
    if (p) props.onMove(p);
  };
  const onPointerUp = () => {
    pan.current = null;
    if (captured.current) {
      captured.current = false;
      props.onUp();
    }
  };

  const zoomBy = (k: number) =>
    setVb((v) => {
      const cx = v.x + v.w / 2;
      const cy = v.y + v.h / 2;
      return { x: cx - (v.w * k) / 2, y: cy - (v.h * k) / 2, w: v.w * k, h: v.h * k };
    });

  const { route, cursor } = props;
  const preview = route && cursor ? [...route.pts, cursor] : route?.pts;

  return (
    <div className="pcb-canvas">
      <svg
        ref={svgRef}
        className={`pcb-svg pcb-svg--${props.tool} pcb-active-${props.layer}`}
        viewBox={`${vb.x} ${vb.y} ${vb.w} ${vb.h}`}
        preserveAspectRatio="xMidYMid meet"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={props.onDoubleClick}
      >
        <BoardDrawing design={design} layer={props.layer} highlightNet={props.highlightNet} selected={props.selected} />
        <g className="pcb-rats">
          {props.ratsnest.map((r, i) => (
            <line key={i} x1={r.a[0]} y1={r.a[1]} x2={r.b[0]} y2={r.b[1]} />
          ))}
        </g>
        {preview && preview.length >= 2 && (
          <polyline className={`pcb-draft pcb-draft--${route!.layer}`} points={preview.map((p) => p.join(',')).join(' ')} strokeWidth={route!.width} />
        )}
        {route && <circle className="pcb-draft-dot" cx={route.pts[route.pts.length - 1][0]} cy={route.pts[route.pts.length - 1][1]} r={route.width / 2 + 0.2} />}
        {props.issues
          .filter((it) => it.kind !== 'unrouted')
          .map((it, i) => (
            <circle key={i} className={`pcb-marker${it === issue ? ' is-active' : ''}`} cx={it.x} cy={it.y} r={it === issue ? 1.6 : 1} />
          ))}
        {issue && issue.kind === 'unrouted' && <circle className="pcb-marker is-active" cx={issue.x} cy={issue.y} r={1.6} />}
      </svg>
      <div className="pcb-zoom">
        <button type="button" onClick={() => zoomBy(0.8)} aria-label="Zoom in">
          +
        </button>
        <button type="button" onClick={() => zoomBy(1.25)} aria-label="Zoom out">
          −
        </button>
        <button type="button" onClick={() => setVb(fit(design))} aria-label="Fit board">
          Fit
        </button>
      </div>
    </div>
  );
}

// ── Drawing ───────────────────────────────────────────────────────────────

function PadShape({ p, className }: { p: PlacedPad; className: string }) {
  const r = p.shape === 'rect' ? 0 : Math.min(p.w, p.h) / 2;
  return <rect className={className} x={p.x - p.w / 2} y={p.y - p.h / 2} width={p.w} height={p.h} rx={r} ry={r} />;
}

const BoardDrawing = memo(function BoardDrawing({
  design,
  layer,
  highlightNet,
  selected,
}: {
  design: PcbDesign;
  layer: CopperLayer;
  highlightNet: string | null;
  selected: Hit | null;
}) {
  const { w, h } = design.layout.board;
  const silk = useMemo(() => design.parts.map((p) => partSilk(p)), [design.parts]);
  const order: CopperLayer[] = layer === 'F' ? ['B', 'F'] : ['F', 'B'];
  const net = (n: string) => (highlightNet && n === highlightNet ? ' is-net' : '');
  return (
    <g className="pcb-drawing">
      <rect className="pcb-board" x={0} y={0} width={w} height={h} />
      {design.parts.map((p) =>
        (p.footprint.fab ?? []).length ? (
          <g key={`fab${p.sourceId}`} className="pcb-fab" transform={`translate(${p.place.x} ${p.place.y}) rotate(${p.place.rot})`}>
            {p.footprint.fab!.map((g, i) =>
              g.kind === 'line' ? <line key={i} x1={g.x1} y1={g.y1} x2={g.x2} y2={g.y2} /> : <circle key={i} cx={g.cx} cy={g.cy} r={g.r} />,
            )}
          </g>
        ) : null,
      )}
      {order.map((l) => (
        <g key={l} className={`pcb-copper pcb-copper--${l}${l === layer ? ' is-active' : ''}`}>
          {design.layout.traces
            .filter((t) => t.layer === l)
            .map((t) => (
              <polyline
                key={t.id}
                className={`pcb-track${net(t.net)}${selected?.kind === 'trace' && selected.id === t.id ? ' is-selected' : ''}`}
                points={t.pts.map((p) => p.join(',')).join(' ')}
                strokeWidth={t.width}
              >
                <title>{`${t.net} · ${t.width} mm`}</title>
              </polyline>
            ))}
          {l === 'F' &&
            design.pads
              .filter((p) => p.drill === 0)
              .map((p, i) => <PadShape key={`smd${i}`} p={p} className={`pcb-smd${net(p.net)}`} />)}
        </g>
      ))}
      <g className="pcb-pads">
        {design.pads.map((p, i) =>
          p.drill > 0 && !p.npth ? (
            <g key={i}>
              <PadShape p={p} className={`pcb-pad${net(p.net)}`} />
              <title>{`${design.parts[p.part].ref} pad ${p.number}${p.net ? ` · ${p.net}` : ''}`}</title>
            </g>
          ) : null,
        )}
        {design.layout.vias.map((v) => (
          <circle
            key={v.id}
            className={`pcb-via${net(v.net)}${selected?.kind === 'via' && selected.id === v.id ? ' is-selected' : ''}`}
            cx={v.x}
            cy={v.y}
            r={v.size / 2}
          />
        ))}
        {design.pads.map((p, i) => (p.drill > 0 ? <circle key={`h${i}`} className="pcb-hole" cx={p.x} cy={p.y} r={p.drill / 2} /> : null))}
        {design.layout.vias.map((v) => (
          <circle key={`vh${v.id}`} className="pcb-hole" cx={v.x} cy={v.y} r={v.drill / 2} />
        ))}
      </g>
      <g className="pcb-silk">
        {silk.map((lines, i) => (
          <g key={design.parts[i].sourceId}>
            {lines.map((pl, j) => (
              <polyline key={j} points={pl.map((q) => q.join(',')).join(' ')} />
            ))}
          </g>
        ))}
        {design.parts.map((p) => {
          const [x, y] = refPosition(p);
          return (
            <text key={`r${p.sourceId}`} x={x} y={y} className="pcb-ref" textAnchor="middle" dominantBaseline="central">
              {p.ref}
            </text>
          );
        })}
      </g>
      {selected?.kind === 'part' &&
        design.parts
          .filter((p) => p.sourceId === selected.sourceId)
          .map((p) => (
            <rect key="sel" className="pcb-selection" x={p.box.x1} y={p.box.y1} width={p.box.x2 - p.box.x1} height={p.box.y2 - p.box.y1}>
              <title>{`${p.ref} · ${p.value} · ${p.footprint.name}`}</title>
            </rect>
          ))}
      <rect className="pcb-edge" x={0} y={0} width={w} height={h} />
    </g>
  );
});
