# Repository guardrails

This repository uses Node 24 checks and explicit, owned cleanup instead of destructive shell commands.

## Run the checks

Use Node `^24.22.3 || >=26.13.1` on `PATH` (the CI workflow pins `24.22.3`). From the repository root:

```sh
npm ci --no-audit --no-fund
npm install --prefix plugin --no-package-lock --no-audit --no-fund
npm run check
```

`npm run check` runs, in order:

1. `lint` — ESLint `no-undef` across `plugin/lib`, `plugin/test`, `scripts` and the ESLint config. This catches unresolved identifiers, not just syntax errors.
2. `verify` — `node --test` over `scripts/verify/*.test.mjs` (pure Node fixtures under the OS temp directory; no Docker or real profile).
3. `plugin` — the regular plugin unit suite through `scripts/run-plugin-tests.mjs` (explicitly excludes the two optional legacy device bridge test files).
4. `diff` — `git diff --check` against `HEAD` locally, the PR base in GitHub Actions, or the parent commit for a push.

Run one lane with `npm run check:lint`, `npm run check:verify`, `npm run check:plugin` or `npm run check:diff`; `node scripts/check.mjs lint plugin` also accepts a list. The runner refuses a Node version outside the engines range and reports every failing lane before exiting non-zero. `.github/workflows/ci.yml` runs the same gates on pushes and pull requests.

These checks are the fast regression net, **not** DSH compatibility acceptance. Acceptance still requires a fresh full `node scripts/verify/verify.mjs` run as described in [docs/VERIFY.md](../VERIFY.md), with the current [DSH 0.4.0-rc.1 upgrade baseline](../verify/BASELINE-0.4.0-rc.1.md) and the historical [DSH 0.3.x acceptance record](../verify/ACCEPTANCE.md).

### Plugin test scopes

From the repository root:

```sh
npm --prefix plugin run test:unit              # same as `npm test` in plugin/: regular suite only
npm --prefix plugin run test:legacy-device-bridge  # optional, unmigrated old bridge tests; not acceptance
```

The legacy bridge tests need the old host API and are not expected to pass on DSH 0.4.x. They are listed explicitly rather than silently included in the regular suite.

## Safe cleanup and retained evidence

**Never run recursive shell deletion** (`rm -rf`, `Remove-Item -Recurse`, `rd /s`, `rmdir /s`, or equivalents) against this repository, its worktrees, or DSH data. The repository rule is intentional: these commands can silently follow links or expand to the wrong directory.

Use the single Node-only cleanup entry. It never touches containers, images, volumes, user profiles or the real `~/.dsh`:

```sh
node scripts/cleanup.mjs run <run-id> [--worktree <name>]  # one retained run
node scripts/cleanup.mjs worktree <name>                    # only a clean, registered worktree with no .verify
node scripts/cleanup.mjs evidence <worktree-name>           # only .worktrees/<name>/.verify
node scripts/cleanup.mjs archive <name>                     # one .verify/archives/<name>
node scripts/cleanup.mjs temp <name>                        # one .verify/scratch/<name>
node scripts/cleanup.mjs --help
```

Every target is checked by `realpath` + `lstat`: links/junctions and path escapes are refused, run ids must have the `YYYYMMDDTHHmmss-<8 hex>` form, names must be plain segments, and a worktree is refused if it is unregistered, dirty, or still holds `.verify`. Files are removed only with `fs.rmSync`; git is used read-only for worktree inspection and metadata prune after removal. Nothing runs automatically, and the old `scripts/verify/cleanup.mjs <run-id>` remains as a run-only compatibility wrapper.

Retained evidence is preserved by default. To compact a run without deleting the original, archive it first:

```sh
node scripts/archive-evidence.mjs <run-id> [--worktree <name>] [--to <archive-name>]
```

This copies the run to `.verify/archives/<archive-name>/`, refusing to overwrite an existing archive. It omits regenerable top-level `install`, `npm-cache`, `pnpm-store`, `tmp`, browser profiles and any `node_modules`; symlinks/junctions are skipped and recorded, never followed. `archive-manifest.json` records source, exclusions, file count, total bytes and the SHA-256 plus byte size of every archived file. Inspect the archive before explicitly deleting the original with `cleanup.mjs run`.

### Restricted step replay (debug only)

`node scripts/verify/debug.mjs --help` lists the restricted debug-only replay entry for one step of a finished retained run (`.verify/debug/<id>/debug.json`, never acceptance evidence). It starts from fresh product/mock state, supports seven standalone steps and explicitly rejects the rest. See [docs/VERIFY.md](../VERIFY.md#debug-replay-of-one-retained-step-not-acceptance).

### Host shell policy

A repository cannot intercept shell commands dispatched by an agent host. The behavioral ban above is binding for agents working here, and the checked-in cleanup scripts provide the safe alternative. To make the ban technically unbypassable, configure deny rules for the `shell`/`terminal` tool in each host or profile that runs agents in this repository; do not change a shared profile or clear its data without explicit approval. At minimum deny the recursive delete forms listed above and require `scripts/cleanup.mjs` for repository-owned regenerable data.

The cleanup/archive tests live in [scripts/verify/cleanup-tools.test.mjs](../../scripts/verify/cleanup-tools.test.mjs) and run in the `verify` check lane using temporary git repositories only.
