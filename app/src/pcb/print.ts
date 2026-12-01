/**
 * Printable pages for making the board at home: copper layers at exact 1:1
 * scale (black on white, for toner transfer or UV exposure), a drill guide
 * and a component placement sheet. Every page has a 50 mm scale bar so the
 * printer's scaling can be checked with a ruler.
 *
 * Copper pages are drawn as seen looking at that copper side (the bottom
 * layer is mirrored compared with the top view). "Toner transfer" mirrors
 * them again, because the print is laid face down onto the copper.
 */
import { partSilk, refPosition, drillHoles } from './gerber';
import type { CopperLayer, PcbDesign, PlacedPad } from './types';

export interface PrintOptions {
  tonerTransfer?: boolean;
  /** Which copper layers to print; default: those that carry copper. */
  layers?: CopperLayer[];
  drillGuide?: boolean;
  placement?: boolean;
}

const MARGIN = 6;
const BAR = 50;

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

const n = (v: number) => String(Math.round(v * 1000) / 1000);

export function padSvg(p: Pick<PlacedPad, 'x' | 'y' | 'w' | 'h' | 'shape'>, attrs: string, grow = 0): string {
  const w = p.w + grow * 2;
  const h = p.h + grow * 2;
  if (p.shape === 'rect') return `<rect x="${n(p.x - w / 2)}" y="${n(p.y - h / 2)}" width="${n(w)}" height="${n(h)}" ${attrs}/>`;
  const r = Math.min(w, h) / 2;
  return `<rect x="${n(p.x - w / 2)}" y="${n(p.y - h / 2)}" width="${n(w)}" height="${n(h)}" rx="${n(r)}" ry="${n(r)}" ${attrs}/>`;
}

function hasCopper(design: PcbDesign, layer: CopperLayer): boolean {
  if (design.layout.traces.some((t) => t.layer === layer)) return true;
  if (layer === 'F') return design.pads.some((p) => !p.npth && p.drill === 0);
  return true;
}

