import { DurableObject } from "cloudflare:workers";
import type { RtEnv } from "../env";

export class WorkspaceMeter extends DurableObject<RtEnv> {}
