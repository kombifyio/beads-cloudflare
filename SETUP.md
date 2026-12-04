# Set up beads-cloudflare (for a coding agent)

This keeps a team's [Beads](https://github.com/gastownhall/beads) trackers in a Cloudflare Worker the person owns, so every machine and agent shares one tracker through the ordinary `bd` command. Needs Node 22.23+, 24.22+ or 26.12+ (and OS `ca-certificates` in minimal container images like `node:*-slim` or Alpine). Creating a store also needs a Cloudflare account; joining one does not. On a brand-new Cloudflare account, open **Compute -> Workers & Pages** (`https://dash.cloudflare.com/?to=/:account/workers/workers-and-pages`) once in the dashboard first so Cloudflare creates `<account>.workers.dev` before `init`.

Run **one** command, in the repository that should use it. Do not run `bd init`.

```sh
npx --yes beads-cloudflare init                       # no store yet: creates it, then joins this repository
npx --yes beads-cloudflare join https://<store>       # a store exists: another machine or repository
npx --yes beads-cloudflare bootstrap                  # a clone whose .beads/ is already committed; in CI and containers it reads BEADS_CLOUDFLARE_BASE and BEADS_CLOUDFLARE_TOKEN
npx --yes beads-cloudflare migrate https://<store>    # .beads/ holds an existing Beads workspace
npx --yes beads-cloudflare dev                        # only trying it out: a local store, no account
npx --yes beads-cloudflare setup --no-join            # only create the store (print its address for migrate); --name <worker> picks another Worker name
```

**Success** is exit code 0 and one of these last lines (lines after it are notes, such as the one PATH command still to run):

```
beads-cloudflare: ready. Use bd as usual.
beads-cloudflare: migrated. Use bd as usual.
beads-cloudflare: the store is ready at https://<store>.
beads-cloudflare: dry run, nothing was changed.
```

The first is the last line of `init`, `setup`, `join`, `bootstrap` and `dev`; `migrated.` is the last line of `migrate`; the bare store line is the last line of `setup --no-join`; the dry-run line replaces any of them under `--dry-run`.

Anything else ends with `beads-cloudflare: FAILED ...`; above it a `FAILED <step>` line and `fix:` lines. Do exactly that one action, then run the same command again with the same flags (the last line names it, including `--name` and `--no-join`). Every command is safe to repeat and supports `--dry-run`.

Without a terminal nothing is asked: pass the agent key with `--token-file <file>` (or `-` for standard input), or set `BEADS_CLOUDFLARE_TOKEN` **and** `BEADS_CLOUDFLARE_BASE=https://<store>`; pass `--agents claude,codex` or `--agents none`; pass `--add-to-path` to update shell startup files for future shells (in the current non-interactive shell, still export `PATH="$HOME/.local/bin:$PATH"` or pass `--bin-dir /usr/local/bin`). `bootstrap` reads a key from those two variables (or `--token-file`) for its own run and stores neither: every later `bd` process in that shell, container or job needs the same key and `BEADS_CLOUDFLARE_BASE` set too, or it exits with `cloudflare: no credential for ...`. On a machine that keeps its state, `join` once with `--token-file <file>` (or `-`) instead: the key is kept in the owner-only credential file and later processes need no variables. Never print a key, put it on a command line, or commit it. The key and admin token are stored in owner-only files; setup prints their locations, never their values. `invite` and `keys create` are the only commands that print a key, once, for a person to hand over.

