import { execFileSync, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { exists, readText, readYaml, repoRoot } from "./helpers";

const ADVISORIES = "https://github.com/GeorgeIpsum/QuinceJam/security/advisories/new";

type Update = {
  "package-ecosystem": string;
  directory?: string;
  directories?: string[];
  schedule: unknown;
  cooldown: Record<string, number>;
  groups: Record<
    string,
    { patterns: string[]; "exclude-patterns"?: string[]; "update-types"?: string[] }
  >;
};

describe(".github/dependabot.yml", () => {
  const updates: Update[] = readYaml(".github/dependabot.yml").updates;
  const SEMVER = ["npm", "cargo", "gomod"]; // the ecosystems whose cooldown takes the semver-* keys
  const dirsOf = (ecosystem: string) =>
    updates
      .filter((u) => u["package-ecosystem"] === ecosystem)
      .flatMap((u) => u.directories ?? [u.directory]);

  it("watches every ecosystem of the repository from the directory of its manifest", () => {
    expect(updates.map((u) => `${u["package-ecosystem"]} ${u.directory}`).sort()).toEqual([
      "cargo /",
      "devcontainers /",
      "docker /dev/postgres",
      "docker-compose /dev",
      "github-actions /",
      "gomod /",
      "npm /",
      "rust-toolchain /",
    ]);
    for (const manifest of [
      "Cargo.lock",
      ".devcontainer/devcontainer.json",
      "dev/postgres/Dockerfile",
      "dev/compose.yml",
      ".github/workflows/ci.yml",
      "go.work", // Dependabot reads the workspace file and updates every module it lists
      "pnpm-lock.yaml",
      "rust-toolchain.toml",
    ]) {
      expect(exists(manifest), manifest).toBe(true);
    }
  });

  it("checks weekly and proposes a version only after 7 days, 14 for a major", () => {
    for (const u of updates) {
      const ecosystem = u["package-ecosystem"];
      expect(u.schedule, ecosystem).toEqual({ interval: "weekly" });
      expect(u.cooldown, ecosystem).toEqual(
        SEMVER.includes(ecosystem)
          ? {
              "default-days": 7,
              "semver-major-days": 14,
              "semver-minor-days": 7,
              "semver-patch-days": 7,
            }
          : { "default-days": 7 },
      );
    }
  });

  it("groups all updates of an ecosystem, and only minor and patch where versions are SemVer", () => {
    for (const u of updates) {
      const ecosystem = u["package-ecosystem"];
      const groups = Object.values(u.groups);
      expect(groups, ecosystem).toHaveLength(1);
      expect(groups[0]?.patterns, ecosystem).toEqual(["*"]);
      expect(groups[0]?.["update-types"], ecosystem).toEqual(
        SEMVER.includes(ecosystem) ? ["minor", "patch"] : undefined,
      );
    }
  });

  it("keeps the frozen versions out of the grouped pull request, not out of Dependabot", () => {
    // A frozen version is pinned by a conformance test, so its update fails CI on purpose. In
    // the group it would hold up every other update; alone it waits for a decision. `ignore`
    // would also stop its security updates, so no dependency of these ecosystems is ignored.
    const of = (ecosystem: string) => updates.find((u) => u["package-ecosystem"] === ecosystem);
    expect(Object.values(of("npm")?.groups ?? {})[0]?.["exclude-patterns"]).toEqual([
      "workerd",
      "miniflare",
      "@cloudflare/workers-types",
      "loro-crdt",
    ]);
    expect(Object.values(of("cargo")?.groups ?? {})[0]?.["exclude-patterns"]).toEqual([
      "loro",
      "wasm-bindgen",
    ]);
    const catalog = readYaml("pnpm-workspace.yaml").catalog;
    for (const name of Object.values(of("npm")?.groups ?? {})[0]?.["exclude-patterns"] ?? []) {
      expect(catalog[name], name).toBeDefined();
    }
    expect(readText("Cargo.toml")).toMatch(/^loro = "=\d+\.\d+\.\d+"$/m);
    // The wasm-bindgen CLI is installed at the version of the crate in Cargo.lock, so an update
    // of the crate fails `verify` until the CI step, the devcontainer and CONTRIBUTING.md follow.
    expect(readText("Cargo.toml")).toMatch(/^wasm-bindgen = "\d+\.\d+\.\d+"$/m);
    expect(readText(".github/workflows/ci.yml")).toContain(
      'if [ "$locked" != "$WASM_BINDGEN_VERSION" ]; then',
    );
    for (const ecosystem of ["npm", "cargo", "gomod"]) {
      expect(of(ecosystem)).not.toHaveProperty("ignore");
    }
  });

  // A source archive has no index to list: the two tests below then check nothing.
  const tracked = exists(".git")
    ? execFileSync("git", ["ls-files"], { cwd: repoRoot, encoding: "utf8" })
        .split("\n")
        .filter(Boolean)
    : [];
  // The file names Dependabot's docker and docker-compose fetchers match.
  const dockerfiles = tracked.filter((f) => /(^|\/)[^/]*(dockerfile|containerfile)[^/]*$/i.test(f));
  const composeFiles = tracked.filter((f) => /(^|\/)(docker-)?compose[^/]*\.ya?ml$/i.test(f));

  it("lists the directory of every tracked Dockerfile and compose file", () => {
    if (!exists(".git")) return;
    const dir = (file: string) => (dirname(file) === "." ? "/" : `/${dirname(file)}`);
    expect(dockerfiles).toContain("dev/postgres/Dockerfile");
    expect(composeFiles).toContain("dev/compose.yml");
    for (const f of dockerfiles) expect(dirsOf("docker"), f).toContain(dir(f));
    for (const f of composeFiles) expect(dirsOf("docker-compose"), f).toContain(dir(f));
  });

  it("finds every image of a tracked Dockerfile or compose file pinned by tag and digest", () => {
    if (!exists(".git")) return;
    // The tag says which release it is; the digest is what gets pulled, so a tag that moves
    // changes nothing until a commit changes the digest.
    const PINNED = /^[^\s@:]+(:\d+)?(\/[^\s@:]+)*:[\w][\w.-]*@sha256:[0-9a-f]{64}$/;
    for (const f of dockerfiles) {
      const lines = readText(f).split("\n");
      const froms = lines.filter((line) => /^FROM\s/i.test(line));
      expect(froms.length, f).toBeGreaterThan(0);
      const stages = froms.flatMap((line) => line.match(/\sAS\s+(\S+)\s*$/i)?.[1] ?? []);
      const local = (image: string) =>
        image === "scratch" || stages.includes(image) || /^\d+$/.test(image);
      const pulled = [
        ...froms.map((line) => line.split(/\s+/).filter((word) => !word.startsWith("--"))[1] ?? ""),
        ...lines.flatMap((line) => [...line.matchAll(/--from=(\S+)/g)].map((m) => m[1] ?? "")),
      ].filter((image) => !local(image));
      for (const image of pulled) expect(image, f).toMatch(PINNED);
    }
    for (const f of composeFiles) {
      type Build = string | { context?: string; dockerfile?: string };
      const services: Record<string, { image?: string; build?: Build }> = readYaml(f).services;
      // An image a service of this file builds is the project's own: no digest exists before
      // the build, and its Dockerfile is checked above.
      const built = Object.values(services).flatMap((s) => (s.build && s.image ? [s.image] : []));
      for (const [name, service] of Object.entries(services)) {
        if (service.build) {
          const build =
            typeof service.build === "string" ? { context: service.build } : service.build;
          const dockerfile = join(
            dirname(f),
            build.context ?? ".",
            build.dockerfile ?? "Dockerfile",
          );
          expect(dockerfiles, `${f}: ${name}`).toContain(dockerfile.replaceAll("\\", "/"));
          continue;
        }
        if (service.image && built.includes(service.image)) continue;
        // `${VAR:-default}`: the default is what runs unless the operator chooses another image.
        const image = (service.image ?? "").replace(/^\$\{[^}:]+:-([^}]+)\}$/, "$1");
        expect(image, `${f}: ${name}`).toMatch(PINNED);
      }
    }
  });
});

