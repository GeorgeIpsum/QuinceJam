import { workersProject } from "@quincejam/config/vitest/workers";
import { type Request, Response } from "miniflare";

/** Stands in for a sibling Worker and reports what the front door forwarded to it. */
const echo = (svc: string) => async (request: Request) => {
  const url = new URL(request.url);
  return Response.json({
    svc,
    path: url.pathname,
    search: url.search,
    method: request.method,
    body: await request.text(),
    reqId: request.headers.get("X-QJ-Request-Id"),
  });
};

export default workersProject({
  wranglerConfigPath: "./wrangler.jsonc",
  miniflare: { serviceBindings: { API: echo("api"), RT: echo("rt"), JOBS: echo("jobs") } },
});
