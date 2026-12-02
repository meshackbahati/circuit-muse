/**
 * Download the current circuit as KiCad files, or the schematic picture as
 * SVG / print. Loaded lazily by the export menu and the schematic view.
 */
import { safeFilename, triggerDownload } from '../utils/exportFormats';
import { exportKicad, kicadSafeName } from './kicad';
import { schematicInputFromStore } from './fromStore';

export type KicadFormat = 'kicad_sch' | 'net' | 'zip';

export async function downloadKicad(format: KicadFormat, projectName: string): Promise<void> {
  const name = kicadSafeName(projectName);
  const bundle = exportKicad(schematicInputFromStore(), { projectName: name });
  if (format === 'kicad_sch') {
    triggerDownload(new Blob([bundle.schematic], { type: 'text/plain' }), `${name}.kicad_sch`);
    return;
  }
  if (format === 'net') {
    triggerDownload(new Blob([bundle.netlist], { type: 'text/plain' }), `${name}.net`);
    return;
  }
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  const dir = zip.folder(name)!;
  dir.file(`${name}.kicad_pro`, bundle.project);
  dir.file(`${name}.kicad_sch`, bundle.schematic);
  dir.file(`${name}.net`, bundle.netlist);
  triggerDownload(await zip.generateAsync({ type: 'blob' }), `${name}-kicad.zip`);
}

// ── Schematic picture (SVG / print) ───────────────────────────────────────

/** Paper colours for the exported drawing (the app view is dark). */
const PRINT_CSS = `
text { font-family: ui-monospace, 'DejaVu Sans Mono', Menlo, Consolas, monospace; }
.sch-body { fill: none; stroke: #1f2328; stroke-linejoin: round; stroke-linecap: round; }
.sch-fill-outline { fill: #1f2328; }
.sch-fill-bg, rect.sch-body { fill: #fffdf2; }
.sch-pin { stroke: #57606a; stroke-width: 0.1524; }
.sch-wire, .sch-net-wire { stroke: #1a7f37; fill: none; stroke-linejoin: round; }
.sch-wire { stroke-width: 0.1524; }
.sch-net-wire { stroke-width: 0.2; }
.sch-junction { fill: #1a7f37; }
.sch-net-name { font-size: 1.3px; fill: #116329; }
.sch-pin-name { fill: #1f2328; }
.sch-pin-num { fill: #6e7781; }
.sch-ref { fill: #6639ba; }
.sch-value { fill: #57606a; }
.sch-label polygon { fill: none; stroke: #0550ae; stroke-width: 0.1524; }
.sch-label text { fill: #0550ae; }
.sch-power .sch-body { stroke: #9a6700; stroke-width: 0.1524; }
.sch-power text { fill: #9a6700; }
.sch-nc line { stroke: #6e7781; stroke-width: 0.1524; }
`;

export interface DrawingBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * A standalone, printable SVG of the rendered schematic: the drawing group
 * from the live view, framed to the whole drawing, sized in millimetres, on
 * a white background with paper colours, needing no app styles.
 */
export function schematicSvgString(drawing: SVGGElement, box: DrawingBox, title: string): string {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `${box.x} ${box.y} ${box.w} ${box.h}`);
  svg.setAttribute('width', `${box.w}mm`);
  svg.setAttribute('height', `${box.h}mm`);
  const t = document.createElementNS(ns, 'title');
  t.textContent = title;
  svg.appendChild(t);
  const style = document.createElementNS(ns, 'style');
  style.textContent = PRINT_CSS;
  svg.appendChild(style);
  const bg = document.createElementNS(ns, 'rect');
  bg.setAttribute('x', String(box.x));
  bg.setAttribute('y', String(box.y));
  bg.setAttribute('width', String(box.w));
  bg.setAttribute('height', String(box.h));
  bg.setAttribute('fill', '#ffffff');
  svg.appendChild(bg);
  const g = drawing.cloneNode(true) as SVGGElement;
  // Net highlight is a screen thing: print every net the same.
  g.querySelectorAll('.is-active').forEach((el) => el.classList.remove('is-active'));
  g.querySelectorAll('.sch-net-wire--active').forEach((el) => el.classList.remove('sch-net-wire--active'));
  svg.appendChild(g);
  return `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(svg)}`;
}

export function downloadSchematicSvg(drawing: SVGGElement, box: DrawingBox, projectName: string): void {
  const svg = schematicSvgString(drawing, box, `${projectName} schematic`);
  triggerDownload(new Blob([svg], { type: 'image/svg+xml' }), safeFilename(`${projectName}-schematic`, 'svg'));
}

/**
 * Print the schematic (or save it as PDF from the print dialog). Prints a
 * one-page document from a hidden iframe, which works in browsers and in
 * the Tauri webview alike; page orientation follows the drawing's shape and
 * the drawing is scaled to fit the page, however big the circuit.
 */
export function printSchematic(drawing: SVGGElement, box: DrawingBox, projectName: string): Promise<void> {
  const svg = schematicSvgString(drawing, box, `${projectName} schematic`).replace(/^<\?xml[^>]*>\s*/, '');
  const landscape = box.w >= box.h;
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(projectName)} schematic</title>
<style>
@page { size: A4 ${landscape ? 'landscape' : 'portrait'}; margin: 10mm; }
html, body { margin: 0; background: #fff; }
svg { display: block; width: 100%; height: auto; max-height: ${landscape ? 190 : 277}mm; }
</style></head><body>${svg}</body></html>`;
  return printHtmlDocument(html);
}

/**
 * Print a complete HTML document from a hidden iframe (works in browsers
 * and in the Tauri webview alike). Shared by the schematic and PCB prints.
 */
export function printHtmlDocument(html: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
    frame.onload = () => {
      try {
        const win = frame.contentWindow;
        if (!win) throw new Error('The print window did not open.');
        // Some webviews return from print() at once and print later, so
        // keep the frame until the dialog is done (or ten minutes pass).
        const done = () => frame.remove();
        win.addEventListener('afterprint', done, { once: true });
        setTimeout(done, 600_000);
        win.focus();
        win.print();
        resolve();
      } catch (err) {
        frame.remove();
        reject(err);
      }
    };
    frame.srcdoc = html;
    document.body.appendChild(frame);
  });
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}