describe("security policy files", () => {
  it("send vulnerability reports to the private advisory form", () => {
    expect(readText("SECURITY.md")).toContain(`<${ADVISORIES}>`);
    const chooser = readYaml(".github/ISSUE_TEMPLATE/config.yml");
    expect(chooser.contact_links.map((l: { url: string }) => l.url)).toEqual([ADVISORIES]);
    expect(readText("CONTRIBUTING.md")).toContain("[SECURITY.md](SECURITY.md)");
  });

  it("name one owner for every path", () => {
    const rules = readText(".github/CODEOWNERS")
      .split("\n")
      .filter((l) => l !== "" && !l.startsWith("#"));
    expect(rules).toEqual(["* @GeorgeIpsum"]);
  });

  it("explain in CONTRIBUTING.md every supply-chain setting of pnpm-workspace.yaml", () => {
    const doc = readText("CONTRIBUTING.md");
    const ws = readYaml("pnpm-workspace.yaml");
    for (const setting of [
      "minimumReleaseAge",
      "trustPolicy",
      "blockExoticSubdeps",
      "strictDepBuilds",
      "allowBuilds",
    ]) {
      expect(ws[setting], setting).toBeDefined();
      expect(doc, setting).toContain(`\`${setting}\``);
    }
    for (const phrase of [
      "`minimumReleaseAgeExclude`",
      "`trustPolicyExclude`",
      "pnpm install --frozen-lockfile",
      ".github/dependabot.yml",
      "gh actions-lock",
      ".gitleaks.toml",
      ".gitleaksignore",
      "Commits must be signed",
    ]) {
      expect(doc, phrase).toContain(phrase);
    }
  });

  it("name in CONTRIBUTING.md every CI job, its checks and where an ignore goes", () => {
    const doc = readText("CONTRIBUTING.md");
    for (const job of Object.keys(readYaml(".github/workflows/ci.yml").jobs)) {
      expect(doc, job).toContain(`\`${job}\``);
    }
    for (const phrase of [
      "pnpm audit --audit-level high",
      "pnpm dedupe --check",
      "`govulncheck`",
      "cargo deny --locked check advisories sources",
      "`deny.toml`",
      "`auditConfig.ignoreGhsas`",
      "actionlint",
      "zizmor",
      ".github/zizmor.yml",
      ".github/workflows/actions.lock",
      "gh actions-lock --verify",
      "gitleaks git",
    ]) {
      expect(doc, phrase).toContain(phrase);
    }
  });

  it("ask in the pull request template for the gate, the generated files and the action lock", () => {
    const template = readText(".github/PULL_REQUEST_TEMPLATE.md");
    for (const phrase of [
      "pnpm turbo run lint check test build",
      "pnpm turbo run gen",
      "spec/openapi.json",
      "allowBuilds",
      "gh actions-lock",
      "No secrets",
    ]) {
      expect(template, phrase).toContain(phrase);
    }
  });

  it("contain no em dash", () => {
    for (const file of [
      "SECURITY.md",
      ".github/PULL_REQUEST_TEMPLATE.md",
      ".github/ISSUE_TEMPLATE/config.yml",
      ".github/CODEOWNERS",
      ".github/dependabot.yml",
      ".github/workflows/ci.yml",
      ".github/workflows/actions.lock",
      ".github/zizmor.yml",
      ".gitleaks.toml",
      ".gitleaksignore",
      "CONTRIBUTING.md",
      "deny.toml",
      "pnpm-workspace.yaml",
      "docs/repository-settings.md",
      ".devcontainer/post-create.sh",
    ]) {
      expect(readText(file), file).not.toContain("\u2014");
    }
  });
});

