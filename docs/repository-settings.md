# Repository settings

The files in this repository state rules that only GitHub settings can enforce: pull requests into `main`, green checks before a merge, signed commits, which actions may run. This is the list of those settings for `GeorgeIpsum/QuinceJam`, with the state read on 2026-12-25, a command to read each one back and the command that sets it.

**The owner runs the write commands.** No contributor, script or agent does. Every `Read` command is safe for anyone with read access; a `Write` command needs an admin token (`gh auth status`). The repository belongs to a user account on the free plan.

The order matters. Gate A is in place. Gate B has two settings that reject every workflow run when they are enabled too early, so follow its order. Gate C waits for the deploy and release workflows.

`packages/config/test/policy.test.ts` checks two things in this file against the tree: the required status checks are the job names of `.github/workflows/ci.yml`, and the allowed-action patterns cover every action in `.github/workflows/actions.lock` that GitHub does not own. A change to either fails the test until this file follows, and then the owner repeats the write command.

## Gate A: in place, confirm only

- [x] **A1. Private vulnerability reporting.** `SECURITY.md` and the issue chooser link to it.
  - Read: `gh api repos/GeorgeIpsum/QuinceJam/private-vulnerability-reporting` (want `{"enabled":true}`)
  - Write, only if it differs: `gh api -X PUT repos/GeorgeIpsum/QuinceJam/private-vulnerability-reporting`

- [x] **A2. Secret scanning and push protection.**
  - Read: `gh api repos/GeorgeIpsum/QuinceJam --jq .security_and_analysis` (want `secret_scanning` and `secret_scanning_push_protection` both `enabled`)
  - `secret_scanning_non_provider_patterns` (generic patterns) and `secret_scanning_validity_checks` read `disabled`. GitHub offers both to organization-owned repositories with Secret Protection, not to this one. The `secrets` job of CI (gitleaks, generic rules included) covers part of that gap, after the push. Push protection itself blocks provider tokens only.
  - Account level: github.com/settings/security_analysis, "Push protection for yourself".

- [x] **A3. Dependabot alerts and security updates.**
  - Read: `gh api -i repos/GeorgeIpsum/QuinceJam/vulnerability-alerts | head -1` (204 is on, 404 is off) and `gh api repos/GeorgeIpsum/QuinceJam/automated-security-fixes` (want `"enabled":true`)
  - Write, only if it differs: `gh api -X PUT repos/GeorgeIpsum/QuinceJam/vulnerability-alerts` then `gh api -X PUT repos/GeorgeIpsum/QuinceJam/automated-security-fixes`

- [x] **A4. Default workflow token.**
  - Read: `gh api repos/GeorgeIpsum/QuinceJam/actions/permissions/workflow` (want `{"default_workflow_permissions":"read","can_approve_pull_request_reviews":false}`)
  - Write, only if it differs: `gh api -X PUT repos/GeorgeIpsum/QuinceJam/actions/permissions/workflow -f default_workflow_permissions=read -F can_approve_pull_request_reviews=false`

- [x] **A5. Approval for workflows of outside contributors.**
  - Read: `gh api repos/GeorgeIpsum/QuinceJam/actions/permissions/fork-pr-contributor-approval` (want `{"approval_policy":"all_external_contributors"}`)
  - Write, only if it differs: `gh api -X PUT repos/GeorgeIpsum/QuinceJam/actions/permissions/fork-pr-contributor-approval -f approval_policy=all_external_contributors`

- [x] **A6. Ruleset `main`** (id 30529931): no deletion, no force push, signed commits, and no bypass, so it binds the owner too.
  - Read: `gh api repos/GeorgeIpsum/QuinceJam/rulesets/30529931 --jq '{name, enforcement, rules: [.rules[].type], bypass_actors}'` (want `deletion`, `non_fast_forward`, `required_signatures`, enforcement `active`, `bypass_actors` empty)

- [x] **A7. Ruleset `release-tags`** (id 30529932): a `v*` tag can be created, and then not moved or deleted.
  - Read: `gh api repos/GeorgeIpsum/QuinceJam/rulesets/30529932 --jq '{name, target, conditions, rules: [.rules[].type], bypass_actors}'` (want `deletion`, `non_fast_forward`, `update` on `refs/tags/v*`)

## Gate B: after this security set is pushed

B1 to B3 are in place. Before B1, nothing required a pull request or a green check. Before B2 and B3, `actions.lock` was checked only by the `workflows` job, which a pull request can edit. Not yet seen under B2 and B3: a run on `main`, a Dependabot run and a code scanning run.

