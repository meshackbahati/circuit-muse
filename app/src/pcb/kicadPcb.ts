/**
 * KiCad 8 board file (.kicad_pcb): the generated footprints embedded with
 * their placement, nets on every pad, tracks, vias and the board outline,
 * so the design can be continued in KiCad's PCB editor. Footprints carry
 * the schematic symbol path, so "Update PCB from schematic" matches them.
 *
 * KiCad angles are counter-clockwise; ours are clockwise (y down), so the
 * written angle is 360 - rot.
 *
 * Pins of one net on a plugged-in board (an Arduino's GND pins) are joined
 * on the board itself; KiCad 8 has no way to say so in a footprint, so
 * KiCad shows a ratsnest line between them that needs no track.
 */
import { num, partUuid, q, uuidFrom } from '../schematic/kicad';
import type { FpPad, PcbDesign, PcbPart } from './types';

const FONT = '(effects (font (size 1 1) (thickness 0.15)))';

function kAngle(rot: number): number {
  return (360 - rot) % 360;
}

function at(x: number, y: number, a = 0): string {
  return a ? `(at ${num(x)} ${num(y)} ${a})` : `(at ${num(x)} ${num(y)})`;
}

function padSexpr(p: FpPad, angle: number, net: { code: number; name: string } | null, uuid: string): string {
  const shape = p.shape === 'rect' ? 'rect' : p.shape === 'circle' ? 'circle' : 'oval';
  if (p.npth) {
    return `    (pad "" np_thru_hole circle ${at(p.x, p.y, angle)} (size ${num(p.w)} ${num(p.w)}) (drill ${num(p.drill)}) (layers "*.Cu" "*.Mask") (uuid ${q(uuid)}))`;
  }
  const kind = p.drill > 0 ? 'thru_hole' : 'smd';
  const drill = p.drill > 0 ? ` (drill ${num(p.drill)})` : '';
  const layers = p.drill > 0 ? '(layers "*.Cu" "*.Mask")' : '(layers "F.Cu" "F.Paste" "F.Mask")';
  const n = net ? ` (net ${net.code} ${q(net.name)})` : '';
  return `    (pad ${q(p.number)} ${kind} ${shape} ${at(p.x, p.y, angle)} (size ${num(p.w)} ${num(p.h)})${drill} ${layers}${n} (uuid ${q(uuid)}))`;
}

function footprintSexpr(part: PcbPart, netCode: Map<string, number>, padNets: Map<string, string>, sheetFile: string): string {
  const a = kAngle(part.place.rot);
  const fp = part.footprint;
  const id = uuidFrom(`pcbfp:${part.sourceId}`);
  const L: string[] = [];
  L.push(`  (footprint ${q(fp.name)}`);
  L.push('    (layer "F.Cu")');
  L.push(`    (uuid ${q(id)})`);
  L.push(`    ${at(part.place.x, part.place.y, a)}`);
  L.push(`    (property "Reference" ${q(part.ref)} ${at(fp.refAt[0], fp.refAt[1], a)} (layer "F.SilkS") (uuid ${q(uuidFrom(`${id}/ref`))}) ${FONT})`);
  L.push(
    `    (property "Value" ${q(part.value)} ${at((fp.box.x1 + fp.box.x2) / 2, fp.box.y2 + 1, a)} (layer "F.Fab") (uuid ${q(uuidFrom(`${id}/val`))}) ${FONT})`,
  );
  L.push(`    (property "Footprint" ${q(fp.name)} ${at(0, 0, a)} (layer "F.Fab") (hide yes) (uuid ${q(uuidFrom(`${id}/fp`))}) ${FONT})`);
  L.push(`    (path ${q(`/${partUuid(part)}`)})`);
  L.push(`    (sheetname "Root")`);
  L.push(`    (sheetfile ${q(sheetFile)})`);
  L.push(`    (attr ${fp.smd ? 'smd' : 'through_hole'})`);
  fp.silk.forEach((g, i) => {
    const u = q(uuidFrom(`${id}/silk/${i}`));
    if (g.kind === 'line') {
      L.push(`    (fp_line (start ${num(g.x1)} ${num(g.y1)}) (end ${num(g.x2)} ${num(g.y2)}) (stroke (width 0.15) (type solid)) (layer "F.SilkS") (uuid ${u}))`);
    } else {
      L.push(
        `    (fp_circle (center ${num(g.cx)} ${num(g.cy)}) (end ${num(g.cx + g.r)} ${num(g.cy)}) (stroke (width 0.15) (type solid)) (fill none) (layer "F.SilkS") (uuid ${u}))`,
      );
    }
  });
  (fp.fab ?? []).forEach((g, i) => {
    const u = q(uuidFrom(`${id}/fab/${i}`));
    if (g.kind === 'line') {
      L.push(`    (fp_line (start ${num(g.x1)} ${num(g.y1)}) (end ${num(g.x2)} ${num(g.y2)}) (stroke (width 0.1) (type solid)) (layer "F.Fab") (uuid ${u}))`);
    } else {
      L.push(
        `    (fp_circle (center ${num(g.cx)} ${num(g.cy)}) (end ${num(g.cx + g.r)} ${num(g.cy)}) (stroke (width 0.1) (type solid)) (fill none) (layer "F.Fab") (uuid ${u}))`,
      );
    }
  });
  const b = fp.box;
  // A shield's courtyard would be the whole board: parts sit inside it.
  if (!fp.shield) L.push(
    `    (fp_rect (start ${num(b.x1)} ${num(b.y1)}) (end ${num(b.x2)} ${num(b.y2)}) (stroke (width 0.05) (type solid)) (fill none) (layer "F.CrtYd") (uuid ${q(uuidFrom(`${id}/crt`))}))`,
  );
  fp.pads.forEach((p, i) => {
    const name = p.npth ? '' : (padNets.get(p.number) ?? '');
    const net = name ? { code: netCode.get(name)!, name } : null;
    L.push(padSexpr(p, a, net, uuidFrom(`${id}/pad/${i}`)));
  });
  L.push('  )');
  return L.join('\n');
}

