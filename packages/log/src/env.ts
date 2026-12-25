export interface CommonVars {
  QJ_RUNTIME: "cloudflare" | "selfhost";
  QJ_ENV: "production" | "staging" | "development" | "test" | "selfhost";
  QJ_VERSION?: string; // fallback when VERSION is absent (self-host: the image tag)
  QJ_SINGLE_HOST?: "true" | "false";
  PUBLIC_WEB_URL: string; // https://quincejam.com, https://staging.quincejam.com, http://localhost:5173
  PUBLIC_API_URL: string; // https://api.quincejam.com, or <web>/api in single-host and dev. No trailing slash.
  PUBLIC_RT_URL: string; // https://rt.quincejam.com, or <web>/rt in single-host and dev. No trailing slash.
  SELFHOST?: "1";
  SELFHOST_PLAN?: string;
  SENTRY_DSN?: string; // secret, optional
  INTERNAL_TOKEN?: string; // secret, staging and development only (section 6.4)
  VERSION?: WorkerVersionMetadata;
  METRICS?: AnalyticsEngineDataset;
}
