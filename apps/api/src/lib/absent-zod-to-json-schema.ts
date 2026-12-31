// `wrangler.jsonc` aliases `zod-to-json-schema` to this empty module. hono-openapi imports that
// package only for zod 3 schemas, but in a way esbuild cannot bundle when it is not installed.
export {};
