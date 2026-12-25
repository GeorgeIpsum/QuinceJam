import { getRequestId, healthz, REQUEST_ID_HEADER, withSentry } from "@quincejam/log";
import type { WebEnv } from "./env";

const SERVICE_PREFIXES = [
  ["/api", "API"],
  ["/rt", "RT"],
  ["/jobs", "JOBS"],
] as const;

function runtimeConfig(env: WebEnv): Response {
  return Response.json(
    {
      api_url: env.PUBLIC_API_URL,
      rt_url: env.PUBLIC_RT_URL,
      web_url: env.PUBLIC_WEB_URL,
      version: env.VERSION?.id || env.QJ_VERSION || "dev",
      runtime: env.QJ_RUNTIME,
    },
    { headers: { "cache-control": "no-store" } },
  );
}

/** Sends the request to a sibling Worker, which never sees the front-door prefix. */
function forward(service: Fetcher, prefix: string, request: Request): Promise<Response> {
  const target = new URL(request.url);
  target.pathname = target.pathname.slice(prefix.length) || "/";
  const forwarded = new Request(target, request);
  forwarded.headers.set(REQUEST_ID_HEADER, getRequestId(request));
  return service.fetch(forwarded);
}

export default withSentry<WebEnv, ExportedHandler<WebEnv>>({
  async fetch(request, env) {
    const { pathname } = new URL(request.url);

    if (request.method === "GET" && pathname === "/healthz") return healthz(request, env);
    if (request.method === "GET" && pathname === "/.well-known/quincejam.json") {
      return runtimeConfig(env);
    }

    for (const [prefix, binding] of SERVICE_PREFIXES) {
      if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) continue;
      const service = env[binding];
      if (!service) {
        return Response.json({ code: "NOT_FOUND", message: "Not found" }, { status: 404 });
      }
      return forward(service, prefix, request);
    }

    return env.ASSETS.fetch(request);
  },
});