| `FAILED` step | Action |
|---|---|
| `Node` | Install a current Node LTS (22.23+, 24.22+ or 26.12+), then run the command again. |
| `deploy tooling` | Check the network and npm registry settings; the tooling (cf and Wrangler, about 400 MB) installs once into the user cache. |
| `cf` | Unset `BEADS_CLOUDFLARE_CF` (it names another cf); setup uses the cf version it is tested with. |
| `Cloudflare login` | Ask the person to run `npx --yes beads-cloudflare cf auth login` (a browser opens), or set `CLOUDFLARE_API_TOKEN` (Cloudflare **Edit Cloudflare Workers** template) and `CLOUDFLARE_ACCOUNT_ID`. Then run the same command again. |
| `Cloudflare account` | Set `CLOUDFLARE_ACCOUNT_ID` to one of the listed ids. Then run the same command again. |
| `deploy` | On a brand-new Cloudflare account without a `workers.dev` subdomain yet, open **Compute -> Workers & Pages** (`https://dash.cloudflare.com/?to=/:account/workers/workers-and-pages`) once in the dashboard so Cloudflare creates `<account>.workers.dev`; also check token permissions (**Edit Cloudflare Workers** template) and account limits, then run the same command again. |
| `credential` | Follow the fix line: it names `--token-file`, `--trust-store` or the variables to set. A key comes from whoever runs the store (`npx --yes beads-cloudflare invite` on their machine). |
| `agent key` | The store refused the key-creation request. `HTTP 401` or `403` means the admin token this machine keeps is not the one the Worker has; the other messages (`/admin/keys refused the request (HTTP n)`, `did not accept the request`) name their own problem. Run the same command again first: a first deploy fixed itself on the next run in testing. If it repeats, delete the `admin_token` field in `<user config dir>/beads-cloudflare/stores/<worker>.json` — it is used before `BEADS_ADMIN_TOKEN` — set `BEADS_ADMIN_TOKEN` to the store's admin token, and run the same command again. |
| `agent key check` | Setup kept the existing key and asked for no replacement. HTTP 403: check its scope and trackers; otherwise wait for the store to recover, then run the same command again. |
| `install bd` | Another file is at the install path (it is never overwritten): add `--bin-dir <other dir>`. A checksum failure installed nothing: run again. |
| `bd on PATH` | An upstream `bd` comes first on PATH: put the printed directory first, or remove the upstream `bd`. A missing PATH entry is not a failure; the last lines print the command. |
| `versions` | Run the command at the end of that line (it updates the store or `bd`). |
| `repository files` / `repository` | `.beads` here is a Beads workspace that does not use this store. To keep its issues: `migrate <store url>`. To start empty: `join <store url> --replace-existing-workspace` (moves `.beads` aside first). |
| `export` / `import` / `compare` | `migrate` keeps the export in `.beads.backup-<time>/`; follow the fix line, then run the printed `bd import` command. |
| `tracker id` | Pass `--tracker <id>` (lowercase letters, digits, single dashes, at most 40). |
| `store reachable` | Check the store address. In a cloud sandbox whose network policy refuses the store, do not ask for a policy change: use the store's MCP tools (`beads_*`) if this session has them; otherwise ask the person once to add `https://<store>/mcp` as a remote MCP connector of the agent product (named **cf-beads**), which does not go through the sandbox network. |
| `admin token` | Run `invite`/`keys` on the machine that ran `init`, or set `BEADS_ADMIN_TOKEN` and pass `--store <url>`. |
| `GitHub policy` | Supply `--github-policy <JSON file>` holding a repository-to-tracker object of at most 5120 bytes. |
| `sign-in` | `--sign-in` needs at least one person: add `--admin-email you@example.com` (more with `--sign-in-email` or `--sign-in-domain`). It cannot be combined with `--no-sign-in` or the `--access-*` options of a hand-made application. |
| `Access permission` | The Cloudflare login may not change Access. Ask the person to run `npx --yes beads-cloudflare cf auth login` again (its login includes Access), or give `CLOUDFLARE_API_TOKEN` the account permissions **Access: Organizations, Identity Providers, and Groups: Edit** and **Access: Apps and Policies: Edit**. Without either, the person creates the application by hand (README "Optional: browser sign-in", "By hand") and passes `--access-issuer`, `--access-client-id` and `--access-client-secret`. Then run the same command again. |
| `Zero Trust` | The account has no Zero Trust organization and Cloudflare refused to create one: ask the person to open Zero Trust once in the dashboard (`https://one.dash.cloudflare.com/`) and choose a plan (Free is enough). Then run the same command again. |
| `One-time PIN` / `Access policy` / `Access application` | Cloudflare refused that Access change; the line names the reason. Fix it (usually the login) and run the same command again: every step reuses what already exists. |
| `sign-in client` | An Access application for this store exists, but neither the Worker nor this machine holds its client secret, which Access shows only once. Pass the secret with the `--access-*` options the line names, or delete that application with the printed `cf` command so setup creates a new one. Then run the same command again. |
| `bd tracker read` | Fix the read or compatibility error it names (in minimal containers, `x509: certificate signed by unknown authority` means OS `ca-certificates` is missing), then run `npx --yes beads-cloudflare doctor` (or the same command again). |

`bd doctor` reports `Database: No dolt database found` with this backend (upstream checks for a Dolt database); that is expected. `npx --yes beads-cloudflare doctor` is the check.

