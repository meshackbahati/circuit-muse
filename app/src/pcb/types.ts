/**
 * PCB designer data model.
 *
 * Units are millimetres. The board origin is its top-left corner, x to the
 * right, y DOWN (screen and KiCad convention). Gerber / Excellon output flips
 * y so the files are y-up as the format expects.
 *
 * Two layers of data:
 *   - `PcbLayout` is what the user made and what is saved in the project:
 *     board size, where each part sits, traces and vias. Parts are keyed by
 *     their canvas id (`sourceId`), which survives circuit edits.
 *   - `PcbDesign` is derived on the fly from the circuit netlist + layout:
 *     footprints with pads in board coordinates and their nets.
 */

export type CopperLayer = 'F' | 'B';
export type Rotation = 0 | 90 | 180 | 270;
export type Pt = [number, number];

// ── Footprints (local coordinates, pad 1 usually at 0,0) ──────────────────

export type PadShape = 'rect' | 'circle' | 'oval';

export interface FpPad {
  number: string;
  x: number;
  y: number;
  shape: PadShape;
  /** Copper size (w along x, h along y, before rotation). */
  w: number;
  h: number;
  /** Drill diameter; 0 = SMD pad (top copper only). */
  drill: number;
  /** Non-plated hole (mounting hole): no copper, no net. */
  npth?: boolean;
}

export type FpGraphic =
  | { kind: 'line'; x1: number; y1: number; x2: number; y2: number }
  | { kind: 'circle'; cx: number; cy: number; r: number };

export interface Footprint {
  /** KiCad-style "Lib:Name". */
  name: string;
  pads: FpPad[];
  /** Silkscreen outline (stroke 0.15 mm). */
  silk: FpGraphic[];
  /** Courtyard box (keep-out for placement), local coordinates. */
  box: { x1: number; y1: number; x2: number; y2: number };
  /** Reference text position (local). */
  refAt: Pt;
  /** True when the name was not recognised and a header was generated. */
  generic?: boolean;
  smd?: boolean;
  /**
   * Shield-style module (Arduino Uno): the board sits on top of it, so its
   * outline is a fabrication drawing, not silkscreen, and other parts may
   * be placed inside it (only its pads are kept clear).
   */
  shield?: boolean;
  /** Fabrication-layer drawing (module outline), not printed on the board. */
  fab?: FpGraphic[];
}

// ── Saved layout ──────────────────────────────────────────────────────────

export interface PartPlacement {
  x: number;
  y: number;
  rot: Rotation;
}

export interface PcbTrace {
  id: string;
  net: string;
  layer: CopperLayer;
  width: number;
  pts: Pt[];
}

export interface PcbVia {
  id: string;
  net: string;
  x: number;
  y: number;
  size: number;
  drill: number;
}

export interface PcbSettings {
  clearance: number;
  traceWidth: number;
  powerWidth: number;
  viaSize: number;
  viaDrill: number;
  /** Routing / snapping grid. */
  grid: number;
}

export interface PcbLayout {
  version: 1;
  board: { w: number; h: number; auto: boolean };
  parts: Record<string, PartPlacement>;
  traces: PcbTrace[];
  vias: PcbVia[];
  settings: PcbSettings;
}

export const DEFAULT_SETTINGS: PcbSettings = {
  clearance: 0.3,
  traceWidth: 0.5,
  powerWidth: 1,
  viaSize: 1.2,
  viaDrill: 0.6,
  grid: 0.635,
};

// ── Derived design ────────────────────────────────────────────────────────

export interface PlacedPad {
  /** Index of the part in `PcbDesign.parts`. */
  part: number;
  number: string;
  /** Board coordinates of the pad centre. */
  x: number;
  y: number;
  shape: PadShape;
  /** Copper size after rotation. */
  w: number;
  h: number;
  drill: number;
  npth: boolean;
  /** Net name, or '' for an unconnected pad. */
  net: string;
}

export interface PcbPart {
  ref: string;
  value: string;
  sourceId: string;
  footprint: Footprint;
  place: PartPlacement;
  /** Courtyard in board coordinates. */
  box: { x1: number; y1: number; x2: number; y2: number };
  pads: PlacedPad[];
  /**
   * A plugged-in board (Arduino, Pico, ESP32 module…): its pins of one net
   * are already joined on the module, so they need no track between them.
   */
  module: boolean;
}

export interface PcbNet {
  name: string;
  power: boolean;
}

export interface PcbDesign {
  parts: PcbPart[];
  pads: PlacedPad[];
  nets: PcbNet[];
  layout: PcbLayout;
  warnings: string[];
}
