import { sentryDurableObject, withSentry } from "@quincejam/log";
import { createRtApp } from "./app";
import { BoardRoom as BoardRoomClass } from "./board/room";
import type { RtEnv } from "./env";
import { WorkspaceMeter as WorkspaceMeterClass } from "./meter/meter";
import { Signaling as SignalingClass } from "./signaling/signaling";

export const BoardRoom = sentryDurableObject(BoardRoomClass);
export const WorkspaceMeter = sentryDurableObject(WorkspaceMeterClass);
export const Signaling = sentryDurableObject(SignalingClass);

export default withSentry<RtEnv, ExportedHandler<RtEnv>>({
  fetch: (req, env, ctx) => createRtApp().fetch(req, env, ctx),
});