- [x] **B1. Ruleset `main-pull-requests`: pull requests and required checks.** Created on 2026-12-26 (id 30536191), after the four jobs had reported on pull request 1.

  When: after the four jobs have reported once on a pull request, so that the names exist as checks.

  A required pull request and required checks both block a direct push, because a pushed commit has neither. The ruleset therefore keeps a bypass for the repository admin role, and every bypassed push is logged. The rules of A6 have no bypass and stay that way, which is why they are a separate ruleset.

  - Read: `gh api repos/GeorgeIpsum/QuinceJam/rulesets --jq '.[] | {id, name, enforcement}'`
  - Write:
    ```bash
    gh api -X POST repos/GeorgeIpsum/QuinceJam/rulesets --input - <<'JSON'
    {"name":"main-pull-requests","target":"branch","enforcement":"active","conditions":{"ref_name":{"include":["~DEFAULT_BRANCH"],"exclude":[]}},"rules":[{"type":"pull_request","parameters":{"allowed_merge_methods":["merge","squash"],"dismiss_stale_reviews_on_push":false,"require_code_owner_review":false,"require_last_push_approval":false,"required_approving_review_count":0,"required_review_thread_resolution":false}},{"type":"required_status_checks","parameters":{"strict_required_status_checks_policy":false,"do_not_enforce_on_create":false,"required_status_checks":[{"context":"verify"},{"context":"deps"},{"context":"workflows"},{"context":"secrets"}]}}],"bypass_actors":[{"actor_id":5,"actor_type":"RepositoryRole","bypass_mode":"always"}]}
    JSON
    ```
  - Required status checks: `verify`, `deps`, `workflows`, `secrets`.
  - Optional: add `"integration_id":15368` next to each `"context"`. That is the GitHub Actions app (`gh api apps/github-actions --jq .id`), and with it no other app can report a check under one of these names.
  - Optional, once pull requests from others arrive: set `require_code_owner_review` to true (`.github/CODEOWNERS` names the owner for every path).
  - Verify: the pull request page lists the four checks as required; a normal signed push to `main` by the owner still succeeds and shows in `gh api repos/GeorgeIpsum/QuinceJam/rulesets/rule-suites --jq '.[0] | {ref, result}'`.
  - When a job is added to or removed from `ci.yml`, update the list above and the ruleset together (`gh api -X PUT repos/GeorgeIpsum/QuinceJam/rulesets/<id> --input -` with the whole body).

- [x] **B2. Allowed actions and required pinning.** Set on 2026-12-26 to `selected` with `sha_pinning_required` true, ahead of the order below: the run of pull request 1 was repeated under it and all four jobs passed.

  When: after `actions.lock` is on `main` and a run there is green. Earlier, the pinning rule rejects every run.

  - Read: `gh api repos/GeorgeIpsum/QuinceJam/actions/permissions` and `gh api repos/GeorgeIpsum/QuinceJam/actions/permissions/selected-actions`
  - Write:
    ```bash
    gh api -X PUT repos/GeorgeIpsum/QuinceJam/actions/permissions -F enabled=true -f allowed_actions=selected -F sha_pinning_required=true
    gh api -X PUT repos/GeorgeIpsum/QuinceJam/actions/permissions/selected-actions --input - <<'JSON'
    {"github_owned_allowed":true,"verified_allowed":false,"patterns_allowed":["pnpm/action-setup@*","Swatinem/rust-cache@*","zizmorcore/zizmor-action@*"]}
    JSON
    ```
  - Allowed patterns: `pnpm/action-setup@*`, `Swatinem/rust-cache@*`, `zizmorcore/zizmor-action@*`.
  - These are the three actions in `actions.lock` that GitHub does not own. `actions/*` and `github/*` (checkout, setup-node, setup-go, gh-actions-lock, and codeql-action through zizmor-action) are covered by `github_owned_allowed`. The patterns end in `@*` because a locked workflow names a release tag and GitHub's documentation says a tag-pinned allowlist entry does not match a locked dependency.
  - Verify: re-run the latest run on `main` and watch every job start: `gh run rerun "$(gh run list --workflow ci --branch main --limit 1 --json databaseId --jq '.[0].databaseId')"`.
  - Rollback, if a job fails at startup with a policy error (note which action was refused): `gh api -X PUT repos/GeorgeIpsum/QuinceJam/actions/permissions -F enabled=true -f allowed_actions=all -F sha_pinning_required=false`
  - A workflow that adds an action GitHub does not own needs its pattern here before it can run. Plan 08 adds several.

