# reprokit

Zero-dependency Node 24 ESM CLI for scaffolding GitHub issue reproductions and recording before/after verification proof blocks.

## Requirements

- Node.js 24+
- GitHub CLI (`gh`) authenticated for live `reprokit init` calls

> Windows PowerShell note: use `npm.cmd` (for example `npm.cmd test`) when PowerShell execution policy blocks `npm.ps1`. `reprokit check` automatically normalizes leading `npm` / `npx` commands to `.cmd` on Windows.

## Usage

```bash
# Scaffold reproduction files from owner/repo#num or a GitHub issue URL
node ./bin/reprokit.js init owner/repo#123 --repo-dir .
node ./bin/reprokit.js init https://github.com/owner/repo/issues/123 --repo-dir . --json

# Record the expected failure before the fix (non-zero exit and a matching diagnostic)
node ./bin/reprokit.js check .reprokit/repro-123.mjs --phase before --expect-output "Error: tokenizer rejects ::" --repo-dir .

# Record passing reproduction after applying fix (expects zero exit -> VERIFIED_FIXED)
node ./bin/reprokit.js check .reprokit/repro-123.mjs --phase after --repo-dir .

# Emit a PR-ready Markdown proof block
node ./bin/reprokit.js summary --repo-dir .
```

## Artifacts

`reprokit` stores workspace artifacts in `<repoDir>/.reprokit/`:

- `issue-<num>.json` - Structured issue metadata, stack trace file/line refs, code blocks, and matching repo tests
- `repro-<num>.mjs` - Runnable Node ESM reproduction script scaffold
- `issue-<num>.md` - Markdown triage summary
- `proof.json` - Latest runs for each phase and run history, including starting Git revisions, resolved check script paths and SHA-256 digests, exit codes, bounded stdout and stderr, and execution errors

Choose a distinctive, non-sensitive literal from the actual bug output for `--expect-output`. The command must finish with a nonzero exit and that case-sensitive text must appear in the captured stdout or stderr. The capture keeps the first 16,384 characters per stream. Missing or mismatched expectations do not verify a reproduction. A launch failure, timeout, signal, or capture error is not proof in either phase. Node startup errors for a missing entry script or an invalid option are launch failures, not failures inside a running check. Use `--timeout-ms` to override the 60-second command timeout.

For a verified summary, pass a `.js`, `.mjs`, `.cjs`, or `.sh` script path directly to `check` in both phases. Keep that script unchanged while fixing the code it exercises. Both runs must record a starting Git `HEAD`, and the script's resolved path and SHA-256 must match. Shell commands still record individual results and output, but their check identity is unknown, so they cannot verify a paired summary. Shell wrappers can also mask launcher failures or leave subprocesses running after a timeout.

Script identity covers the entry script, not its dependencies, runtime, or environment. A `HEAD` value does not certify a clean working tree. Review the command and working tree before citing it as evidence. Older entries and their raw output are kept but do not count toward the new verdict.

## Testing

```bash
node --test
# or on Windows PowerShell:
npm.cmd test
```
