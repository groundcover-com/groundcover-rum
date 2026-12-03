// `options.enabledEvents`, on every platform: empty or missing turns every
// event on; otherwise only the events it names.
export function isEventEnabled(enabledEvents: readonly string[] | undefined, name: string): boolean {
  return !enabledEvents || enabledEvents.length === 0 || enabledEvents.includes(name);
}