- [x] **B3. Actions policy `require-lockfile`.** Created on 2026-12-26 (id 41258); the run of pull request 1 was repeated under it and all four jobs passed. It was done last.

  B2 is satisfied by the lockfile, but a workflow that is not in the lockfile and uses commit SHAs passes B2 as well. This policy blocks every workflow that `actions.lock` does not list. There is no trial mode on this plan: it goes straight to active.

  - Read: `gh api repos/GeorgeIpsum/QuinceJam/actions/policies`
  - Write:
    ```bash
    gh api -X POST repos/GeorgeIpsum/QuinceJam/actions/policies --input - <<'JSON'
    {"name":"require-lockfile","enforcement":"active","rules":[{"type":"require_lockfile"}]}
    JSON
    ```
  - Verify: re-run the latest run on `main` as in B2, and check that the next Dependabot run and the next code scanning run still start.
  - Rollback: `gh api -X DELETE repos/GeorgeIpsum/QuinceJam/actions/policies/<id>`, with the `id` from the read.

- [ ] **B4. Code scanning default setup.** Reads `{"state":"configured","languages":[],"updated_at":null,"schedule":null}`: it is switched on and analyses nothing, because `main` held no code it recognises when it was enabled.

  When: after the first merge that puts code on `main`.

  - Read: `gh api repos/GeorgeIpsum/QuinceJam/code-scanning/default-setup` and `gh api repos/GeorgeIpsum/QuinceJam/code-scanning/analyses --jq 'length'`
  - Write, if `languages` is still empty: `gh api -X PATCH repos/GeorgeIpsum/QuinceJam/code-scanning/default-setup -f state=configured -f query_suite=default -f 'languages[]=actions' -f 'languages[]=go' -f 'languages[]=javascript-typescript'`. The read lists the languages GitHub detected; add Rust if it offers it for this repository.
  - Default setup scans the whole repository and cannot exclude a path.
  - The `workflows` job keeps reporting zizmor findings as annotations that fail the job. Uploading them to code scanning instead (`advanced-security: true`) needs `security-events: write` on that job and stops the job from failing on a finding, so it is not planned. If it is ever wanted, add a `code_scanning` rule to `main-pull-requests` in the same change, or findings no longer block a merge.

## Gate C: with the deploy and release workflows (Plan 08)

- [ ] **C1. Environment `production`** with the owner as required reviewer and its own secrets. Currently no environment exists. GitHub creates a missing environment unprotected the first time a workflow names it, so create it before that workflow is merged.
  - Read: `gh api repos/GeorgeIpsum/QuinceJam/environments`
  - Write (the reviewer is the account that runs it; `prevent_self_review` stays false because there is one maintainer):
    ```bash
    gh api -X PUT repos/GeorgeIpsum/QuinceJam/environments/production --input - <<JSON
    {"prevent_self_review":false,"reviewers":[{"type":"User","id":$(gh api user --jq .id)}],"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}
    JSON
    gh api -X POST repos/GeorgeIpsum/QuinceJam/environments/production/deployment-branch-policies -f name=main -f type=branch
    ```
    Add `-f name='v*' -f type=tag` in a second call if a tag-triggered workflow deploys to it. Plan 08 Task 21 sets the secret of the environment.
  - Verify: `gh api repos/GeorgeIpsum/QuinceJam/environments/production --jq '{protection_rules, deployment_branch_policy}'`
- [ ] **C2. Allowed actions.** Add a pattern to B2 for every action of the new workflows that GitHub does not own, before merging them.
- [ ] **C3. Required checks.** Add the new jobs of `ci.yml` to B1.
- [ ] **C4. Release immutability.** `gh api repos/GeorgeIpsum/QuinceJam/immutable-releases` reads `{"enabled":false}`. Turn it on (Settings, General, Releases) when the first GitHub Release is published; A7 already protects the tags.
- [ ] **C5. Package access.** After the first image is pushed, github.com/users/GeorgeIpsum/packages/container/quincejam/settings, "Manage Actions access", lists this repository only.

## Not a repository setting

- Two-factor authentication on the owner's account: github.com/settings/security.
- The license is GPL-3.0-only: the text is in `LICENSE`, and every `package.json` and the Cargo workspace declare it (`gh api repos/GeorgeIpsum/QuinceJam --jq .license.spdx_id` reads `GPL-3.0` once the file is on `main`). The terms for contributions are in the "License" section of `CONTRIBUTING.md`.
