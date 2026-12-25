export type HealthStatus = "ok" | "fail" | "skip";

export interface HealthzBody {
  version: string;
  runtime: "cloudflare" | "selfhost";
  checks: Record<string, HealthStatus>;
}

type Check = () => Promise<boolean>;

const STANDARD_CHECKS = ["postgres", "blobs", "queue"];
const CHECK_TIMEOUT_MS = 5000;

async function runCheck(check: Check): Promise<HealthStatus> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), CHECK_TIMEOUT_MS);
  });
  try {
    return (await Promise.race([check(), timeout])) === true ? "ok" : "fail";
  } catch {
    return "fail";
  } finally {
    clearTimeout(timer);
  }
}

/** Shallow unless the URL has deep=1. 200 when no check is "fail", otherwise 503. Checks named postgres, blobs and queue are always present. */
export async function healthz(
  request: Request,
  env: { VERSION?: { id: string }; QJ_VERSION?: string; QJ_RUNTIME: string },
  checks: Record<string, Check> = {},
): Promise<Response> {
  const deep = new URL(request.url).searchParams.get("deep") === "1";
  const names = [...new Set([...STANDARD_CHECKS, ...Object.keys(checks)])];
  const results = await Promise.all(
    names.map(async (name): Promise<[string, HealthStatus]> => {
      const check = checks[name];
      return [name, deep && check ? await runCheck(check) : "skip"];
    }),
  );

  const body: HealthzBody = {
    version: env.VERSION?.id || env.QJ_VERSION || "dev",
    runtime: env.QJ_RUNTIME as HealthzBody["runtime"],
    checks: Object.fromEntries(results),
  };
  return new Response(JSON.stringify(body), {
    status: results.some(([, status]) => status === "fail") ? 503 : 200,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}
