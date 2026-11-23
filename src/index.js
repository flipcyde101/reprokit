import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseIssueRef, fetchIssue } from './gh.js';
import { extractCodeBlocks, extractStackRefs, findMatchingTests, extractIssueSignals } from './extract.js';
import { capturedOutputIncludes, executeReproCommand, normalizeCommandForPlatform, sameCheckScript } from './runner.js';

const PROOF_VERSION = 3;

export {
  parseIssueRef,
  fetchIssue,
  extractCodeBlocks,
  extractStackRefs,
  findMatchingTests,
  extractIssueSignals,
  executeReproCommand,
  normalizeCommandForPlatform
};

function renderReproScript(issue, signals) {
  const jsBlock = signals.codeBlocks.find((block) => block.kind === 'js');
  const shellBlock = signals.codeBlocks.find((block) => block.kind === 'shell');
  const lines = [
    '#!/usr/bin/env node',
    `// Reproduction script for ${issue.ref}: ${issue.title.replace(/\r?\n/g, ' ')}`,
    `// URL: ${issue.url}`,
    ''
  ];

  if (signals.stackRefs.length > 0) {
    lines.push('// Extracted stack trace locations:');
    for (const ref of signals.stackRefs) {
      const colSuffix = ref.column ? `:${ref.column}` : '';
      const status = ref.existsInRepo ? 'exists' : 'unresolved';
      lines.push(`//   - ${ref.file}:${ref.line}${colSuffix} (${status})`);
    }
    lines.push('');
  }

  if (signals.matchingTests.length > 0) {
    lines.push('// Related repository tests:');
    for (const testFile of signals.matchingTests) {
      lines.push(`//   - ${testFile}`);
    }
    lines.push('');
  }

  if (jsBlock) {
    lines.push('/* Extracted JS snippet from issue:', jsBlock.code.replace(/\*\//g, '* /'), '*/', '');
  } else if (shellBlock) {
    lines.push('/* Extracted shell snippet from issue:', shellBlock.code.replace(/\*\//g, '* /'), '*/', '');
  }

  lines.push(
    '// Replace the failure stub below with the minimal deterministic reproduction.',
    '// Print a bug-specific diagnostic and exit non-zero only when the bug is present.',
    '// Pass that diagnostic as --expect-output before the fix and exit 0 after the fix.',
    `console.error('Reproduction stub failing for ${issue.ref}');`,
    'process.exit(1);',
    ''
  );

  return lines.join('\n');
}

function renderIssueMarkdown(issue, signals, relArtifacts) {
  const lines = [
    `# Issue Reproduction Summary: ${issue.ref}`,
    '',
    `- **Title:** ${issue.title}`,
    `- **URL:** ${issue.url}`,
    `- **State:** ${issue.state}`,
    `- **Author:** ${issue.author}`,
    `- **Labels:** ${issue.labels.length > 0 ? issue.labels.join(', ') : 'none'}`,
    '',
    '## Stack Trace References',
    ''
  ];

  if (signals.stackRefs.length === 0) {
    lines.push('No file/line references detected in issue text.');
  } else {
    for (const ref of signals.stackRefs) {
      const col = ref.column ? `:${ref.column}` : '';
      const tag = ref.existsInRepo ? 'in repo' : 'not found locally';
      lines.push(`- \`${ref.file}:${ref.line}${col}\` (${tag})`);
    }
  }

  lines.push('', '## Matching Test Files', '');
  if (signals.matchingTests.length === 0) {
    lines.push('No matching test files detected in repository.');
  } else {
    for (const testFile of signals.matchingTests) {
      lines.push(`- \`${testFile}\``);
    }
  }

  lines.push('', `## Extracted Code Blocks (${signals.codeBlocks.length})`, '');
  if (signals.codeBlocks.length === 0) {
    lines.push('No fenced code blocks found in issue.');
  } else {
    for (const block of signals.codeBlocks) {
      lines.push(`### Block ${block.index + 1} (${block.lang || 'plain'})`, '', '```' + block.lang, block.code, '```', '');
    }
  }

  lines.push(
    '## Workflow Commands',
    '',
    '```bash',
    `reprokit check ${relArtifacts.reproScript} --phase before --expect-output "<bug-specific diagnostic>"`,
    '# implement fix',
    `reprokit check ${relArtifacts.reproScript} --phase after`,
    'reprokit summary',
    '```',
    ''
  );

  return lines.join('\n');
}

export async function initRepro(issueRefOrUrl, options = {}) {
  const repoDir = path.resolve(options.repoDir ?? process.cwd());
  const parsed = parseIssueRef(issueRefOrUrl);
  const issue = await fetchIssue(parsed, { runner: options.runner, cwd: repoDir });
  const signals = extractIssueSignals(issue, repoDir);

  const reproDir = path.join(repoDir, '.reprokit');
  fs.mkdirSync(reproDir, { recursive: true });

  const relArtifacts = {
    issueJson: `.reprokit/issue-${issue.number}.json`,
    reproScript: `.reprokit/repro-${issue.number}.mjs`,
    summaryMd: `.reprokit/issue-${issue.number}.md`
  };

  const absArtifacts = {
    issueJson: path.join(repoDir, relArtifacts.issueJson),
    reproScript: path.join(repoDir, relArtifacts.reproScript),
    summaryMd: path.join(repoDir, relArtifacts.summaryMd)
  };

  const record = {
    createdAt: new Date().toISOString(),
    repoDir,
    issue: {
      owner: issue.owner,
      repo: issue.repo,
      slug: issue.slug,
      ref: issue.ref,
      number: issue.number,
      title: issue.title,
      state: issue.state,
      url: issue.url,
      author: issue.author,
      labels: issue.labels
    },
    stackRefs: signals.stackRefs,
    codeBlocks: signals.codeBlocks,
    matchingTests: signals.matchingTests,
    artifacts: relArtifacts
  };

  const markdown = renderIssueMarkdown(issue, signals, relArtifacts);
  const scriptSource = renderReproScript(issue, signals);

  fs.writeFileSync(absArtifacts.issueJson, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  fs.writeFileSync(absArtifacts.reproScript, scriptSource, 'utf8');
  fs.writeFileSync(absArtifacts.summaryMd, markdown, 'utf8');

  return {
    ...record,
    paths: absArtifacts,
    markdown
  };
}

function loadLatestIssueMetadata(reproDir) {
  if (!fs.existsSync(reproDir)) {
    return null;
  }
  const files = fs
    .readdirSync(reproDir)
    .filter((name) => /^issue-\d+\.json$/.test(name))
    .sort();
  if (files.length === 0) {
    return null;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(reproDir, files[files.length - 1]), 'utf8'));
    return raw.issue ?? null;
  } catch {
    return null;
  }
}

function startingRevision(repoDir) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  const result = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: repoDir, env, encoding: 'utf8', windowsHide: true, timeout: 5000
  });
  const revision = result.stdout?.trim();
  return result.status === 0 && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(revision) ? revision : null;
}

