import * as replay from "./events/listeners/session-replay-listener";
import { registerReplay } from "./events/replay-source";

registerReplay(replay);

export { default } from "./sdk";
export type * from "./sdk";
