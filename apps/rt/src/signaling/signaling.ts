import { DurableObject } from "cloudflare:workers";
import type { RtEnv } from "../env";

export class Signaling extends DurableObject<RtEnv> {}
