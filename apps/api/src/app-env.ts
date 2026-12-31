import type { Auth, Principal } from "@quincejam/auth";
import type { Db, DbMode } from "@quincejam/db";
import type { Logger } from "@quincejam/log";
import type { ApiEnv } from "./env";

export type AppEnv = {
  Bindings: ApiEnv;
  Variables: {
    reqId: string;
    log: Logger;
    principal: Principal | null;
    db: (mode: DbMode) => Db;
    auth: Auth;
  };
};
