# Optional GitHub fleet integration

Every phase requires an explicit GitHub authentication choice. Prefer `--github-auth app --github-descriptor <id> --github-workspace <workspace> --github-credential-file <protected-recovery>`, repeated unchanged across plan/prepare/apply/verify. `token` uses the same scoped registry boundary with protected manual-token recovery; `--github-auth gh` deliberately uses existing local GitHub CLI custody. Read [GitHub authentication](../../docs/github-apps.md) for independent registration, activation, rotation, rollback and uncertain-operation recovery. A local recovery file cannot expand the live descriptor's repository or workspace grants.

[Manual handoff recovery](../../docs/github-handoff.md#local-recovery-mirror) imports a private provider export into a v5 manifest and optional explicitly selected golden routes. Provider-managed entries keep their HMAC and reserved slugs; ordinary legacy lifecycle writers skip or reject them before mutation. Use `pnpm github:handoff:recovery --help` for private-file and encryption prerequisites. Unrelated legacy records retain the workflow below.

This directory contains the repository-fleet operations tooling used to dogfood Hookrelay across many GitHub repositories. It is optional: Hookrelay does not require this integration to receive GitHub webhooks, and ordinary GitHub subscriptions use the core GitHub adapter plus `pnpm sub:add`, `pnpm github:events`, and `pnpm github:sync`.

The integration discovers repositories, maintains a private recovery manifest, prepares one Hookrelay subscription and GitHub repository hook per selected profile, reconciles drift, rotates repository HMACs and subscription slugs, retires managed repositories, and verifies end-to-end authentication. It depends on Hookrelay's generic operator helpers and GitHub provider tooling, while nothing in the Worker runtime or ordinary operator scripts depends on the integration.

## Prerequisites

This integration supports legacy KV and active D1 provider configuration. Every phase reads the authority mode and revision. Active enrollment, reconciliation, rotation, and retirement use exact revision-bound D1 changes; they do not grant GitHub or lifecycle authority to an online policy client. Apply all checked-in D1 migrations before deployment. Reads require D1 Read, active changes require D1 Write, and legacy changes require the corresponding KV permissions. See [provider-owned configuration](../../docs/configuration-authority.md) for activation and recovery boundaries.

Run every command from the Hookrelay repository root. Before managing a fleet, provide:

- A deployed Hookrelay Worker with its custom domain and Cloudflare resources configured
- `routes.jsonc` and `.dev.vars` for that deployment
- Wrangler access through `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`
- An active scoped App/token descriptor with protected recovery, or an explicitly selected `gh` identity with repository administration access
- One or more checkout roots whose immediate children are the repositories to discover
- An explicit private manifest path for recoverable repository HMACs and raw subscription slugs
- The sinks required by each selected profile: `discord:repo-activity`, `discord:github-stars`, and `discord:repo-alerts`

The manifest and `.dev.vars` must be regular, non-symlink files with mode `0600`. A manifest stored in another repository must be encrypted before it is staged. Full Hookrelay URLs, raw slugs, HMAC values, and private webhook payloads are secrets.

Review [`src/model.ts`](src/model.ts) before admitting repositories, especially private repositories, because its profile definitions determine which events reach which sinks. The complete profile-to-event table and noise guidance live in [GitHub event profiles](../../docs/providers/github-event-profiles.md).

## Managed topology

Each managed repository has one shared HMAC and one private Hookrelay URL per selected profile:

| Fleet profile | Subscription name | GitHub event profiles | Sink |
| --- | --- | --- | --- |
| `activity` | `github:<owner>/<repo>` | `activity` | `discord:repo-activity` |
| `stars` | `github:<owner>/<repo>:stars` | `stars` | `discord:github-stars` |
| `alerts` | `github:<owner>/<repo>:alerts` | `alerts` | `discord:repo-alerts` |

The activity profile admits ordinary pushes, workflow runs, and opened or closed pull requests. Force-pushes remain recorded by Hookrelay but are not delivered to sinks. The fleet stars profile sends star events only; watch-only activity does not reach its sink. A saved nonempty profile subset is authoritative for that repository; the ordinary additive workflow will not silently change it.

## Recovery manifest

The strict, versioned JSON manifest is the canonical recovery source for each repository's raw slugs and HMAC:

```json
{
  "version": 4,
  "repositories": {
    "owner/repo": {
      "hmac": {
        "name": "HMAC_GITHUB_OWNER_REPO",
        "value": "<secret>"
      },
      "slugs": {
        "activity": "<private-slug>",
        "stars": "<private-slug>",
        "alerts": "<private-slug>"
      },
      "profiles": ["alerts"],
      "state": "active"
    }
  },
  "retiredRepositories": {}
}
```

Preparation writes missing entries and refuses unknown fields, malformed values, or conflicts with existing recovery data. Omitted `profiles` selects the complete topology; a present array stores a nonempty subset in canonical `activity`, `stars`, `alerts` order. Active and retiring repositories carry explicit lifecycle state, and a retiring entry also carries resumable hook, route, provider-configuration, and secret phase markers. Existing manifest field names remain stable for recovery compatibility. A pending slug rotation stores its selected profiles and previous slugs beside the replacement values until production cleanup succeeds. Completed retirements move to `retiredRepositories` with their recovery values intact.

`routes.jsonc` contains only slug hashes, subscription names, secret environment names, profile names, and sink mappings. Never reconstruct or manually copy manifest values after an interrupted operation; rerun the identical phase so it reuses the recovery source.

## Enrollment and reconciliation

Use the phases in order with identical roots, manifest, repository, visibility, and profile arguments. Repeat `--root` for each explicit checkout root; discovery does not recurse beyond their direct children:

```sh
pnpm github:fleet plan --root <checkout-root> [--root <additional-root> ...] --manifest <private-manifest> [selection] --github-auth gh
pnpm github:fleet prepare --root <checkout-root> [--root <additional-root> ...] --manifest <private-manifest> [selection] --github-auth gh
pnpm github:fleet plan --root <checkout-root> [--root <additional-root> ...] --manifest <private-manifest> [selection] --github-auth gh
pnpm github:fleet apply --root <checkout-root> [--root <additional-root> ...] --manifest <private-manifest> [selection] --github-auth gh
pnpm github:fleet verify --root <checkout-root> [--root <additional-root> ...] --manifest <private-manifest> [selection] --github-auth gh
pnpm sync
```

The common aliases are `-r, --root`, `-m, --manifest`, `-p, --profiles`, `-i, --include-private`, and `-s, --secret-limit`. Repository selection, retirement, HMAC rotation, and slug rotation remain long-only so the repeated root alias stays unambiguous and production mutations remain explicit. `--rotate-slugs` accepts a comma-separated subset of `activity`, `stars`, and `alerts`.

`plan` is read-only. It reports discovery, exclusions, drift, exact additions, GitHub administration blockers, provider-configuration differences, and projected Worker variable and secret capacity. It must complete without blockers before preparation or production mutation.

`prepare` writes only local recovery and desired-state files. Inspect the encrypted-manifest change, hash-only route change, file modes, and any link reconciler state, then rerun the same plan. Checkpoint the recovery manifest and route configuration before applying production changes.

`apply` confirms before writing Worker secrets, selected provider entries, or GitHub repository hooks. In active mode the fleet owns selected subscriptions' `sinks` and compiled `filter` fields while preserving online `enabled` and `sinkFilters` policy. It installs missing HMACs in bulk, waits for authenticated routes to become available, and creates or repairs only Hookrelay-owned hooks. Use `-y` only after reviewing a plan made with the exact same arguments.

`verify` reports drift without repairing it. For active repositories it sends a fresh GitHub ping through every managed hook in scope, proving that GitHub's unrecoverable copy of the secret agrees with Hookrelay. Ping events are accepted without creating sink deliveries. Finish with `pnpm sync` as an independent desired-state comparison.

The ordinary workflow is additive and resumable. It does not prune stale routes, manifest entries, secrets, or unrelated hooks. A selected canary still audits already-managed public repositories and can therefore report more prepared repositories than the selected addition set. After a partial failure, rerun the same phase with the same selection.

## Repository and profile selection

An [owner-scoped App](../../docs/github-apps.md#choose-the-repository-scope) admits new checkouts of the configured owner without a descriptor edit. Discovery excludes other owners before requesting metadata. Continue to select private repositories and profiles explicitly.

Repeat `--repo <owner/repo>` to limit new enrollment for a canary. Omit it to select every eligible discovered public repository. Already-managed public repositories remain in the audit scope.

Use `--profiles <comma-separated names>` with explicit repository selectors to enroll a subset:

```sh
pnpm github:fleet prepare --root <checkout-root> --manifest <private-manifest> --repo owner/repo --profiles alerts --github-auth gh
```

Repeat the same repository and profile selectors through every phase. Planning and verification require excluded profile routes, Hookrelay-owned hooks, and provider entries to be absent.

Private admission is explicit. `--include-private` requires at least one `--repo`, admits only the named private repositories, and must be repeated on later audits:

```sh
pnpm github:fleet plan --root <checkout-root> --manifest <private-manifest> --repo owner/private-repo --include-private --github-auth gh
```

Review the configured sinks before private admission because webhook payloads can contain non-public repository activity and security details.

## HMAC rotation

For an intentional HMAC replacement already recorded in the private manifest, add `--rotate-hmac` to the otherwise identical explicit repository selection in every phase:

```sh
pnpm github:fleet plan --root <checkout-root> --manifest <private-manifest> --repo owner/repo --rotate-hmac --github-auth gh
pnpm github:fleet prepare --root <checkout-root> --manifest <private-manifest> --repo owner/repo --rotate-hmac --github-auth gh
pnpm github:fleet plan --root <checkout-root> --manifest <private-manifest> --repo owner/repo --rotate-hmac --github-auth gh
pnpm github:fleet apply --root <checkout-root> --manifest <private-manifest> --repo owner/repo --rotate-hmac --github-auth gh
pnpm github:fleet verify --root <checkout-root> --manifest <private-manifest> --repo owner/repo --rotate-hmac --github-auth gh
pnpm sync
```

Preparation replaces private local values only for the selected repositories. Apply rewrites their Worker secrets before repairing hooks through authenticated pings. Never use the flag to work around an unexplained manifest or `.dev.vars` mismatch. Rotation cannot be combined with retirement.

## Subscription slug rotation

Use `--rotate-slugs <profiles>` to replace the bearer paths for selected profiles of explicitly selected repositories. Group repositories by the profile subset that needs rotation and use identical arguments for each phase:

```sh
pnpm github:fleet plan --root <checkout-root> --manifest <private-manifest> --repo owner/repo --rotate-slugs activity,alerts --github-auth gh
pnpm github:fleet prepare --root <checkout-root> --manifest <private-manifest> --repo owner/repo --rotate-slugs activity,alerts --github-auth gh
pnpm github:fleet plan --root <checkout-root> --manifest <private-manifest> --repo owner/repo --rotate-slugs activity,alerts --github-auth gh
pnpm github:fleet apply --root <checkout-root> --manifest <private-manifest> --repo owner/repo --rotate-slugs activity,alerts --github-auth gh
pnpm github:fleet verify --root <checkout-root> --manifest <private-manifest> --repo owner/repo --rotate-slugs activity,alerts --github-auth gh
pnpm sync
```

Preparation saves each previous slug in resumable private manifest state, generates its replacement once, and updates only the corresponding hash in `routes.jsonc`. Inspect and checkpoint both files before production mutation. A repeated prepare before apply reuses the saved replacement instead of generating another value.

Apply puts and authenticates every replacement route before changing GitHub. It retains the previous routes while updating each exact existing hook in place and proving the new path through a GitHub ping. In active D1, cleanup atomically moves the original stable resource identity to the replacement hash, retains the old hash as a temporary alias across an interrupted cleanup, then removes that alias and verifies the old route is absent. Legacy mode deletes the previous KV route. A partial rerun discovers hooks by either generation, so delivery continues through the overlap. Slug rotation cannot be combined with retirement, HMAC rotation, or topology-changing `--profiles` selection.

## Repository retirement

Retirement uses the same phase order with an explicit repository selection on every command. Add `--include-private` on every phase for a private repository:

```sh
pnpm github:fleet plan --root <checkout-root> --manifest <private-manifest> --repo owner/repo --retire --github-auth gh
pnpm github:fleet prepare --root <checkout-root> --manifest <private-manifest> --repo owner/repo --retire --github-auth gh
pnpm github:fleet plan --root <checkout-root> --manifest <private-manifest> --repo owner/repo --retire --github-auth gh
pnpm github:fleet apply --root <checkout-root> --manifest <private-manifest> --repo owner/repo --retire --github-auth gh
pnpm github:fleet verify --root <checkout-root> --manifest <private-manifest> --repo owner/repo --retire --github-auth gh
pnpm sync
```

Prepare writes retirement phase state to the manifest before disabling the selected local routes. Apply changes only their `enabled` policy, waits for the disabled routes to become observable, records exact owned hook IDs before deleting them, removes the routes from local and provider configuration, deletes only an unshared repository HMAC, and moves completed recovery values to `retiredRepositories`. Active D1 deletes each repository's selected profile entries atomically. Each irreversible step has a manifest marker, so rerunning the same command resumes completed work without regenerating values.

Retirement verification checks that selected routes, owned hooks, and safely unshared HMACs are absent. It never sends GitHub pings. Ordinary discovery reports but does not reconcile retiring or retired repositories.

Individual subscription and sink retirement remains part of Hookrelay's generic operator surface. Use `pnpm sub:retire` or `pnpm sink:retire` with their separate retirement manifest rather than the fleet manifest.

## Operational safety

Fleet phases emit secret-free progress while they perform remote reads. Wait for the complete result and check the exit status before drawing conclusions. Legacy KV inventories use bulk reads, active inventory uses bounded D1 reads, secret values travel through stdin, and diagnostics must not contain repository names alongside private state, provider values, raw slugs, HMACs, or full Hookrelay URLs.

Apply verifies the authoritative value, probes the public route, and waits through a propagation grace period before creating or updating hooks. This accounts for Workers KV eventual consistency in legacy mode and preserves the same observable safety boundary in active mode. Slug rotation keeps the previous route until every replacement hook has passed an authenticated ping. Omitted Worker secrets, unselected provider entries, unowned policy fields, and unrelated repository hooks remain unchanged.

App/token discovery excludes unrelated checkout repositories outside the selected descriptor before requesting provider metadata. Explicitly selected repositories and existing managed fleet repositories retain audit blockers when their authority is missing; a canary does not silently drop managed audit coverage. These exclusions do not grant authority. Hook operations still resolve the live descriptor and repository fence before effects.
