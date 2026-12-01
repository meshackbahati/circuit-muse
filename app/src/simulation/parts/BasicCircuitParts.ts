/**
 * Runtime behaviour for the basic-electricity kit (no microcontroller).
 *
 *  - switches / push buttons / rheostat: user input → property change → re-solve
 *  - solar cell + bench supply: SensorControlPanel sliders → property change
 *  - bulbs, motor, buzzer, heater, fuse, sources: read the solved voltages /
 *    currents and update the element (glow, spin, sound, blown, SHORT badge)
 *
 * Electrical models live in simulation/spice/basicCircuitModel.ts.
 */
import { PartSimulationRegistry } from './PartSimulationRegistry';
import { emitPropertyChange } from './partUtils';
import { useElectricalStore } from '../../store/useElectricalStore';
import { useSimulatorStore } from '../../store/useSimulatorStore';
import { registerSensorUpdate, unregisterSensorUpdate } from '../SensorUpdateRegistry';
import { requestElectricalResolve } from '../spice/electricalResolveHook';
import { clearLatches, isLatched, onLatchChange, setLatched } from '../spice/basicLatch';
import { ToneVoice } from '../audio/soundEngine';
import {
  BASIC_SOURCE_IDS,
  BUZZER_MIN_VOLTS,
  bulbBrightness,
  bulbRating,
  bulbResistance,
  bulbShouldBlow,
  fuseRating,
  heaterParams,
  isShorted,
  motorParams,
  motorSpeed,
  sourceParams,
  supplyParams,
} from '../spice/basicCircuitModel';

type El = HTMLElement & Record<string, unknown>;
const NEG = '−';

/** Same rule DynamicComponent uses: is the circuit live and clickable? */
function simLive(): boolean {
  const s = useSimulatorStore.getState();
  if (s.running || s.boards.some((b) => b.running)) return true;
  return s.boards.length === 0 && !useElectricalStore.getState().paused;
}

function props(id: string): Record<string, unknown> {
  const c = useSimulatorStore.getState().components.find((x) => x.id === id);
  return (c?.properties ?? {}) as Record<string, unknown>;
}

function pinVolts(id: string, pinName: string): number | null {
  const { pinNetMap, nodeVoltages } = useElectricalStore.getState();
  const net = pinNetMap.get(`${id}:${pinName}`);
  if (!net) return null;
  if (net === '0') return 0;
  const v = nodeVoltages[net];
  return Number.isFinite(v) ? v : null;
}

/** V(a) − V(b); 0 when either pin is unwired or unsolved. */
function across(id: string, a: string, b: string): number {
  const va = pinVolts(id, a);
  const vb = pinVolts(id, b) ?? (b === NEG ? pinVolts(id, '-') : null);
  return va === null || vb === null ? 0 : va - vb;
}

function branch(name: string): number | null {
  const v = useElectricalStore.getState().branchCurrents[name.toLowerCase()];
  return Number.isFinite(v) ? v : null;
}

/** Re-run `update` on every new solve and every latch change. */
function watch(update: () => void): () => void {
  const unsubStore = useElectricalStore.subscribe((s, p) => {
    if (s.nodeVoltages !== p.nodeVoltages || s.branchCurrents !== p.branchCurrents) update();
  });
  const unsubLatch = onLatchChange(update);
  update();
  return () => {
    unsubStore();
    unsubLatch();
  };
}

function blow(id: string): void {
  if (simLive() && setLatched(id)) requestElectricalResolve();
}

// Stop (board-less pause) repairs every blown bulb / fuse.
useElectricalStore.subscribe((s, p) => {
  if (s.paused && !p.paused) {
    clearLatches();
    requestElectricalResolve();
  }
});

// ── Sources: SHORT badge ───────────────────────────────────────────────────

for (const id of BASIC_SOURCE_IDS) {
  PartSimulationRegistry.register(id, {
    attachEvents: (element, _sim, _pin, componentId) => {
      const el = element as El;
      return watch(() => {
        const p = sourceParams(id, props(componentId));
        const i = branch(`v_${componentId}`);
        el.warning = !!p && i !== null && isShorted(i, p.emf, p.r);
      });
    },
  });
}

// ── Bench supply: live readout + panel sliders ─────────────────────────────

PartSimulationRegistry.register('bench-supply', {
  attachEvents: (element, _sim, _pin, componentId) => {
    const el = element as El;
    registerSensorUpdate(componentId, (values) => {
      for (const key of ['voltage', 'currentLimit'] as const) {
        if (key in values) emitPropertyChange(componentId, key, String(values[key]));
      }
    });
    const stop = watch(() => {
      const { limit } = supplyParams(props(componentId));
      const clamp = branch(`v_${componentId}`);
      el.outV = across(componentId, '+', NEG);
      if (clamp === null) {
        el.outI = 0;
        el.cc = false;
        return;
      }
      el.outI = Math.max(0, limit - clamp);
      el.cc = clamp < limit * 0.001;
    });
    return () => {
      stop();
      unregisterSensorUpdate(componentId);
    };
  },
});

PartSimulationRegistry.register('solar-cell', {
  attachEvents: (_element, _sim, _pin, componentId) => {
    registerSensorUpdate(componentId, (values) => {
      if ('light' in values) emitPropertyChange(componentId, 'light', values.light);
    });
    return () => unregisterSensorUpdate(componentId);
  },
});

