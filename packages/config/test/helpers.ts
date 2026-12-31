import { existsSync, readFileSync } from "node:fs";
import { posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, expect } from "vitest";
import { parse } from "yaml";

/** Absolute path of the repository root. Every `rel` below is relative to it. */
export const repoRoot: string = fileURLToPath(new URL("../../../", import.meta.url));

/** The directory of this package, relative to the root and with forward slashes. */
const packageDir = relative(repoRoot, fileURLToPath(new URL("../", import.meta.url)))
  .split(sep)
  .join("/");

/** Every path the test file that imported this module has asked a helper for. */
const asked = new Set<string>();

/**
 * Asked for, but no file with content: whether the checkout is a repository decides which tests
 * have something to check.
 */
const NOT_FILES = new Set([".git"]);

export function exists(rel: string): boolean {
  asked.add(rel);
  return existsSync(resolve(repoRoot, rel));
}

export function readText(rel: string): string {
  asked.add(rel);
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

/**
 * The paths among `rels` that no input of this package's `test` task in turbo.json covers. Turbo
 * replays a cached pass while no input has changed, so a file the tests read without it being an
 * input can change and the tests never run on it.
 */
export function notInputs(rels: Iterable<string>): string[] {
  const task = `${readJson(`${packageDir}/package.json`).name}#test`;
  const inputs: string[] | undefined = readJson("turbo.json").tasks[task]?.inputs;
  if (!inputs) throw new Error(`turbo.json: the task ${task} lists no inputs`);
  const covers = inputs.map(inputPattern);
  return [...new Set([...rels].map((rel) => posix.normalize(rel)))]
    .filter((rel) => !NOT_FILES.has(rel) && !covers.some((pattern) => pattern.test(rel)))
    .sort();
}

/**
 * One entry of `inputs` as a pattern for paths from the root. `$TURBO_DEFAULT$` is every file of
 * the package that git does not ignore; here it stands for the whole package directory.
 */
function inputPattern(input: string): RegExp {
  const glob =
    input === "$TURBO_DEFAULT$"
      ? `${packageDir}/**`
      : input.startsWith("$TURBO_ROOT$/")
        ? input.slice("$TURBO_ROOT$/".length)
        : `${packageDir}/${input}`;
  // Only what the inputs use. Anything else, a negation above all, must not be half understood.
  if (/[!?[\]{}\\]/.test(glob)) throw new Error(`turbo.json: cannot judge the input ${input}`);
  // `**` stands for any number of directories, and at the end for all that is below; `*` stays
  // inside one name.
  const source = glob.split("/").map((segment, i, all) => {
    const last = i === all.length - 1;
    if (segment === "**") return last ? ".*" : "(?:[^/]+/)*";
    const name = segment
      .split("*")
      .map((literal) => literal.replace(/[.+^$()|]/g, "\\$&"))
      .join("[^/]*");
    return last ? name : `${name}/`;
  });
  return new RegExp(`^${source.join("")}$`);
}

// Runs after the tests of every file that imports this module, on the paths that file asked for.
afterAll(() => {
  expect(
    notInputs(asked),
    "read by these tests without being an input of their task in turbo.json",
  ).toEqual([]);
});
