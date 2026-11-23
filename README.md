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
- `proof.json` - Latest runs for each phase and run history, including starting Git revisions, exit codes, bounded stdout and stderr, and execution errors

Choose a distinctive, non-sensitive literal from the actual bug output for `--expect-output`. The command must finish with a nonzero exit and that case-sensitive text must appear in the captured stdout or stderr. The capture keeps the first 16,384 characters per stream. Missing or mismatched expectations do not verify a reproduction. A launch failure, timeout, signal, or capture error is not proof in either phase. Use `--timeout-ms` to override the 60-second command timeout.

The summary needs a confirmed before result followed by a passing after result of the same command, with a starting Git `HEAD` recorded for both runs. A `HEAD` value does not certify a clean working tree. Review the command and working tree before citing it as evidence. Older entries and their raw output are kept but do not count toward the new verdict. Prefer passing a script path directly over using a compound shell command, whose subprocesses can mask earlier failures and can outlive the timeout of their shell.

## Testing

```bash
node --test
# or on Windows PowerShell:
npm.cmd test
```