// ── Bulbs ─────────────────────────────────────────────────────────────────

for (const id of ['bulb', 'bulb-torch']) {
  PartSimulationRegistry.register(id, {
    attachEvents: (element, _sim, _pin, componentId) => {
      const el = element as El;
      return watch(() => {
        const pr = props(componentId);
        if (isLatched(componentId)) {
          el.blown = true;
          el.glow = 0;
          return;
        }
        const v = across(componentId, '1', '2');
        const power = (v * v) / bulbResistance(id, pr);
        const rated = bulbRating(id, pr).p;
        el.blown = false;
        el.glow = Math.round(bulbBrightness(power, rated) * 100) / 100;
        if (bulbShouldBlow(power, rated)) blow(componentId);
      });
    },
  });
}

// ── Fuse ──────────────────────────────────────────────────────────────────

PartSimulationRegistry.register('fuse', {
  attachEvents: (element, _sim, _pin, componentId) => {
    const el = element as El;
    return watch(() => {
      if (isLatched(componentId)) {
        el.blown = true;
        return;
      }
      el.blown = false;
      const i = branch(`v_${componentId}_sense`);
      if (i !== null && Math.abs(i) > fuseRating(props(componentId))) blow(componentId);
    });
  },
});

// ── Motor, buzzer, heater ─────────────────────────────────────────────────

PartSimulationRegistry.register('dc-motor', {
  attachEvents: (element, _sim, _pin, componentId) => {
    const el = element as El;
    return watch(() => {
      const s = motorSpeed(across(componentId, '1', '2'), motorParams(props(componentId)).rated);
      el.speed = Math.round(s * 20) / 20;
    });
  },
});

PartSimulationRegistry.register('buzzer-dc', {
  attachEvents: (element, _sim, _pin, componentId) => {
    const el = element as El;
    const voice = new ToneVoice();
    const stop = watch(() => {
      const on = across(componentId, '+', NEG) >= BUZZER_MIN_VOLTS && simLive();
      el.sounding = on;
      if (on && !voice.playing) voice.play(2300, 0.35);
      else if (!on && voice.playing) voice.stop();
    });
    return () => {
      stop();
      voice.stop();
    };
  },
});

PartSimulationRegistry.register('heater', {
  attachEvents: (element, _sim, _pin, componentId) => {
    const el = element as El;
    return watch(() => {
      const { r, p } = heaterParams(props(componentId));
      const v = across(componentId, '1', '2');
      el.glow = Math.round(((v * v) / r / p) * 20) / 20;
    });
  },
});

// ── Switches ──────────────────────────────────────────────────────────────

for (const id of ['switch-spst', 'switch-knife', 'switch-spdt']) {
  PartSimulationRegistry.register(id, {
    attachEvents: (element, _sim, _pin, componentId) => {
      const onClick = () => {
        if (!simLive()) return;
        const cur = props(componentId).value;
        const closed = cur === 1 || cur === '1' || cur === true;
        emitPropertyChange(componentId, 'value', closed ? 0 : 1);
      };
      element.addEventListener('click', onClick);
      return () => element.removeEventListener('click', onClick);
    },
  });
}

for (const id of ['push-make', 'push-break']) {
  PartSimulationRegistry.register(id, {
    attachEvents: (element, _sim, _pin, componentId) => {
      let down = false;
      const press = () => {
        if (!simLive() || down) return;
        down = true;
        emitPropertyChange(componentId, 'pressed', true);
      };
      const release = () => {
        if (!down) return;
        down = false;
        emitPropertyChange(componentId, 'pressed', false);
      };
      element.addEventListener('pointerdown', press);
      element.addEventListener('pointerup', release);
      element.addEventListener('pointerleave', release);
      element.addEventListener('pointercancel', release);
      return () => {
        release();
        element.removeEventListener('pointerdown', press);
        element.removeEventListener('pointerup', release);
        element.removeEventListener('pointerleave', release);
        element.removeEventListener('pointercancel', release);
      };
    },
  });
}

// Rheostat: press and drag along the body to move the slider.
PartSimulationRegistry.register('rheostat', {
  attachEvents: (element, _sim, _pin, componentId) => {
    let dragging = false;
    let last = -1;
    const setFrom = (e: PointerEvent) => {
      const box = element.getBoundingClientRect();
      if (box.width <= 0) return;
      // Track spans x = 14…106 of the 120 px body.
      const frac = ((e.clientX - box.left) / box.width) * 120;
      const pos = Math.round(Math.min(100, Math.max(0, ((frac - 14) / 92) * 100)));
      if (pos === last) return;
      last = pos;
      emitPropertyChange(componentId, 'position', String(pos));
    };
    const down = (e: PointerEvent) => {
      if (!simLive()) return;
      dragging = true;
      element.setPointerCapture?.(e.pointerId);
      setFrom(e);
    };
    const move = (e: PointerEvent) => {
      if (dragging) setFrom(e);
    };
    const up = () => {
      dragging = false;
    };
    element.addEventListener('pointerdown', down);
    element.addEventListener('pointermove', move);
    element.addEventListener('pointerup', up);
    element.addEventListener('pointercancel', up);
    return () => {
      element.removeEventListener('pointerdown', down);
      element.removeEventListener('pointermove', move);
      element.removeEventListener('pointerup', up);
      element.removeEventListener('pointercancel', up);
    };
  },
});
