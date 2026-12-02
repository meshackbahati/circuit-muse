/**
 * Save the PCB outputs: Gerber + drill zip for a board house, a KiCad
 * board file, and the home-etching print. Loaded lazily by the PCB view.
 */
import { safeFilename, triggerDownload } from '../utils/exportFormats';
import { kicadSafeName } from '../schematic/kicad';
import { generateFabFiles } from './gerber';
import { generateKicadPcb } from './kicadPcb';
import { printPcb, type PrintOptions } from './print';
import type { PcbDesign } from './types';

export async function downloadGerbers(design: PcbDesign, projectName: string): Promise<void> {
  const name = kicadSafeName(projectName);
  const files = generateFabFiles(design, name);
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  // Files at the zip root: what JLCPCB / PCBWay expect.
  for (const [file, text] of Object.entries(files)) zip.file(file, text);
  triggerDownload(await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' }), safeFilename(`${name}-gerbers`, 'zip'));
}

export function downloadKicadPcb(design: PcbDesign, projectName: string): void {
  const name = kicadSafeName(projectName);
  triggerDownload(new Blob([generateKicadPcb(design, name)], { type: 'text/plain' }), `${name}.kicad_pcb`);
}

export function printBoard(design: PcbDesign, projectName: string, opts: PrintOptions): Promise<void> {
  return printPcb(design, projectName, opts);
}
