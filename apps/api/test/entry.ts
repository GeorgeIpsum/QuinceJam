import { DurableObject } from "cloudflare:workers";

export { default } from "../src/index";

export class FakeBoardRoom extends DurableObject {}
export class FakeWorkspaceMeter extends DurableObject {}
export class FakeSignaling extends DurableObject {}
