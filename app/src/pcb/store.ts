/**
 * The project's PCB layout (board, placement, traces, vias). Saved inside
 * the project (.vlx `pcb` section and the local project store); null until
 * the user opens the PCB view for the first time.
 */
import { create } from 'zustand';
import { DEFAULT_SETTINGS, type PcbLayout } from './types';

interface PcbState {
  layout: PcbLayout | null;
  setLayout: (layout: PcbLayout | null) => void;
}

export const usePcbStore = create<PcbState>((set) => ({
  layout: null,
  setLayout: (layout) => set({ layout }),
}));

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isPt = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2 && isNum(v[0]) && isNum(v[1]);

/**
 * Validate a `pcb` section read from a project file. Anything malformed is
 * dropped (returns null or skips the bad entry) rather than failing the
 * whole project load.
 */
export function normalizePcbLayout(raw: unknown): PcbLayout | null {
  if (!isObj(raw) || !isObj(raw.board) || !isObj(raw.parts)) return null;
  const b = raw.board;
  if (!isNum(b.w) || !isNum(b.h) || b.w <= 0 || b.h <= 0) return null;
  const parts: PcbLayout['parts'] = {};
  for (const [id, p] of Object.entries(raw.parts)) {
    if (!isObj(p) || !isNum(p.x) || !isNum(p.y)) continue;
    const rot = [0, 90, 180, 270].includes(p.rot as number) ? (p.rot as 0 | 90 | 180 | 270) : 0;
    parts[id] = { x: p.x, y: p.y, rot };
  }
  const traces: PcbLayout['traces'] = [];
  if (Array.isArray(raw.traces)) {
    for (const t of raw.traces) {
      if (!isObj(t) || typeof t.net !== 'string' || !Array.isArray(t.pts) || t.pts.length < 2) continue;
      if (!t.pts.every(isPt) || !isNum(t.width) || (t.layer !== 'F' && t.layer !== 'B')) continue;
      traces.push({ id: typeof t.id === 'string' ? t.id : `t${traces.length}`, net: t.net, layer: t.layer, width: t.width, pts: t.pts as [number, number][] });
    }
  }
  const vias: PcbLayout['vias'] = [];
  if (Array.isArray(raw.vias)) {
    for (const v of raw.vias) {
      if (!isObj(v) || typeof v.net !== 'string' || !isNum(v.x) || !isNum(v.y) || !isNum(v.size) || !isNum(v.drill)) continue;
      vias.push({ id: typeof v.id === 'string' ? v.id : `v${vias.length}`, net: v.net, x: v.x, y: v.y, size: v.size, drill: v.drill });
    }
  }
  const settings = { ...DEFAULT_SETTINGS };
  if (isObj(raw.settings)) {
    for (const k of Object.keys(DEFAULT_SETTINGS) as Array<keyof typeof DEFAULT_SETTINGS>) {
      const v = raw.settings[k];
      if (isNum(v) && v > 0) settings[k] = v;
    }
  }
  return { version: 1, board: { w: b.w, h: b.h, auto: b.auto !== false }, parts, traces, vias, settings };
}
