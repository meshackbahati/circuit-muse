/**
 * Latched "broken" state for basic-kit parts — a blown bulb filament or a
 * blown fuse stays open-circuit until the simulation is stopped / reset.
 *
 * Pure module (no store imports) so the SPICE mappers can read it. The
 * runtime part handlers set latches and clear them on Stop.
 */
const latched = new Set<string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) fn();
}

export function isLatched(componentId: string): boolean {
  return latched.has(componentId);
}

/** Mark a part as blown. Returns true if this call changed the state. */
export function setLatched(componentId: string): boolean {
  if (latched.has(componentId)) return false;
  latched.add(componentId);
  notify();
  return true;
}

/** Repair everything (Stop / load / reset). */
export function clearLatches(): void {
  if (latched.size === 0) return;
  latched.clear();
  notify();
}

export function onLatchChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
