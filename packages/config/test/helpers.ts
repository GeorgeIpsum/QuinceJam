import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { parse } from "yaml";

/** Absolute path of the repository root. Every `rel` below is relative to it. */
export const repoRoot: string = fileURLToPath(new URL("../../../", import.meta.url));

export function exists(rel: string): boolean {
  return existsSync(resolve(repoRoot, rel));
}

export function readText(rel: string): string {
  return readFileSync(resolve(repoRoot, rel), "utf8");
}

// biome-ignore lint/suspicious/noExplicitAny: tests assert on untyped file content
export function readJson(rel: string): any {
  return JSON.parse(readText(rel));
}

// biome-ignore lint/suspicious/noExplicitAny: tests assert on untyped file content
export function readJsonc(rel: string): any {
  const { config, error } = ts.parseConfigFileTextToJson(rel, readText(rel));
  if (error) throw new Error(`${rel}: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`);
  return config;
}

// biome-ignore lint/suspicious/noExplicitAny: tests assert on untyped file content
export function readYaml(rel: string): any {
  return parse(readText(rel));
}
