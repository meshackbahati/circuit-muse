/**
 * BasicCircuitElements.ts — Web Components for the basic-electricity kit.
 *
 * Plain SVG strings, no filters (cheap on low-end laptops). Each element
 * stores its user properties (set by DynamicComponent) and its live state
 * (set by simulation/parts/BasicCircuitParts.ts) and repaints only when one
 * of them actually changes.
 *
 * Pin coordinates are listed in each class's `pinInfo`.
 */

type Pin = { name: string; x: number; y: number; number: number; signals: string[] };
const pin = (name: string, x: number, y: number, number: number): Pin => ({ name, x, y, number, signals: [] });

const NEG = '−';
const LEAD = '#6b6b6b';
const INK = '#2a2a2a';
const STYLE =
  ':host{display:inline-block;line-height:0}text{font-family:system-ui,sans-serif}' +
  '@keyframes spin{to{transform:rotate(360deg)}}.rot{transform-box:fill-box;transform-origin:center}';

const n = (v: unknown, d: number) => {
  const x = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
  return Number.isFinite(x) ? x : d;
};
/** Escape a user-supplied string before it goes into SVG markup. */
const esc = (v: unknown) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const isOn = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true';
const svgOpen = (w: number, h: number) =>
  `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" xmlns="http://www.w3.org/2000/svg">`;

/** Small red warning badge (triangle + text) for overloaded sources. */
function warnBadge(x: number, y: number, label = 'SHORT'): string {
  return `<g><rect x="${x}" y="${y}" width="44" height="13" rx="3" fill="#c62828"/>
    <path d="M${x + 4} ${y + 11} l4 -8 l4 8z" fill="#ffeb3b"/>
    <text x="${x + 14}" y="${y + 10}" font-size="8" font-weight="700" fill="#fff">${label}</text></g>`;
}

abstract class KitElement extends HTMLElement {
  protected p: Record<string, unknown> = {};
  abstract readonly pinInfo: Pin[];
  protected abstract svg(): string;

  connectedCallback(): void {
    this.paint();
  }

