/**
 * Basic-kit parts that own their pointer while the simulation runs
 * (clicked / pressed / dragged), so the canvas must not start a drag or
 * open the property dialog for them. Kept apart from the Web Component
 * module so it can be imported without defining any elements.
 */
export const BASIC_INTERACTIVE_TAGS: ReadonlySet<string> = new Set([
  'circuit-muse-switch-spst',
  'circuit-muse-switch-knife',
  'circuit-muse-switch-spdt',
  'circuit-muse-push-make',
  'circuit-muse-push-break',
  'circuit-muse-rheostat',
]);
