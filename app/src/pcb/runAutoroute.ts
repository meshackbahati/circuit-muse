/**
 * Autoroute in a Web Worker when the runtime allows it, else on the main
 * thread (tests, very old webviews).
 */
import type { RouteOptions, RouteResult } from './router';
import type { PcbDesign } from './types';

export async function runAutoroute(design: PcbDesign, options: RouteOptions): Promise<RouteResult> {
  if (typeof Worker !== 'undefined') {
    try {
      return await new Promise<RouteResult>((resolve, reject) => {
        const worker = new Worker(new URL('./router.worker.ts', import.meta.url), { type: 'module' });
        const done = () => worker.terminate();
        worker.onmessage = (e: MessageEvent<{ ok: boolean; result?: RouteResult; error?: string }>) => {
          done();
          if (e.data.ok && e.data.result) resolve(e.data.result);
          else reject(new Error(e.data.error || 'autorouter failed'));
        };
        worker.onerror = (e) => {
          done();
          reject(new Error(e.message || 'worker error'));
        };
        worker.postMessage({ design, options });
      });
    } catch (err) {
      console.warn('[pcb] autorouter worker failed, routing on the main thread', err);
    }
  }
  const { autoroute } = await import('./router');
  return autoroute(design, options);
}
