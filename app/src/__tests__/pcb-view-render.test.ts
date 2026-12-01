// @vitest-environment jsdom
/**
 * Opening the PCB view must not loop. With nothing to place (empty canvas,
 * or only parts without a footprint) syncLayout used to return a fresh
 * layout every render and the view saved it each time: React error #185.
 */
import { describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createElement } from 'react';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { usePcbStore } from '../pcb/store';
import { syncLayout } from '../pcb/design';
import { buildSchematicNetlist } from '../schematic/netlist';
import { getExampleById } from '../data/examples';
import { loadExample } from '../utils/loadExample';
import PcbView from '../pcb/PcbView';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function mount() {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  const errors: unknown[] = [];
  const onErr = (e: ErrorEvent) => errors.push(e.error);
  window.addEventListener('error', onErr);
  await act(async () => {
    root.render(createElement(PcbView, { onClose: () => undefined }));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 50));
  });
  window.removeEventListener('error', onErr);
  root.unmount();
  el.remove();
  return errors;
}

describe('PCB view opens without looping', () => {
  it('syncLayout keeps the stored layout when there is nothing to place', () => {
    const nl = buildSchematicNetlist({ boards: [], components: [], wires: [] });
    const first = syncLayout(nl, null);
    expect(syncLayout(nl, first)).toBe(first);
  });

  it('renders on an empty canvas', async () => {
    usePcbStore.getState().setLayout(null);
    useSimulatorStore.setState({ boards: [], components: [], wires: [] } as never);
    expect(await mount()).toEqual([]);
  });

  it('renders for an example and settles', async () => {
    usePcbStore.getState().setLayout(null);
    await loadExample(getExampleById('traffic-light')!);
    expect(await mount()).toEqual([]);
    const a = usePcbStore.getState().layout;
    expect(a && Object.keys(a.parts).length).toBeGreaterThan(0);
  });
});
