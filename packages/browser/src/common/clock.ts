// A performance-timeline time as ms since the epoch, from the wall clock now.
// `timeOrigin + time` would fall behind by every second the machine has slept
// since the page loaded: the performance clock stops in sleep on most systems.
export function epochMs(time: number): number {
  return Date.now() - (performance.now() - time);
}