export function generateKicadPcb(design: PcbDesign, projectName: string): string {
  const netNames = [...new Set([...design.nets.map((n) => n.name), ...design.pads.map((p) => p.net).filter(Boolean)])];
  const netCode = new Map(netNames.map((n, i) => [n, i + 1]));
  const { w: W, h: H } = design.layout.board;
  const out: string[] = [];
  out.push('(kicad_pcb');
  out.push('  (version 20240108)');
  out.push('  (generator "circuitmuse")');
  out.push('  (generator_version "8.0")');
  out.push('  (general (thickness 1.6) (legacy_teardrops no))');
  out.push('  (paper "A4")');
  out.push(`  (title_block (title ${q(projectName)}) (comment 1 "Made with CircuitMuse PCB Designer"))`);
  out.push('  (layers');
  out.push('    (0 "F.Cu" signal)');
  out.push('    (31 "B.Cu" signal)');
  out.push('    (32 "B.Adhes" user "B.Adhesive")');
  out.push('    (33 "F.Adhes" user "F.Adhesive")');
  out.push('    (34 "B.Paste" user)');
  out.push('    (35 "F.Paste" user)');
  out.push('    (36 "B.SilkS" user "B.Silkscreen")');
  out.push('    (37 "F.SilkS" user "F.Silkscreen")');
  out.push('    (38 "B.Mask" user)');
  out.push('    (39 "F.Mask" user)');
  out.push('    (40 "Dwgs.User" user "User.Drawings")');
  out.push('    (41 "Cmts.User" user "User.Comments")');
  out.push('    (44 "Edge.Cuts" user)');
  out.push('    (45 "Margin" user)');
  out.push('    (46 "B.CrtYd" user "B.Courtyard")');
  out.push('    (47 "F.CrtYd" user "F.Courtyard")');
  out.push('    (48 "B.Fab" user)');
  out.push('    (49 "F.Fab" user)');
  out.push('  )');
  out.push('  (setup (pad_to_mask_clearance 0) (allow_soldermask_bridges_in_footprints no))');
  out.push('  (net 0 "")');
  for (const [name, code] of netCode) out.push(`  (net ${code} ${q(name)})`);

  const sheetFile = `${projectName}.kicad_sch`;
  for (const part of design.parts) {
    const padNets = new Map<string, string>();
    for (const p of part.pads) if (p.net && !padNets.has(p.number)) padNets.set(p.number, p.net);
    out.push(footprintSexpr(part, netCode, padNets, sheetFile));
  }

  out.push(
    `  (gr_rect (start 0 0) (end ${num(W)} ${num(H)}) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts") (uuid ${q(uuidFrom(`edge:${projectName}`))}))`,
  );
  for (const t of design.layout.traces) {
    const code = netCode.get(t.net) ?? 0;
    const layer = t.layer === 'F' ? 'F.Cu' : 'B.Cu';
    for (let i = 0; i + 1 < t.pts.length; i++) {
      const [a, b] = [t.pts[i], t.pts[i + 1]];
      out.push(
        `  (segment (start ${num(a[0])} ${num(a[1])}) (end ${num(b[0])} ${num(b[1])}) (width ${num(t.width)}) (layer ${q(layer)}) (net ${code}) (uuid ${q(uuidFrom(`seg:${t.id}:${i}`))}))`,
      );
    }
  }
  for (const v of design.layout.vias) {
    out.push(
      `  (via ${at(v.x, v.y)} (size ${num(v.size)}) (drill ${num(v.drill)}) (layers "F.Cu" "B.Cu") (net ${netCode.get(v.net) ?? 0}) (uuid ${q(uuidFrom(`via:${v.id}`))}))`,
    );
  }
  out.push(')');
  return out.join('\n') + '\n';
}