/** One page: the board drawing at 1:1 inside an <svg> sized in mm. */
function boardSvg(design: PcbDesign, inner: string, mirror: boolean): string {
  const { w: W, h: H } = design.layout.board;
  const vw = Math.max(W, BAR) + MARGIN * 2;
  const vh = H + MARGIN * 2 + 12;
  const flip = mirror ? `transform="translate(${n(MARGIN * 2 + W)} 0) scale(-1 1)"` : '';
  const barY = H + MARGIN * 2 + 4;
  const ticks = Array.from({ length: 6 }, (_, i) => {
    const x = MARGIN + i * 10;
    return `<line x1="${x}" y1="${barY - 1.5}" x2="${x}" y2="${barY + 1.5}" stroke="#000" stroke-width="0.2"/>`;
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${n(vw)}mm" height="${n(vh)}mm" viewBox="0 0 ${n(vw)} ${n(vh)}">
<g ${flip}><g transform="translate(${MARGIN} ${MARGIN})">${inner}</g></g>
<g class="scale"><line x1="${MARGIN}" y1="${barY}" x2="${MARGIN + BAR}" y2="${barY}" stroke="#000" stroke-width="0.4"/>${ticks}
<text x="${MARGIN + BAR + 2}" y="${barY + 1.2}" font-size="3" font-family="sans-serif">50 mm — measure this to check the print scale</text></g>
</svg>`;
}

function outline(W: number, H: number): string {
  return `<rect x="0" y="0" width="${n(W)}" height="${n(H)}" fill="none" stroke="#000" stroke-width="0.15"/>`;
}

function copperInner(design: PcbDesign, layer: CopperLayer): string {
  const parts: string[] = [];
  const { w: W, h: H } = design.layout.board;
  parts.push(outline(W, H));
  for (const t of design.layout.traces) {
    if (t.layer !== layer) continue;
    parts.push(
      `<polyline points="${t.pts.map((p) => `${n(p[0])},${n(p[1])}`).join(' ')}" fill="none" stroke="#000" stroke-width="${n(t.width)}" stroke-linecap="round" stroke-linejoin="round"/>`,
    );
  }
  for (const p of design.pads) {
    if (p.npth || (layer === 'B' && p.drill === 0)) continue;
    parts.push(padSvg(p, 'fill="#000"'));
  }
  for (const v of design.layout.vias) parts.push(`<circle cx="${n(v.x)}" cy="${n(v.y)}" r="${n(v.size / 2)}" fill="#000"/>`);
  // Small white centre marks: they guide the drill bit when drilling by hand.
  for (const h of drillHoles(design)) {
    if (!h.plated) continue;
    parts.push(`<circle cx="${n(h.x)}" cy="${n(h.y)}" r="${n(Math.min(h.d, 0.8) / 2)}" fill="#fff"/>`);
  }
  return parts.join('\n');
}

function drillInner(design: PcbDesign): string {
  const { w: W, h: H } = design.layout.board;
  const holes = drillHoles(design);
  const out: string[] = [outline(W, H)];
  for (const h of holes) {
    const r = h.d / 2;
    out.push(`<circle cx="${n(h.x)}" cy="${n(h.y)}" r="${n(r)}" fill="none" stroke="#000" stroke-width="0.12"/>`);
    out.push(
      `<path d="M${n(h.x - r - 0.6)} ${n(h.y)}H${n(h.x + r + 0.6)}M${n(h.x)} ${n(h.y - r - 0.6)}V${n(h.y + r + 0.6)}" stroke="#000" stroke-width="0.08"/>`,
    );
  }
  return out.join('\n');
}

function placementInner(design: PcbDesign): string {
  const { w: W, h: H } = design.layout.board;
  const out: string[] = [outline(W, H)];
  for (const p of design.pads) {
    if (p.npth) out.push(`<circle cx="${n(p.x)}" cy="${n(p.y)}" r="${n(p.drill / 2)}" fill="none" stroke="#888" stroke-width="0.15"/>`);
    else out.push(padSvg(p, 'fill="none" stroke="#888" stroke-width="0.12"'));
  }
  for (const part of design.parts) {
    for (const pl of partSilk(part)) {
      out.push(`<polyline points="${pl.map((q) => `${n(q[0])},${n(q[1])}`).join(' ')}" fill="none" stroke="#000" stroke-width="0.2"/>`);
    }
    const [x, y] = refPosition(part);
    out.push(`<text x="${n(x)}" y="${n(y + 0.5)}" font-size="1.4" text-anchor="middle" font-family="sans-serif">${esc(part.ref)}</text>`);
  }
  return out.join('\n');
}

export function buildPrintHtml(design: PcbDesign, project: string, opts: PrintOptions = {}): string {
  const toner = !!opts.tonerTransfer;
  const layers = opts.layers ?? (['B', 'F'] as CopperLayer[]).filter((l) => hasCopper(design, l));
  const { w: W, h: H } = design.layout.board;
  const pages: string[] = [];
  const head = (title: string, note: string) =>
    `<header><h1>${esc(project)} — ${esc(title)}</h1><p>${esc(note)}</p><p class="small">Board ${W} × ${H} mm. Print at 100 % / "Actual size" (no fit to page), then check the 50 mm bar with a ruler.</p></header>`;
  for (const layer of layers) {
    const mirror = (layer === 'B') !== toner;
    const side = layer === 'F' ? 'Top copper' : 'Bottom copper';
    const note = toner
      ? `Mirrored for toner transfer: lay the print face down on the ${layer === 'F' ? 'top' : 'bottom'} copper.`
      : `Drawn as seen looking at the ${layer === 'F' ? 'top' : 'bottom (solder) side'}.`;
    pages.push(`<section>${head(side, note)}${boardSvg(design, copperInner(design, layer), mirror)}</section>`);
  }
  if (opts.drillGuide !== false) {
    const holes = drillHoles(design);
    const counts = new Map<string, number>();
    for (const h of holes) counts.set(h.d.toFixed(2), (counts.get(h.d.toFixed(2)) ?? 0) + 1);
    const legend = [...counts].sort((a, b) => Number(a[0]) - Number(b[0])).map(([d, c]) => `${d} mm × ${c}`).join(', ');
    pages.push(`<section>${head('Drill guide (top view)', `Holes: ${legend || 'none'}.`)}${boardSvg(design, drillInner(design), false)}</section>`);
  }
  if (opts.placement !== false) {
    pages.push(`<section>${head('Component placement (top view)', 'Where each part goes, seen from the component side.')}${boardSvg(design, placementInner(design), false)}</section>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(project)} PCB</title>
<style>
@page { size: A4 portrait; margin: 10mm; }
html, body { margin: 0; background: #fff; color: #000; font-family: sans-serif; }
section { page-break-after: always; break-after: page; }
section:last-child { page-break-after: auto; break-after: auto; }
header h1 { font-size: 14px; margin: 0 0 2mm; }
header p { font-size: 11px; margin: 0 0 1mm; }
header .small { color: #444; }
svg { display: block; margin-top: 3mm; }
</style></head><body>${pages.join('\n')}</body></html>`;
}

export async function printPcb(design: PcbDesign, project: string, opts: PrintOptions = {}): Promise<void> {
  const { printHtmlDocument } = await import('../schematic/download');
  return printHtmlDocument(buildPrintHtml(design, project, opts));
}
