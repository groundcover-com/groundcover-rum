// `options.enabledEvents`: empty or missing turns every event on.
export function isEventEnabled(enabledEvents: readonly string[] | undefined, name: string): boolean {
  return !enabledEvents || enabledEvents.length === 0 || enabledEvents.includes(name);
}

// Hangs and INP attribution read Long Animation Frames, whose entries credit
// the function the browser called.
export function readsLongAnimationFrames(enabledEvents: readonly string[] | undefined): boolean {
  return isEventEnabled(enabledEvents, "hangs") || isEventEnabled(enabledEvents, "performance");
}