**Then work as usual:** `bd ready`, `bd create "<title>" -t task`, `bd update <id> --claim`, `bd close <id> -r "<what was done>"`. Every machine sees the same tracker. For recurring analysis or bulk updates, follow [the operating workflow](docs/operations.md#recurring-analysis-and-updates).

**Do not:** edit `.beads/*` by hand; run `bd init`; install upstream `bd` over this one (npm, brew, `go install` ...); commit keys (`.beads/.gitignore` already keeps local files out of Git).

## Connector sign-in

A cloud agent product (claude.ai and others) reaches the store as a remote MCP connector, which signs people in with OAuth instead of an agent key. Turn sign-in on where the store was created (it needs the Cloudflare login):

```sh
npx --yes beads-cloudflare setup --no-join --sign-in --admin-email <person>
```

It creates or reuses the Access organization, the One-time PIN login method, the policy and the SaaS OIDC application, and deploys the client into the Worker; a second run changes nothing. `--sign-in-email` and `--sign-in-domain` allow more people. Then the person adds `https://<store>/mcp` as a custom connector named **cf-beads** in the agent product; that one step is theirs, because it happens in their account. The Access sign-in after **Allow** must finish within 5 minutes in the same tab; a later one ends on an Access "Welcome!" page, and the person starts the connection again.

## GitHub exchange

Optional, instead of agent keys: the store exchanges an existing GitHub identity for a short-lived tracker key. The operator saves the repository-to-tracker mapping (`GITHUB_REPOSITORIES`, [README](README.md#optional-github-exchange)) as a JSON file and deploys it:

```sh
npx --yes beads-cloudflare setup --no-join --github-policy github-repositories.json
```

The file holds repository names, tracker ids and optional numeric repository ids and workflow refs, never credentials. `--github-policy` replaces the whole mapping; `{}` turns the exchange off; leaving the option out keeps the mapping of the deployed Worker. Plain `setup`, upgrades and sign-in changes keep `GITHUB_REPOSITORIES`, `GITHUB_WORKFLOW_GRANTS`, `GITHUB_READ_APP` and `GITHUB_MERGE_CLOSER`; setup stops before deploying when it cannot read them back or traffic is split between versions. Automation may pass `BEADS_GITHUB_REPOSITORIES` (the file option wins), `BEADS_GITHUB_READ_APP` (a separate read-only GitHub App allowlist; empty clears it) and `BEADS_GITHUB_WORKFLOW_GRANTS`.

`GITHUB_WORKFLOW_GRANTS` holds many exact workflow grants in a compact form, so each setting stays within Cloudflare's 5120-byte limit: `{"repository_owner_id": "<owner id>", "repository": "your-team/tracker-repo", "tracker": "project", "readers": {"your-team/caller": {"report.yml": ["workflow_dispatch"]}}, "writers": {"your-team/caller": {"release.yml": {"events": ["workflow_dispatch"], "job_workflow_ref": "your-team/shared/.github/workflows/release.yml@<full SHA>"}}}}`. Each caller must already be mapped with `oidc`, events come from `workflow_dispatch`, `schedule` and `workflow_run`, and a caller workflow cannot also have an inline grant; a malformed value denies every tracker.

Developers use an existing GitHub login (`GH_TOKEN`, then `GITHUB_TOKEN`, then `gh auth token --hostname github.com`); CI uses the runner's OIDC identity when the Actions request variables are present. The first repository setup, then commit the three `.beads` files:

```sh
npx --yes beads-cloudflare join https://<store> --tracker project --github-repository your-team/project --trust-store
```

Every host must trust the store explicitly before its GitHub identity is sent there: `--trust-store` once, or `BEADS_CLOUDFLARE_TRUSTED_ORIGINS=https://<store>` (PowerShell: `$env:BEADS_CLOUDFLARE_TRUSTED_ORIGINS = "https://<store>"`). Then run `bootstrap` and `bd ready` in each clone. GitHub Actions jobs need `permissions: {contents: read, id-token: write}`; the policy must list the real repository id and the exact main-branch workflow ref (pull-request and fork jobs are refused). Pin the package to a release on automated hosts (`npx --yes beads-cloudflare@<version> bootstrap`).

`credentials --base <origin> --tracker <id> --github-repository <owner/repo>` resolves a credential without changing repository files or installing anything and prints no secret; `--json` prints `{token, expires_at}` for a process that stores it directly and must never be shown or logged.

`doctor` checks the first `bd` on PATH (or the installed one when the install directory is not on PATH), reads the tracker context and runs `bd --readonly ready --json` through that binary; it writes nothing. `doctor --scratch` adds a write round trip in a scratch tracker and needs a key allowed there; a key limited to one tracker cannot do it by design.