describe("docs/repository-settings.md", () => {
  const SETTINGS = "docs/repository-settings.md";
  const doc = readText(SETTINGS);
  // The JSON body of a write command, found by the text it starts with.
  const body = (start: string) => {
    const line = doc.split("\n").find((l) => l.trim().startsWith(start));
    expect(line, start).toBeDefined();
    return JSON.parse((line ?? "{}").trim());
  };
  const listed = (label: string) => {
    const line = doc.split("\n").find((l) => l.trim().startsWith(`- ${label}:`)) ?? "";
    return [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  };

  it("requires the jobs of ci.yml as status checks, by their names", () => {
    const jobs = Object.keys(readYaml(".github/workflows/ci.yml").jobs);
    const ruleset = body('{"name":"main-pull-requests"');
    const checks = ruleset.rules.find((r: { type: string }) => r.type === "required_status_checks");
    expect(
      checks.parameters.required_status_checks.map((c: { context: string }) => c.context),
    ).toEqual(jobs);
    expect(listed("Required status checks")).toEqual(jobs);
    expect(ruleset.rules.map((r: { type: string }) => r.type)).toContain("pull_request");
    expect(ruleset.enforcement).toBe("active");
    expect(ruleset.conditions.ref_name.include).toEqual(["~DEFAULT_BRANCH"]);
  });

  it("allows every locked action that GitHub does not own, and nothing wider", () => {
    const lock = readYaml(".github/workflows/actions.lock");
    const foreign = [
      ...new Set(
        Object.keys(lock.dependencies)
          .map((key) => key.slice(0, key.indexOf("@")))
          .filter((repo) => !/^(actions|github)\//.test(repo)),
      ),
    ].sort();
    const allowed = body('{"github_owned_allowed"');
    expect(allowed.github_owned_allowed).toBe(true);
    expect(allowed.verified_allowed).toBe(false);
    const patterns: string[] = allowed.patterns_allowed;
    // One repository per pattern, at any ref: a locked dependency is matched by its commit.
    for (const pattern of patterns) expect(pattern).toMatch(/^[\w.-]+\/[\w.-]+@\*$/);
    expect(patterns.map((p) => p.replace(/@\*$/, "").toLowerCase()).sort()).toEqual(foreign);
    expect(listed("Allowed patterns")).toEqual(patterns);
  });

  it("gives a read-back command for every setting of gates A and B", () => {
    const gates = doc.slice(doc.indexOf("## Gate A"), doc.indexOf("## Gate C"));
    const items = gates.split(/\n(?=- \[[ x]\] \*\*)/).slice(1);
    expect(items.length).toBeGreaterThanOrEqual(11);
    for (const item of items) {
      expect(item, item.slice(0, 40)).toMatch(/\n {2}- Read: `gh api /);
    }
    // Nothing here is run by anyone but the owner.
    expect(doc).toContain("**The owner runs the write commands.**");
  });

  it("is where CONTRIBUTING.md and ci.yml send the reader for what GitHub enforces", () => {
    expect(readText("CONTRIBUTING.md")).toContain(`[${SETTINGS}](${SETTINGS})`);
    expect(readText(".github/workflows/ci.yml")).toContain(SETTINGS);
  });
});

describe("gitleaks", () => {
  it("extends the default rules and allowlists by exact value, with the reason", () => {
    const toml = readText(".gitleaks.toml");
    expect(toml).toMatch(/^\[extend\]\nuseDefault = true$/m);
    const allowlists = toml.split("[[allowlists]]").slice(1);
    for (const block of allowlists) {
      expect(block).toMatch(/^description = "\S[^"]{40,}"$/m);
      expect(block).toMatch(/^regexTarget = "secret"$/m);
      expect(block).toMatch(/^regexes = \['''\^[^']+\$'''(, '''\^[^']+\$''')*\]$/m); // anchored at both ends
      // A path or commit allowlist would hide a real secret next to the false positive.
      expect(block).not.toMatch(/^(paths|commits|stopwords) = /m);
    }
  });

  it("gives a reason above every ignored fingerprint", () => {
    const lines = readText(".gitleaksignore")
      .split("\n")
      .filter((l) => l !== "");
    lines.forEach((line, i) => {
      if (line.startsWith("#")) return;
      expect(line).toMatch(/^[0-9a-f]{40}:[^:]+:[a-z0-9-]+:\d+$/);
      expect(lines[i - 1] ?? "", line).toMatch(/^# \S/);
    });
  });
});

describe(".gitignore", () => {
  // Exit status of `git check-ignore`: 0 when the path is ignored, 1 when it is not.
  const ignored = (path: string) =>
    spawnSync("git", ["check-ignore", "--no-index", "--quiet", path], { cwd: repoRoot }).status ===
    0;

  it("ignores every file that holds secrets, for every Wrangler environment", () => {
    if (!exists(".git")) return; // a source archive has no repository to ask
    for (const path of [
      // Wrangler reads .dev.vars.<environment> as well, and every Worker defines `staging`.
      "apps/api/.dev.vars",
      "apps/api/.dev.vars.staging",
      "apps/api/.dev.vars.production",
      "apps/web/.env",
      "apps/web/.env.local",
      "apps/web/.env.staging",
      "dev/server.pem",
      "dev/server.key",
      "dev/client.p12",
      "dev/client.pfx",
      "mise.local.toml",
    ]) {
      expect(ignored(path), path).toBe(true);
    }
  });

  it("keeps the committed example files", () => {
    if (!exists(".git")) return;
    for (const path of [
      "apps/api/.dev.vars.example",
      "apps/rt/.dev.vars.example",
      ".env.example",
    ]) {
      expect(ignored(path), path).toBe(false);
    }
    const lines = readText(".gitignore").split("\n");
    // A negation only works after the pattern it narrows.
    expect(lines.indexOf("!.dev.vars.example")).toBe(lines.indexOf(".dev.vars*") + 1);
  });
});