  protected paint(): void {
    if (!this.isConnected) return;
    const root = this.shadowRoot ?? this.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${STYLE}</style>${this.svg()}`;
  }
}

/** Define repaint-on-change accessors for property / live-state names. */
function accessors(cls: { prototype: KitElement }, names: string[]): void {
  for (const name of names) {
    Object.defineProperty(cls.prototype, name, {
      configurable: true,
      get(this: KitElement) {
        return (this as unknown as { p: Record<string, unknown> }).p[name];
      },
      set(this: KitElement, v: unknown) {
        const store = (this as unknown as { p: Record<string, unknown> }).p;
        if (store[name] === v) return;
        store[name] = v;
        (this as unknown as { paint: () => void }).paint();
      },
    });
  }
}

// ── Cells ─────────────────────────────────────────────────────────────────

interface CellLook {
  w: number;
  h: number;
  jacket: string;
  band: string;
  label: string;
  volts: string;
}

const CELL_LOOKS: Record<string, CellLook> = {
  'cell-aa': { w: 84, h: 28, jacket: '#1f5fa8', band: '#d9a400', label: 'AA', volts: '1.5V' },
  'cell-aaa': { w: 72, h: 24, jacket: '#5b3fa6', band: '#c0c0c0', label: 'AAA', volts: '1.5V' },
  'cell-c': { w: 84, h: 40, jacket: '#b5541c', band: '#222', label: 'C', volts: '1.5V' },
  'cell-d': { w: 96, h: 48, jacket: '#25704a', band: '#d9a400', label: 'D', volts: '1.5V' },
  'cell-nimh': { w: 84, h: 28, jacket: '#2f8f4e', band: '#e0e0e0', label: 'NiMH', volts: '1.2V' },
  'cell-18650': { w: 96, h: 32, jacket: '#1c2333', band: '#3b82f6', label: '18650', volts: '3.7V' },
};

function makeCell(id: string) {
  const look = CELL_LOOKS[id];
  class Cell extends KitElement {
    readonly pinInfo = [pin(NEG, 0, look.h / 2, 1), pin('+', look.w, look.h / 2, 2)];
    protected svg(): string {
      const { w, h, jacket, band, label } = look;
      const volts = this.p.voltage !== undefined ? `${n(this.p.voltage, 1.5)}V` : look.volts;
      const bodyR = w - 12;
      const warn = isOn(this.p.warning);
      return `${svgOpen(w, h)}
        <line x1="0" y1="${h / 2}" x2="6" y2="${h / 2}" stroke="${LEAD}" stroke-width="2"/>
        <line x1="${bodyR + 4}" y1="${h / 2}" x2="${w}" y2="${h / 2}" stroke="${LEAD}" stroke-width="2"/>
        <rect x="${bodyR}" y="${h / 2 - h * 0.18}" width="6" height="${h * 0.36}" rx="1.5" fill="#bdbdbd" stroke="${INK}" stroke-width="0.8"/>
        <rect x="5" y="1" width="${bodyR - 5}" height="${h - 2}" rx="${h * 0.18}" fill="${jacket}" stroke="${warn ? '#e53935' : INK}" stroke-width="${warn ? 2.5 : 1}"/>
        <rect x="${bodyR - 14}" y="1" width="10" height="${h - 2}" fill="${band}" opacity="0.9"/>
        <rect x="7" y="3" width="${bodyR - 26}" height="${h * 0.16}" rx="2" fill="#fff" opacity="0.18"/>
        <text x="11" y="${h / 2 + 4}" font-size="12" font-weight="700" fill="#fff">${NEG}</text>
        <text x="${bodyR - 9}" y="${h / 2 + 4}" text-anchor="middle" font-size="11" font-weight="700" fill="${band === '#222' ? '#fff' : '#111'}">+</text>
        <text x="${(bodyR + 4) / 2}" y="${h / 2 + 3.5}" text-anchor="middle" font-size="${h < 30 ? 8 : 10}" font-weight="700" fill="#fff">${label} ${volts}</text>
        ${warn ? warnBadge(6, 0) : ''}
      </svg>`;
    }
  }
  accessors(Cell, ['voltage', 'internalResistance', 'warning']);
  return Cell;
}

class CoinCell extends KitElement {
  readonly pinInfo = [pin(NEG, 0, 24, 1), pin('+', 48, 24, 2)];
  protected svg(): string {
    const warn = isOn(this.p.warning);
    return `${svgOpen(48, 48)}
      <circle cx="24" cy="24" r="19" fill="#c9c9c9" stroke="${warn ? '#e53935' : '#555'}" stroke-width="${warn ? 3 : 2}"/>
      <circle cx="24" cy="24" r="14" fill="#dedede" stroke="#9e9e9e"/>
      <line x1="0" y1="24" x2="5" y2="24" stroke="${LEAD}" stroke-width="2"/>
      <line x1="43" y1="24" x2="48" y2="24" stroke="${LEAD}" stroke-width="2"/>
      <text x="24" y="21" text-anchor="middle" font-size="7" font-weight="700" fill="#333">CR2032</text>
      <text x="24" y="31" text-anchor="middle" font-size="7" fill="#333">+ 3V</text>
      ${warn ? warnBadge(2, 34) : ''}
    </svg>`;
  }
}
accessors(CoinCell, ['voltage', 'internalResistance', 'warning']);

class CellPack extends KitElement {
  readonly pinInfo = [pin(NEG, 0, 32, 1), pin('+', 104, 32, 2)];
  protected svg(): string {
    const cells = Math.min(4, Math.max(1, Math.round(n(this.p.cells, 2))));
    const warn = isOn(this.p.warning);
    const slot = 80 / cells;
    let body = '';
    for (let i = 0; i < cells; i++) {
      const x = 12 + i * slot;
      const up = i % 2 === 0;
      body += `<rect x="${x + 2}" y="12" width="${slot - 4}" height="40" rx="4" fill="#1f5fa8"/>
        <rect x="${x + 2}" y="${up ? 12 : 46}" width="${slot - 4}" height="6" fill="#d9a400"/>
        <text x="${x + slot / 2}" y="35" text-anchor="middle" font-size="9" font-weight="700" fill="#fff">AA</text>`;
    }
    return `${svgOpen(104, 64)}
      <rect x="6" y="6" width="92" height="52" rx="5" fill="#1b1b1b" stroke="${warn ? '#e53935' : '#000'}" stroke-width="${warn ? 3 : 1}"/>
      ${body}
      <line x1="0" y1="32" x2="8" y2="32" stroke="#222" stroke-width="3"/>
      <line x1="96" y1="32" x2="104" y2="32" stroke="#d32f2f" stroke-width="3"/>
      <text x="8" y="62" font-size="8" fill="#333">${NEG}</text>
      <text x="92" y="62" font-size="8" fill="#c62828">+</text>
      <text x="52" y="62" text-anchor="middle" font-size="8" font-weight="700" fill="#333">${(cells * 1.5).toFixed(1)} V</text>
      ${warn ? warnBadge(30, 0) : ''}
    </svg>`;
  }
}
accessors(CellPack, ['cells', 'warning']);

class LeadAcid extends KitElement {
  readonly pinInfo = [pin(NEG, 26, 0, 1), pin('+', 74, 0, 2)];
  protected svg(): string {
    const v = n(this.p.voltage, 6);
    const warn = isOn(this.p.warning);
    return `${svgOpen(100, 68)}
      <rect x="18" y="0" width="16" height="10" rx="2" fill="#222"/>
      <rect x="66" y="0" width="16" height="10" rx="2" fill="#b71c1c"/>
      <rect x="4" y="8" width="92" height="58" rx="5" fill="#37474f" stroke="${warn ? '#e53935' : '#111'}" stroke-width="${warn ? 3 : 1}"/>
      <rect x="4" y="8" width="92" height="12" rx="5" fill="#263238"/>
      <text x="26" y="34" text-anchor="middle" font-size="14" font-weight="700" fill="#fff">${NEG}</text>
      <text x="74" y="34" text-anchor="middle" font-size="14" font-weight="700" fill="#ff8a80">+</text>
      <text x="50" y="54" text-anchor="middle" font-size="12" font-weight="700" fill="#fff">${v} V</text>
      <text x="50" y="63" text-anchor="middle" font-size="7" fill="#b0bec5">LEAD-ACID</text>
      ${warn ? warnBadge(28, 22) : ''}
    </svg>`;
  }
}
accessors(LeadAcid, ['voltage', 'internalResistance', 'warning']);

class BenchSupply extends KitElement {
  readonly pinInfo = [pin('+', 36, 84, 1), pin(NEG, 76, 84, 2)];
  protected svg(): string {
    const v = n(this.p.voltage, 3);
    const lim = n(this.p.currentLimit, 1);
    const shownV = this.p.outV !== undefined ? n(this.p.outV, v) : v;
    const shownI = this.p.outI !== undefined ? n(this.p.outI, 0) : 0;
    const cc = isOn(this.p.cc);
    return `${svgOpen(112, 84)}
      <rect x="2" y="2" width="108" height="72" rx="6" fill="#263238" stroke="#111"/>
      <rect x="10" y="10" width="92" height="30" rx="3" fill="#0b2e14"/>
      <text x="14" y="24" font-family="monospace" font-size="12" font-weight="700" fill="#69f06b">${shownV.toFixed(2)}V</text>
      <text x="14" y="36" font-family="monospace" font-size="10" fill="#ffca28">${shownI.toFixed(3)}A</text>
      <text x="98" y="22" text-anchor="end" font-size="8" fill="${cc ? '#ff5252' : '#4caf50'}" font-weight="700">${cc ? 'CC' : 'CV'}</text>
      <text x="98" y="36" text-anchor="end" font-size="7" fill="#90a4ae">lim ${lim}A</text>
      <circle cx="26" cy="56" r="7" fill="#455a64" stroke="#90a4ae"/><line x1="26" y1="56" x2="26" y2="50" stroke="#fff" stroke-width="1.5"/>
      <circle cx="54" cy="56" r="7" fill="#455a64" stroke="#90a4ae"/><line x1="54" y1="56" x2="59" y2="52" stroke="#fff" stroke-width="1.5"/>
      <circle cx="36" cy="74" r="6" fill="#d32f2f" stroke="#111"/>
      <circle cx="76" cy="74" r="6" fill="#111" stroke="#777"/>
      <line x1="36" y1="78" x2="36" y2="84" stroke="#d32f2f" stroke-width="2.5"/>
      <line x1="76" y1="78" x2="76" y2="84" stroke="#222" stroke-width="2.5"/>
      <text x="88" y="60" font-size="7" fill="#90a4ae">DC PSU</text>
    </svg>`;
  }
}
accessors(BenchSupply, ['voltage', 'currentLimit', 'outV', 'outI', 'cc']);

class SolarCell extends KitElement {
  readonly pinInfo = [pin(NEG, 0, 32, 1), pin('+', 100, 32, 2)];
  protected svg(): string {
    const light = Math.min(100, Math.max(0, n(this.p.light, 100)));
    let grid = '';
    for (let i = 1; i < 4; i++) grid += `<line x1="${8 + i * 21}" y1="10" x2="${8 + i * 21}" y2="54" stroke="#93c5fd" stroke-width="0.8"/>`;
    grid += '<line x1="8" y1="32" x2="92" y2="32" stroke="#93c5fd" stroke-width="0.8"/>';
    return `${svgOpen(100, 64)}
      <line x1="0" y1="32" x2="8" y2="32" stroke="#222" stroke-width="2"/>
      <line x1="92" y1="32" x2="100" y2="32" stroke="#d32f2f" stroke-width="2"/>
      <rect x="8" y="10" width="84" height="44" rx="2" fill="#1e3a8a" stroke="#cbd5e1" stroke-width="2"/>
      ${grid}
      <circle cx="86" cy="8" r="7" fill="#fbbf24" opacity="${0.25 + (0.75 * light) / 100}"/>
      <text x="50" y="62" text-anchor="middle" font-size="8" fill="#333">light ${light}%</text>
      <text x="3" y="28" font-size="8" fill="#333">${NEG}</text><text x="93" y="28" font-size="8" fill="#c62828">+</text>
    </svg>`;
  }
}
accessors(SolarCell, ['light']);

// ── Bulbs ─────────────────────────────────────────────────────────────────

function bulbSvg(glow: number, blown: boolean, label: string): string {
  const g = Math.max(0, Math.min(1.6, glow));
  const lit = !blown && g > 0.02;
  const k = Math.min(1, g);
  // Filament colour: dull red when dim → orange → near-white when at rating.
  const fil = !lit ? '#5d5d5d' : k < 0.35 ? '#c0392b' : k < 0.75 ? '#ff8f00' : '#fff3c4';
  const halo = lit
    ? `<circle cx="32" cy="30" r="${24 + 10 * Math.min(1.6, g)}" fill="url(#halo)" opacity="${Math.min(1, 0.25 + 0.75 * k)}"/>`
    : '';
  const glass = blown ? '#d7d7d7' : lit ? `rgba(255,236,150,${0.25 + 0.6 * k})` : 'rgba(230,240,248,0.55)';
  const filament = blown
    ? '<path d="M26 32 l2 -3 l2 3 l1 2" fill="none" stroke="#444" stroke-width="1.2"/><path d="M38 32 l-2 -3 l-1 4" fill="none" stroke="#444" stroke-width="1.2"/><circle cx="32" cy="22" r="5" fill="#555" opacity="0.25"/>'
    : `<path d="M26 32 l2 -4 l2 4 l2 -4 l2 4 l2 -4 l2 4" fill="none" stroke="${fil}" stroke-width="${lit ? 1.8 : 1.2}"/>`;
  return `<defs><radialGradient id="halo"><stop offset="0" stop-color="#fff7c2"/><stop offset="0.45" stop-color="#ffd54f" stop-opacity="0.75"/><stop offset="1" stop-color="#ffb300" stop-opacity="0"/></radialGradient></defs>
    ${halo}
    <path d="M24 50 C24 44 12 40 12 28 A20 20 0 1 1 52 28 C52 40 40 44 40 50 Z" fill="${glass}" stroke="#8a9aa6" stroke-width="1.2"/>
    <path d="M18 22 A14 14 0 0 1 28 12" fill="none" stroke="#fff" stroke-width="2" opacity="0.7"/>
    <line x1="27" y1="50" x2="26" y2="32" stroke="#777" stroke-width="1"/>
    <line x1="37" y1="50" x2="38" y2="32" stroke="#777" stroke-width="1"/>
    ${filament}
    <rect x="23" y="49" width="18" height="15" rx="2" fill="#b8b8b8" stroke="#6d6d6d"/>
    <path d="M23 53 h18 M23 57 h18 M23 61 h18" stroke="#8a8a8a" stroke-width="1"/>
    <rect x="6" y="63" width="52" height="17" rx="3" fill="#3e2c23" stroke="#1e1410"/>
    <circle cx="12" cy="72" r="3.2" fill="#d4a017" stroke="#6b5200"/>
    <circle cx="52" cy="72" r="3.2" fill="#d4a017" stroke="#6b5200"/>
    <line x1="0" y1="72" x2="9" y2="72" stroke="${LEAD}" stroke-width="2"/>
    <line x1="55" y1="72" x2="64" y2="72" stroke="${LEAD}" stroke-width="2"/>
    <text x="32" y="76" text-anchor="middle" font-size="7.5" fill="#f5e6c8">${label}</text>`;
}

function makeBulb(scale: number, defV: string, defP: string) {
  const W = Math.round(64 * scale);
  const H = Math.round(84 * scale);
  class Bulb extends KitElement {
    readonly pinInfo = [pin('1', 0, Math.round(72 * scale), 1), pin('2', W, Math.round(72 * scale), 2)];
    protected svg(): string {
      const v = esc(this.p.ratedVoltage ?? defV);
      const pw = esc(this.p.ratedPower ?? defP);
      const label = pw === 'auto' || pw === '' ? `${v}V` : `${v}V ${pw}W`;
      return `${svgOpen(W, H)}<g transform="scale(${scale})">${bulbSvg(n(this.p.glow, 0), isOn(this.p.blown), label)}</g></svg>`;
    }
  }
  accessors(Bulb, ['ratedVoltage', 'ratedPower', 'glow', 'blown']);
  return Bulb;
}

// ── Motor, buzzer, heater ─────────────────────────────────────────────────

class DcMotor extends KitElement {
  readonly pinInfo = [pin('1', 24, 56, 1), pin('2', 56, 56, 2)];
  protected svg(): string {
    const s = n(this.p.speed, 0);
    const spin =
      Math.abs(s) > 0.01
        ? `animation:spin ${(0.6 / Math.max(0.15, Math.abs(s))).toFixed(2)}s linear infinite${s < 0 ? ' reverse' : ''}`
        : '';
    return `${svgOpen(80, 56)}
      <rect x="10" y="6" width="52" height="38" rx="9" fill="#a7a9ac" stroke="#5f6368"/>
      <rect x="10" y="6" width="12" height="38" rx="5" fill="#8a8c8f"/>
      <rect x="62" y="22" width="14" height="6" rx="1" fill="#cfd2d6" stroke="#5f6368"/>
      <g class="rot" style="${spin}">
        <circle cx="40" cy="25" r="13" fill="#eceff1" stroke="#455a64" stroke-width="1.5"/>
        <path d="M40 12 L43 25 L40 38 L37 25 Z" fill="#e53935"/>
        <circle cx="40" cy="25" r="2.5" fill="#455a64"/>
      </g>
      <line x1="24" y1="44" x2="24" y2="56" stroke="#d32f2f" stroke-width="2"/>
      <line x1="56" y1="44" x2="56" y2="56" stroke="#222" stroke-width="2"/>
      <text x="17" y="54" font-size="8" fill="#c62828">+</text>
      <text x="40" y="54" text-anchor="middle" font-size="7" fill="#333">M</text>
    </svg>`;
  }
}
accessors(DcMotor, ['ratedVoltage', 'resistance', 'speed']);

class BuzzerDc extends KitElement {
  readonly pinInfo = [pin('+', 16, 52, 1), pin(NEG, 36, 52, 2)];
  protected svg(): string {
    const on = isOn(this.p.sounding);
    const waves = on
      ? '<path d="M44 10 q6 8 0 16" fill="none" stroke="#f57c00" stroke-width="2"/><path d="M48 6 q10 12 0 24" fill="none" stroke="#f57c00" stroke-width="1.5"/>'
      : '';
    return `${svgOpen(52, 52)}
      <circle cx="26" cy="20" r="17" fill="#1b1b1b" stroke="#000"/>
      <circle cx="26" cy="20" r="11" fill="#2c2c2c"/>
      <circle cx="26" cy="20" r="3" fill="#000"/>
      <text x="10" y="11" font-size="9" fill="#ff5252" font-weight="700">+</text>
      ${waves}
      <line x1="16" y1="36" x2="16" y2="52" stroke="#d32f2f" stroke-width="2"/>
      <line x1="36" y1="36" x2="36" y2="52" stroke="#222" stroke-width="2"/>
    </svg>`;
  }
}
accessors(BuzzerDc, ['sounding']);

class Heater extends KitElement {
  readonly pinInfo = [pin('1', 0, 16, 1), pin('2', 88, 16, 2)];
  protected svg(): string {
    const g = Math.min(1.5, Math.max(0, n(this.p.glow, 0)));
    const col = g < 0.15 ? '#6d6d6d' : g < 0.5 ? '#8e2b1d' : g < 0.9 ? '#d84315' : '#ff9800';
    let coil = '';
    for (let i = 0; i < 9; i++) coil += `<ellipse cx="${18 + i * 6.5}" cy="16" rx="3.4" ry="9" fill="none" stroke="${col}" stroke-width="2"/>`;
    return `${svgOpen(88, 32)}
      <rect x="4" y="6" width="8" height="20" rx="2" fill="#efebe9" stroke="#8d6e63"/>
      <rect x="76" y="6" width="8" height="20" rx="2" fill="#efebe9" stroke="#8d6e63"/>
      ${g > 0.4 ? `<rect x="14" y="4" width="60" height="24" rx="10" fill="#ff7043" opacity="${Math.min(0.45, g * 0.3)}"/>` : ''}
      ${coil}
      <line x1="0" y1="16" x2="4" y2="16" stroke="${LEAD}" stroke-width="2"/>
      <line x1="84" y1="16" x2="88" y2="16" stroke="${LEAD}" stroke-width="2"/>
    </svg>`;
  }
}
accessors(Heater, ['resistance', 'ratedPower', 'glow']);

// ── Switches, fuse, rheostat ──────────────────────────────────────────────

const terminal = (x: number, y: number) =>
  `<circle cx="${x}" cy="${y}" r="4" fill="#c9a227" stroke="#5c4a00"/><circle cx="${x}" cy="${y}" r="1.4" fill="#5c4a00"/>`;

class SwitchSpst extends KitElement {
  readonly pinInfo = [pin('1', 0, 30, 1), pin('2', 64, 30, 2)];
  protected svg(): string {
    const closed = isOn(this.p.value);
    const lever = closed
      ? '<line x1="12" y1="30" x2="52" y2="30" stroke="#37474f" stroke-width="4" stroke-linecap="round"/>'
      : '<line x1="12" y1="30" x2="46" y2="10" stroke="#37474f" stroke-width="4" stroke-linecap="round"/>';
    return `${svgOpen(64, 40)}
      <rect x="4" y="22" width="56" height="16" rx="3" fill="#eceff1" stroke="#90a4ae"/>
      <line x1="0" y1="30" x2="8" y2="30" stroke="${LEAD}" stroke-width="2"/>
      <line x1="56" y1="30" x2="64" y2="30" stroke="${LEAD}" stroke-width="2"/>
      ${terminal(12, 30)}${terminal(52, 30)}
      ${lever}
      <text x="32" y="12" text-anchor="middle" font-size="8" font-weight="700" fill="${closed ? '#2e7d32' : '#9e9e9e'}">${closed ? 'ON' : 'OFF'}</text>
    </svg>`;
  }
}
accessors(SwitchSpst, ['value']);

class SwitchKnife extends KitElement {
  readonly pinInfo = [pin('1', 0, 30, 1), pin('2', 80, 30, 2)];
  protected svg(): string {
    const closed = isOn(this.p.value);
    const blade = closed
      ? '<rect x="14" y="25" width="54" height="5" rx="1" fill="#c77d3a" stroke="#7a4a1d"/><rect x="58" y="21" width="16" height="7" rx="3" fill="#212121"/>'
      : '<g transform="rotate(-38 16 28)"><rect x="14" y="25" width="54" height="5" rx="1" fill="#c77d3a" stroke="#7a4a1d"/><rect x="58" y="21" width="16" height="7" rx="3" fill="#212121"/></g>';
    return `${svgOpen(80, 40)}
      <rect x="4" y="26" width="72" height="12" rx="2" fill="#a1887f" stroke="#6d4c41"/>
      <line x1="0" y1="30" x2="8" y2="30" stroke="${LEAD}" stroke-width="2"/>
      <line x1="72" y1="30" x2="80" y2="30" stroke="${LEAD}" stroke-width="2"/>
      <rect x="12" y="22" width="6" height="10" fill="#c77d3a" stroke="#7a4a1d"/>
      <rect x="62" y="22" width="6" height="10" fill="#c77d3a" stroke="#7a4a1d"/>
      ${blade}
    </svg>`;
  }
}
accessors(SwitchKnife, ['value']);

function makePush(normallyClosed: boolean) {
  class Push extends KitElement {
    readonly pinInfo = [pin('1', 0, 30, 1), pin('2', 64, 30, 2)];
    protected svg(): string {
      const pressed = isOn(this.p.pressed);
      const conducting = normallyClosed ? !pressed : pressed;
      const barY = normallyClosed ? (pressed ? 36 : 31) : pressed ? 27 : 18;
      const capY = normallyClosed ? (pressed ? 6 : 2) : pressed ? 8 : 2;
      return `${svgOpen(64, 40)}
        <line x1="0" y1="30" x2="12" y2="30" stroke="${LEAD}" stroke-width="2"/>
        <line x1="52" y1="30" x2="64" y2="30" stroke="${LEAD}" stroke-width="2"/>
        ${terminal(14, 30)}${terminal(50, 30)}
        <line x1="32" y1="${capY + 8}" x2="32" y2="${barY}" stroke="#555" stroke-width="2"/>
        <rect x="12" y="${barY - 2}" width="40" height="4" rx="1.5" fill="${conducting ? '#c9a227' : '#9e9e9e'}"/>
        <rect x="22" y="${capY}" width="20" height="9" rx="3" fill="${normallyClosed ? '#1565c0' : '#c62828'}" stroke="#222"/>
        <text x="32" y="39" text-anchor="middle" font-size="6.5" fill="#555">${normallyClosed ? 'PUSH-BREAK' : 'PUSH-MAKE'}</text>
      </svg>`;
    }
  }
  accessors(Push, ['pressed']);
  return Push;
}

class SwitchSpdt extends KitElement {
  readonly pinInfo = [pin('COM', 0, 26, 1), pin('A', 72, 10, 2), pin('B', 72, 42, 3)];
  protected svg(): string {
    const toB = isOn(this.p.value);
    return `${svgOpen(72, 52)}
      <rect x="4" y="4" width="62" height="44" rx="4" fill="#eceff1" stroke="#90a4ae"/>
      <line x1="0" y1="26" x2="10" y2="26" stroke="${LEAD}" stroke-width="2"/>
      <line x1="60" y1="10" x2="72" y2="10" stroke="${LEAD}" stroke-width="2"/>
      <line x1="60" y1="42" x2="72" y2="42" stroke="${LEAD}" stroke-width="2"/>
      ${terminal(12, 26)}${terminal(58, 10)}${terminal(58, 42)}
      <line x1="12" y1="26" x2="54" y2="${toB ? 40 : 12}" stroke="#37474f" stroke-width="4" stroke-linecap="round"/>
      <text x="62" y="22" font-size="7" font-weight="700" fill="${toB ? '#9e9e9e' : '#2e7d32'}">A</text>
      <text x="62" y="36" font-size="7" font-weight="700" fill="${toB ? '#2e7d32' : '#9e9e9e'}">B</text>
    </svg>`;
  }
}
accessors(SwitchSpdt, ['value']);

class Fuse extends KitElement {
  readonly pinInfo = [pin('1', 0, 12, 1), pin('2', 72, 12, 2)];
  protected svg(): string {
    const blown = isOn(this.p.blown);
    const rating = esc(this.p.rating ?? '1');
    const wire = blown
      ? '<path d="M18 12 h12 l3 -3" fill="none" stroke="#555" stroke-width="1.3"/><path d="M54 12 h-12 l-3 3" fill="none" stroke="#555" stroke-width="1.3"/><ellipse cx="36" cy="12" rx="9" ry="5" fill="#3e3e3e" opacity="0.35"/>'
      : '<line x1="18" y1="12" x2="54" y2="12" stroke="#757575" stroke-width="1.3"/>';
    return `${svgOpen(72, 24)}
      <line x1="0" y1="12" x2="8" y2="12" stroke="${LEAD}" stroke-width="2"/>
      <line x1="64" y1="12" x2="72" y2="12" stroke="${LEAD}" stroke-width="2"/>
      <rect x="14" y="4" width="44" height="16" rx="3" fill="${blown ? 'rgba(200,200,200,0.7)' : 'rgba(225,240,250,0.7)'}" stroke="#90a4ae"/>
      ${wire}
      <rect x="6" y="3" width="10" height="18" rx="2" fill="#cfd8dc" stroke="#78909c"/>
      <rect x="56" y="3" width="10" height="18" rx="2" fill="#cfd8dc" stroke="#78909c"/>
      <text x="36" y="22.5" text-anchor="middle" font-size="6" fill="${blown ? '#c62828' : '#455a64'}">${blown ? 'BLOWN' : `${rating}A`}</text>
    </svg>`;
  }
}
accessors(Fuse, ['rating', 'blown']);

class Rheostat extends KitElement {
  readonly pinInfo = [pin('A', 0, 38, 1), pin('B', 120, 38, 2), pin('W', 120, 8, 3)];
  protected svg(): string {
    const pos = Math.min(100, Math.max(0, n(this.p.position, 50))) / 100;
    const r = n(this.p.resistance, 50);
    const sx = 14 + pos * 92;
    let coil = '';
    for (let x = 16; x <= 104; x += 4) coil += `<line x1="${x}" y1="30" x2="${x + 2}" y2="46" stroke="#8d6e63" stroke-width="1.2"/>`;
    return `${svgOpen(120, 48)}
      <rect x="10" y="30" width="100" height="16" rx="8" fill="#efe6dc" stroke="#8d6e63"/>
      ${coil}
      <rect x="6" y="6" width="108" height="4" rx="1" fill="#9e9e9e" stroke="#616161"/>
      <rect x="${sx - 6}" y="4" width="12" height="28" rx="2" fill="#263238"/>
      <rect x="${sx - 4}" y="0" width="8" height="6" rx="2" fill="#e53935"/>
      <line x1="0" y1="38" x2="10" y2="38" stroke="${LEAD}" stroke-width="2"/>
      <line x1="110" y1="38" x2="120" y2="38" stroke="${LEAD}" stroke-width="2"/>
      <line x1="114" y1="8" x2="120" y2="8" stroke="${LEAD}" stroke-width="2"/>
      <text x="2" y="30" font-size="7" fill="#333">A</text>
      <text x="113" y="30" font-size="7" fill="#333">B</text>
      <text x="111" y="18" font-size="7" fill="#333">W</text>
      <text x="60" y="27" text-anchor="middle" font-size="7" fill="#5d4037">${Math.round(pos * r)} Ω</text>
    </svg>`;
  }
}
accessors(Rheostat, ['position', 'resistance']);

// ── Registration ──────────────────────────────────────────────────────────

function def(tag: string, cls: CustomElementConstructor) {
  if (typeof customElements !== 'undefined' && !customElements.get(tag)) customElements.define(tag, cls);
}

for (const id of Object.keys(CELL_LOOKS)) def(`circuit-muse-${id}`, makeCell(id));
def('circuit-muse-cell-cr2032', CoinCell);
def('circuit-muse-cell-pack', CellPack);
def('circuit-muse-lead-acid-battery', LeadAcid);
def('circuit-muse-bench-supply', BenchSupply);
def('circuit-muse-solar-cell', SolarCell);
def('circuit-muse-bulb', makeBulb(1, '2.5', 'auto'));
def('circuit-muse-bulb-torch', makeBulb(0.75, '2.5', '0.3'));
def('circuit-muse-dc-motor', DcMotor);
def('circuit-muse-buzzer-dc', BuzzerDc);
def('circuit-muse-heater', Heater);
def('circuit-muse-switch-spst', SwitchSpst);
def('circuit-muse-switch-knife', SwitchKnife);
def('circuit-muse-push-make', makePush(false));
def('circuit-muse-push-break', makePush(true));
def('circuit-muse-switch-spdt', SwitchSpdt);
def('circuit-muse-fuse', Fuse);
def('circuit-muse-rheostat', Rheostat);
