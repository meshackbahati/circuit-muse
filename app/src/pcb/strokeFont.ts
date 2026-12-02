/**
 * Tiny stroke font for silkscreen text in Gerber files (Gerber has no
 * fonts: text must be drawn as lines). Glyphs sit on a 4 x 6 grid, y down;
 * each glyph is polylines of "xy" digit pairs, separated by '|'.
 */
import type { Pt } from './types';

const GLYPHS: Record<string, string> = {
  A: '06 02 20 42 46|04 44',
  B: '06 00 30 41 42 33 03|33 44 45 36 06',
  C: '41 30 10 01 05 16 36 45',
  D: '00 06 26 44 42 20 00',
  E: '40 00 06 46|03 33',
  F: '40 00 06|03 33',
  G: '41 30 10 01 05 16 36 45 43 23',
  H: '00 06|40 46|03 43',
  I: '10 30|20 26|16 36',
  J: '30 35 26 16 05',
  K: '00 06|40 03 46',
  L: '00 06 46',
  M: '06 00 23 40 46',
  N: '06 00 46 40',
  O: '10 30 41 45 36 16 05 01 10',
  P: '06 00 30 41 42 33 03',
  Q: '10 30 41 45 36 16 05 01 10|24 46',
  R: '06 00 30 41 42 33 03|23 46',
  S: '41 30 10 01 02 13 33 44 45 36 16 05',
  T: '00 40|20 26',
  U: '00 05 16 36 45 40',
  V: '00 26 40',
  W: '00 16 23 36 40',
  X: '00 46|40 06',
  Y: '00 23 40|23 26',
  Z: '00 40 06 46',
  '0': '10 30 41 45 36 16 05 01 10|05 41',
  '1': '11 20 26|16 36',
  '2': '01 10 30 41 42 06 46',
  '3': '01 10 30 41 42 33 13|33 44 45 36 16 05',
  '4': '30 04 44|30 36',
  '5': '40 00 03 33 44 45 36 06',
  '6': '41 30 10 01 05 16 36 45 44 33 03',
  '7': '00 40 16',
  '8': '10 30 41 42 33 13 02 01 10|13 04 05 16 36 45 44 33',
  '9': '43 13 02 01 10 30 41 45 36 16 05',
  '-': '03 43',
  '+': '03 43|21 25',
  '.': '16 26',
  _: '06 46',
  '/': '06 40',
  '(': '30 12 14 36',
  ')': '10 32 34 16',
  ':': '22 23|25 26',
  '=': '02 42|04 44',
  '?': '01 10 30 41 42 23 24|26 26',
};

const ADVANCE = 6;

/** Text width in mm for a given cap height. */
export function strokeTextWidth(text: string, height: number): number {
  const u = height / 6;
  return Math.max(0, text.length * ADVANCE - 2) * u;
}

/**
 * Polylines (mm) for `text` with cap height `height`, centred on (cx, cy).
 * `mirror` flips it left-right (bottom-side text).
 */
export function strokeText(text: string, cx: number, cy: number, height: number, mirror = false): Pt[][] {
  const u = height / 6;
  const w = strokeTextWidth(text, height);
  const x0 = cx - w / 2;
  const y0 = cy - height / 2;
  const out: Pt[][] = [];
  [...text.toUpperCase()].forEach((ch, i) => {
    if (ch === ' ') return;
    const g = GLYPHS[ch] ?? '00 40 46 06 00';
    for (const poly of g.split('|')) {
      const pts: Pt[] = poly.split(' ').map((pair) => {
        const gx = i * ADVANCE + Number(pair[0]);
        const x = x0 + gx * u;
        return [mirror ? 2 * cx - x : x, y0 + Number(pair[1]) * u];
      });
      if (pts.length === 1) pts.push([pts[0][0] + u * 0.01, pts[0][1]]);
      out.push(pts);
    }
  });
  return out;
}