function readProof(proofPath) {
  let proof;
  try {
    proof = JSON.parse(fs.readFileSync(proofPath, 'utf8'));
  } catch {
    throw new Error(`Cannot read evidence file at ${proofPath}; left unchanged.`);
  }
  if (!proof || typeof proof !== 'object' || Array.isArray(proof) ||
    (proof.history != null && !Array.isArray(proof.history))) {
    throw new Error(`Invalid evidence file at ${proofPath}; left unchanged.`);
  }
  return proof;
}

function verdictForRun(phase, result, expectedOutput) {
  switch (result.executionError) {
    case 'ETIMEDOUT': return ['TIMED_OUT', 'Command exceeded the timeout.'];
    case 'SIGNALLED': return ['RUN_ERROR', `Command was terminated by ${result.signal}.`];
    case 'ENOBUFS': return ['RUN_ERROR', 'Command output exceeded the capture buffer.'];
    case null:
    case undefined: break;
    default: return ['LAUNCH_ERROR', `Command could not be launched (${result.executionError}).`];
  }
  if (!Number.isInteger(result.exitCode)) return ['RUN_ERROR', 'Command did not return an exit code.'];
  if (phase === 'after') return [result.exitCode === 0 ? 'VERIFIED_FIXED' : 'STILL_FAILING', null];
  if (result.exitCode === 0) return ['NOT_REPRODUCED', 'Command exited successfully.'];
  if (!expectedOutput) return ['NOT_REPRODUCED', 'Supply --expect-output with a bug-specific diagnostic.'];
  if (![result.stdout, result.stderr].some((stream) => capturedOutputIncludes(stream, expectedOutput))) {
    return ['NOT_REPRODUCED', 'Expected diagnostic was not found in the captured output.'];
  }
  return ['REPRODUCED', null];
}

