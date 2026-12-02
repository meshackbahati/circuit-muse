/**
 * Runs the autorouter off the UI thread, so a big board does not freeze
 * the editor while it routes.
 */
import { autoroute, type RouteOptions } from './router';
import type { PcbDesign } from './types';

self.onmessage = (e: MessageEvent<{ design: PcbDesign; options: RouteOptions }>) => {
  try {
    const result = autoroute(e.data.design, e.data.options);
    (self as unknown as Worker).postMessage({ ok: true, result });
  } catch (err) {
    (self as unknown as Worker).postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
