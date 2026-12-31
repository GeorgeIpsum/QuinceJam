import type { CommonVars } from "@quincejam/log";

export interface WebEnv extends CommonVars {
  ASSETS: Fetcher;
  API?: Fetcher; // service binding to qj-api: development and self-host only
  RT?: Fetcher; // service binding to qj-rt: development and self-host only
  JOBS?: Fetcher; // service binding to qj-jobs: development and self-host only
}
