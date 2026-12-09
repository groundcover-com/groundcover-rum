// An in-memory Web Locks manager for unit tests (happy-dom has none). Exclusive
// locks only: granted in request order, `ifAvailable` answers null when held,
// and a lock goes when its callback's promise settles. `holdElsewhere` stands
// for another live page holding a lock.
type Callback = (lock: { name: string; mode: "exclusive" } | null) => unknown;

export class FakeLockManager {
  private readonly held = new Set<string>();
  private readonly queues = new Map<string, Array<() => void>>();
  private readonly external = new Map<string, () => void>();

  request(name: string, optionsOrCallback: { ifAvailable?: boolean } | Callback, maybeCallback?: Callback): Promise<unknown> {
    const options = typeof optionsOrCallback === "function" ? {} : optionsOrCallback;
    const callback = (typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback)!;
    if (!this.held.has(name)) return this.grant(name, callback);
    if (options.ifAvailable) return Promise.resolve().then(() => callback(null));
    return new Promise((resolve, reject) => {
      const queue = this.queues.get(name) ?? [];
      queue.push(() => this.grant(name, callback).then(resolve, reject));
      this.queues.set(name, queue);
    });
  }

  /** For tests: an error `query()` rejects with. */
  queryError: Error | null = null;
  private queryGate: Promise<void> | null = null;

  // Answers with what's held when it resolves, as a browser does.
  query = async (): Promise<{ held: Array<{ name: string; mode: string }>; pending: never[] }> => {
    if (this.queryError) throw this.queryError;
    await this.queryGate;
    return { held: [...this.held].map((name) => ({ name, mode: "exclusive" })), pending: [] };
  };

  /** `query()` doesn't answer until the returned function is called. */
  holdQuery(): () => void {
    let open!: () => void;
    this.queryGate = new Promise<void>((resolve) => (open = resolve));
    return () => {
      this.queryGate = null;
      open();
    };
  }

  isHeld(name: string): boolean {
    return this.held.has(name);
  }

  /** Another live page holds `name` until `releaseElsewhere`. */
  holdElsewhere(name: string): void {
    void this.request(name, () => new Promise<void>((release) => this.external.set(name, release)));
  }

  releaseElsewhere(name: string): void {
    this.external.get(name)?.();
    this.external.delete(name);
  }

  private grant(name: string, callback: Callback): Promise<unknown> {
    this.held.add(name);
    const done = () => {
      this.held.delete(name);
      const next = this.queues.get(name)?.shift();
      next?.();
    };
    return Promise.resolve()
      .then(() => callback({ name, mode: "exclusive" }))
      .then(
        (value) => {
          done();
          return value;
        },
        (error) => {
          done();
          throw error;
        }
      );
  }
}

/** Puts `locks` on `navigator`; returns a function that takes it off. */
export function installFakeLocks(locks: FakeLockManager): () => void {
  const saved = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  return () => {
    if (saved) Object.defineProperty(navigator, "locks", saved);
    else delete (navigator as unknown as Record<string, unknown>).locks;
  };
}

/** Lets granted locks' callbacks and the work after them run. */
export async function settleLocks(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}
