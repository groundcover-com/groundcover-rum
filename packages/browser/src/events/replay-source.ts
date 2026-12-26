type ReplayModule = typeof import("./listeners/session-replay-listener");
type ReplayLoader = () => Promise<ReplayModule>;

let listener: ReplayModule["SessionReplayListener"] | undefined;
let loader: ReplayLoader | undefined;
let loading: Promise<void> | undefined;

// Keep import() in the slim entry so the default build can be bundled as one script.
export function registerReplayLoader(load: ReplayLoader) {
  loader = load;
}

export function registerReplay(module: ReplayModule | { default: ReplayModule }) {
  // Native import() exposes the CommonJS chunk's exports under default.
  const replay = "SessionReplayListener" in module ? module : module.default;
  if (typeof replay?.SessionReplayListener !== "function") {
    throw new Error("Replay module is missing SessionReplayListener");
  }
  listener = replay.SessionReplayListener;
}

export function getReplayListener() {
  return listener;
}

export function loadReplayListener(): Promise<void> {
  if (!loader) return Promise.reject(new Error("No replay loader registered"));
  return loading ??= loader()
    .then(registerReplay)
    .catch((error) => {
      // A later explicit start can retry a failed download.
      loading = undefined;
      throw error;
    });
}
