# Security policy

## Supported versions

QuinceJam has no releases yet: no version tags, no published packages and no published container images. `main` is the only supported line, and security fixes land there.

## Reporting a vulnerability

Report vulnerabilities privately, through <https://github.com/GeorgeIpsum/QuinceJam/security/advisories/new> ("Report a vulnerability" on the Security tab). Do not open a public issue or pull request for a vulnerability.

## What to expect

- Acknowledgement within 7 days. The project has one maintainer.
- Fixes are committed to `main`. The reporter is credited unless they decline.

## Scope

In scope, as the code in this repository:

- The Workers in `apps/`: `api`, `rt`, `jobs`, `cache` and `web`, and the self-host server `apps/selfhost`.
- The libraries in `packages/`, in particular `auth`, `db`, `entitlements`, `adapters` and `protocol`, and the TypeScript SDK in `sdks/ts`.
- The Rust crates `crates/qj-doc`, `crates/qj-sdk` and `crates/qj-cli`.
- The Go modules `go/sdk`, `go/mailrelay` and `go/loadgen`.
- The code generators in `tools/` and the workflows in `.github/workflows`.

Out of scope:

- The fixed development and test values in the repository: the database and MinIO credentials of `dev/compose.yml`, the secrets in `apps/*/.dev.vars.example` and the secrets in test files. They are public on purpose and must not be used in a deployment. A way to make a production deployment accept one of them is in scope.
- Findings that need a deployment configured against the documentation.
- A vulnerability in a dependency that has no effect on QuinceJam. Report it to the dependency.

## Verifying a release

There is nothing to verify yet: no release, package or image has been published. This section will describe how to verify one when the first exists.
