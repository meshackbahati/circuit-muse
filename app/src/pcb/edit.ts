/**
 * Editing helpers for the PCB view: hit testing and small layout edits.
 * Pure functions on the design / layout so the view stays thin.
 */
import { circleShape, padShape, pointSegDist, pointShapeDist, r4, snap } from './geometry';
import { placedBox } from './design';
import type { CopperLayer, Footprint, PcbDesign, PcbLayout, Rotation } from './types';

export type Hit =
  | { kind: 'pad'; index: number; net: string }
  | { kind: 'trace'; id: string; net: string; layer: CopperLayer }
  | { kind: 'via'; id: string; net: string }
  | { kind: 'part'; sourceId: string };

/**
 * What is under (x, y)? Pads first, then vias, tracks (active layer first)
 * and finally part bodies. `tol` is the pick tolerance in mm.
 */
export function hitTest(design: PcbDesign, x: number, y: number, layer: CopperLayer, tol: number): Hit | null {
  let best: { d: number; hit: Hit } | null = null;
  const consider = (d: number, hit: Hit) => {
    if (d <= tol && (!best || d < best.d)) best = { d, hit };
  };
  design.pads.forEach((p, i) => {
    if (p.npth) return;
    consider(Math.max(0, pointShapeDist(x, y, padShape(p))), { kind: 'pad', index: i, net: p.net });
  });
  if (best) return (best as { hit: Hit }).hit;
  for (const v of design.layout.vias) consider(Math.max(0, pointShapeDist(x, y, circleShape(v.x, v.y, v.size))), { kind: 'via', id: v.id, net: v.net });
  if (best) return (best as { hit: Hit }).hit;
  for (const pass of [layer, layer === 'F' ? 'B' : 'F'] as CopperLayer[]) {
    for (const t of design.layout.traces) {
      if (t.layer !== pass) continue;
      for (let i = 0; i + 1 < t.pts.length; i++) {
        const d = pointSegDist(x, y, t.pts[i][0], t.pts[i][1], t.pts[i + 1][0], t.pts[i + 1][1]) - t.width / 2;
        consider(Math.max(0, d), { kind: 'trace', id: t.id, net: t.net, layer: t.layer });
      }
    }
    if (best) return (best as { hit: Hit }).hit;
  }
  // Smallest part box under the cursor (a module may contain other parts).
  let part: { area: number; id: string } | null = null;
  for (const p of design.parts) {
    const b = p.box;
    if (x < b.x1 || x > b.x2 || y < b.y1 || y > b.y2) continue;
    const area = (b.x2 - b.x1) * (b.y2 - b.y1);
    if (!part || area < part.area) part = { area, id: p.sourceId };
  }
  return part ? { kind: 'part', sourceId: part.id } : null;
}

export function movePart(layout: PcbLayout, sourceId: string, x: number, y: number): PcbLayout {
  const pl = layout.parts[sourceId];
  if (!pl) return layout;
  return { ...layout, parts: { ...layout.parts, [sourceId]: { ...pl, x: r4(x), y: r4(y) } } };
}

/** Rotate a part 90° clockwise about the centre of its outline. */
export function rotatePart(layout: PcbLayout, sourceId: string, fp?: Footprint, grid = 1.27): PcbLayout {
  const pl = layout.parts[sourceId];
  if (!pl) return layout;
  const rot = ((pl.rot + 90) % 360) as Rotation;
  let { x, y } = pl;
  if (fp) {
    const a = placedBox(fp, pl);
    const b = placedBox(fp, { ...pl, rot });
    x = r4(snap(x + (a.x1 + a.x2 - b.x1 - b.x2) / 2, grid));
    y = r4(snap(y + (a.y1 + a.y2 - b.y1 - b.y2) / 2, grid));
  }
  return { ...layout, parts: { ...layout.parts, [sourceId]: { x, y, rot } } };
}

export function deleteItem(layout: PcbLayout, hit: Hit): PcbLayout {
  if (hit.kind === 'trace') return { ...layout, traces: layout.traces.filter((t) => t.id !== hit.id) };
  if (hit.kind === 'via') return { ...layout, vias: layout.vias.filter((v) => v.id !== hit.id) };
  return layout;
}

/** Remove every track and via of one net (or all when net is omitted). */
export function clearRouting(layout: PcbLayout, net?: string): PcbLayout {
  if (!net) return { ...layout, traces: [], vias: [] };
  return { ...layout, traces: layout.traces.filter((t) => t.net !== net), vias: layout.vias.filter((v) => v.net !== net) };
}

let seq = 0;
export function newId(prefix: string): string {
  seq = (seq + 1) % 1_000_000;
  return `${prefix}${Date.now().toString(36)}${seq.toString(36)}`;
}
