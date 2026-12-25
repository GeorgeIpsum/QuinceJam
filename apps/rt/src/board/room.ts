import { DurableObject } from "cloudflare:workers";
import type { RtEnv } from "../env";

export class BoardRoom extends DurableObject<RtEnv> {}
