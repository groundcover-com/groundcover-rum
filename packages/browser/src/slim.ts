import { registerReplayLoader } from "./events/replay-source";

registerReplayLoader(() => import("./events/listeners/session-replay-listener"));

export { default } from "./sdk";
export type * from "./sdk";
