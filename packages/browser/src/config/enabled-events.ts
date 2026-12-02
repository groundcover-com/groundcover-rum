// `options.enabledEvents`: empty or missing turns every event on.
export function isEventEnabled(enabledEvents: readonly string[] | undefined, name: string): boolean {
  return !enabledEvents || enabledEvents.length === 0 || enabledEvents.includes(name);
}