export function runCheck(reproCmdOrScript, options = {}) {
  const phase = String(options.phase ?? 'before').toLowerCase();
  if (phase !== 'before' && phase !== 'after') {
    throw new Error(`Invalid --phase "${options.phase}". Expected "before" or "after".`);
  }

  const repoDir = path.resolve(options.repoDir ?? process.cwd());
  const reproDir = path.join(repoDir, '.reprokit');
  const proofPath = path.join(reproDir, 'proof.json');
  const existing = fs.existsSync(proofPath) ? readProof(proofPath) : {};

  const revision = startingRevision(repoDir);
  const expectedOutput = phase === 'before' ? options.expectOutput?.trim() || null : null;
  const commandRunner = options.commandRunner ?? executeReproCommand;
  const runResult = commandRunner(reproCmdOrScript, {
    repoDir,
    platform: options.platform,
    env: options.env,
    timeoutMs: options.timeoutMs
  });

  const [status, reason] = verdictForRun(phase, runResult, expectedOutput);

  const entry = {
    version: PROOF_VERSION,
    phase,
    status,
    ok: status === 'REPRODUCED' || status === 'VERIFIED_FIXED',
    reason,
    revision,
    expectedOutput,
    command: runResult.command,
    effectiveCommand: runResult.effectiveCommand,
    checkScript: runResult.checkScript ?? null,
    exitCode: runResult.exitCode,
    executionError: runResult.executionError ?? null,
    signal: runResult.signal ?? null,
    durationMs: runResult.durationMs,
    stdout: runResult.stdout,
    stderr: runResult.stderr,
    output: runResult.output,
    recordedAt: new Date().toISOString()
  };

  const previous = existing.history ?? [existing.before, existing.after].filter(Boolean);
  const history = [...previous, entry];
  const issue = existing.issue ?? loadLatestIssueMetadata(reproDir);

  const proof = {
    ...existing,
    updatedAt: entry.recordedAt,
    repoDir,
    issue,
    before: phase === 'before' ? entry : existing.before ?? null,
    after: phase === 'after' ? entry : existing.after ?? null,
    history
  };

  fs.mkdirSync(reproDir, { recursive: true });
  fs.writeFileSync(proofPath, `${JSON.stringify(proof, null, 2)}\n`, 'utf8');

  return {
    ...entry,
    proofPath,
    proof
  };
}

export function buildSummary(options = {}) {
  const repoDir = path.resolve(options.repoDir ?? process.cwd());
  const reproDir = path.join(repoDir, '.reprokit');
  const proofPath = path.join(reproDir, 'proof.json');

  if (!fs.existsSync(proofPath)) {
    throw new Error(`No proof file found at ${proofPath}. Run "reprokit check <cmd> --phase before --expect-output <text>" first.`);
  }

  const proof = readProof(proofPath);
  const issue = proof.issue ?? loadLatestIssueMetadata(reproDir);
  const before = proof.before ?? null;
  const after = proof.after ?? null;
  const ready = Boolean(before?.version === PROOF_VERSION && after?.version === PROOF_VERSION &&
    before.status === 'REPRODUCED' && after.status === 'VERIFIED_FIXED' &&
    before.revision && after.revision && before.command === after.command &&
    sameCheckScript(before.checkScript, after.checkScript) &&
    before.recordedAt <= after.recordedAt && proof.history?.at(-1)?.phase === 'after');
  const verdict = ready ? 'VERIFIED_BEFORE_AND_AFTER' : 'INCOMPLETE_PROOF';

  const lines = ['## Reproduction & Fix Proof', ''];
  if (issue) {
    lines.push(`- **Issue:** [${issue.ref}](${issue.url}) - ${issue.title}`);
  }
  lines.push(`- **Verdict:** \`${verdict}\``, '');
  if (!ready) {
    lines.push('A complete proof needs a reproduced before run followed by a passing after run, with Git revisions recorded and the same unchanged check script supplied by path.', '');
  }
  lines.push('| Phase | Command | Starting Git Revision | Check SHA-256 | Exit Code | Status | Duration |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');

  for (const [label, record] of [
    ['before', before],
    ['after', after]
  ]) {
    if (!record) {
      lines.push(`| \`${label}\` | (not recorded) | - | - | - | \`MISSING\` | - |`);
    } else {
      const escapedCmd = String(record.command).replace(/\|/g, '\\|');
      const status = record.version === PROOF_VERSION ? record.status : 'UNVERIFIED_LEGACY';
      lines.push(
        `| \`${label}\` | \`${escapedCmd}\` | \`${record.revision ?? 'unavailable'}\` | \`${record.checkScript?.sha256 ?? 'unavailable'}\` | \`${record.exitCode ?? '-'}\` | \`${status}\` | ${record.durationMs ?? '-'} ms |`
      );
    }
  }

  for (const [label, record] of [
    ['Before', before],
    ['After', after]
  ]) {
    if (record && record.output) {
      lines.push('', `<details><summary>${label} Output</summary>`, '', '```text', record.output, '```', '</details>');
    }
  }

  lines.push('');
  const markdown = lines.join('\n');

  return {
    verdict,
    ready,
    issue,
    before,
    after,
    proofPath,
    markdown
  };
}
