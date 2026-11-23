import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseIssueRef,
  extractIssueSignals,
  normalizeCommandForPlatform,
  initRepro,
  runCheck,
  buildSummary
} from '../src/index.js';
import { runCli } from '../src/cli.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN_PATH = path.join(PROJECT_ROOT, 'bin', 'reprokit.js');
const NODE_COMMAND = process.platform === 'win32' ? 'node.exe' : 'node';

function makeTempRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reprokit-test-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'src', 'tokenizer.js'),
    'export function tokenize(input) {\n  if (input.includes("::")) throw new Error("Crash on ::");\n  return input.split(":");\n}\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'test', 'tokenizer.test.js'),
    'import test from "node:test";\ntest("placeholder", () => {});\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'test', 'unrelated.test.js'),
    'import test from "node:test";\ntest("other", () => {});\n',
    'utf8'
  );
  return dir;
}

function git(repoDir, ...args) {
  return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=.git/no-hooks',
    '-c', 'commit.gpgSign=false', '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@example.invalid', ...args], { cwd: repoDir, encoding: 'utf8', windowsHide: true }).trim();
}

function collectProjectFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.reprokit') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectProjectFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

test('parseIssueRef supports owner/repo#num and GitHub issue URLs', () => {
  const shortParsed = parseIssueRef('acme/parser#42');
  assert.equal(shortParsed.owner, 'acme');
  assert.equal(shortParsed.repo, 'parser');
  assert.equal(shortParsed.number, 42);
  assert.equal(shortParsed.ref, 'acme/parser#42');

  const urlParsed = parseIssueRef('https://github.com/acme/parser/issues/42?utm=1#issuecomment-9');
  assert.equal(urlParsed.slug, 'acme/parser');
  assert.equal(urlParsed.number, 42);

  assert.throws(() => parseIssueRef('not-a-valid-ref'), /Invalid issue reference/);
});

test('extractIssueSignals extracts stack trace refs, code blocks, and matching repo tests', (t) => {
  const repoDir = makeTempRepo(t);
  const issue = {
    title: 'Crash when tokenizing double colons',
    body: [
      'Calling tokenize("a::b") throws:',
      '',
      '```text',
      'Error: Crash on ::',
      '    at tokenize (/workspace/app/src/tokenizer.js:2:33)',
      '    at run (src/missing-runner.js:19:5)',
      '```',
      '',
      'Minimal reproduction:',
      '',
      '```js',
      'import { tokenize } from "./src/tokenizer.js";',
      'tokenize("a::b");',
      '```'
    ].join('\n'),
    comments: [
      {
        author: 'alice',
        body: 'Also seen in File "scripts/helper.py", line 14 against https://github.com/acme/parser/issues/42'
      }
    ]
  };

  const signals = extractIssueSignals(issue, repoDir);
  assert.equal(signals.codeBlocks.length, 2);
  assert.equal(signals.codeBlocks[1].lang, 'js');
  assert.equal(signals.codeBlocks[1].kind, 'js');
  assert.match(signals.codeBlocks[1].code, /tokenize\("a::b"\)/);

  const tokenizerRef = signals.stackRefs.find((r) => r.file === 'src/tokenizer.js');
  assert.ok(tokenizerRef, 'Expected src/tokenizer.js stack reference');
  assert.equal(tokenizerRef.line, 2);
  assert.equal(tokenizerRef.column, 33);
  assert.equal(tokenizerRef.existsInRepo, true);

  const missingRef = signals.stackRefs.find((r) => r.file === 'src/missing-runner.js');
  assert.ok(missingRef);
  assert.equal(missingRef.existsInRepo, false);

  const pyRef = signals.stackRefs.find((r) => r.file === 'scripts/helper.py');
  assert.ok(pyRef);
  assert.equal(pyRef.line, 14);

  assert.deepEqual(signals.matchingTests, ['test/tokenizer.test.js']);
});

test('init scaffolds issue JSON, repro .mjs script, and Markdown summary with mocked gh runner', async (t) => {
  const repoDir = makeTempRepo(t);
  let capturedArgs = null;
  const mockGhRunner = async (args) => {
    capturedArgs = args;
    return JSON.stringify({
      number: 77,
      title: ' Crash on double colon input ',
      body: 'Stack:\n    at tokenize (src/tokenizer.js:2:10)\n\n```js\nconsole.log("repro");\n```',
      url: 'https://github.com/acme/parser/issues/77',
      state: 'OPEN',
      author: { login: 'reporter' },
      labels: [{ name: 'bug' }],
      comments: []
    });
  };

  let out = '';
  const code = await runCli(
    ['init', 'https://github.com/acme/parser/issues/77', '--repo-dir', repoDir, '--json'],
    {
      runner: mockGhRunner,
      stdout: (chunk) => {
        out += chunk;
      },
      stderr: () => {}
    }
  );

  assert.equal(code, 0);
  assert.ok(capturedArgs.includes('77'));
  assert.ok(capturedArgs.includes('acme/parser'));

  const parsed = JSON.parse(out);
  assert.equal(parsed.issue.ref, 'acme/parser#77');
  assert.equal(parsed.stackRefs[0].file, 'src/tokenizer.js');
  assert.deepEqual(parsed.matchingTests, ['test/tokenizer.test.js']);

  assert.ok(fs.existsSync(path.join(repoDir, '.reprokit', 'issue-77.json')));
  assert.ok(fs.existsSync(path.join(repoDir, '.reprokit', 'repro-77.mjs')));
  assert.ok(fs.existsSync(path.join(repoDir, '.reprokit', 'issue-77.md')));
  assert.match(fs.readFileSync(path.join(repoDir, '.reprokit', 'issue-77.md'), 'utf8'), /--expect-output/);
});

test('check --phase before -> fix -> check --phase after -> summary workflow', async (t) => {
  const repoDir = makeTempRepo(t);
  git(repoDir, 'init', '-q', '--template=');

  await initRepro('acme/parser#88', {
    repoDir,
    runner: async () => ({
      number: 88,
      title: ' Crash on :: delimiter ',
      body: '    at tokenize (src/tokenizer.js:2:33)',
      url: 'https://github.com/acme/parser/issues/88',
      state: 'OPEN',
      author: { login: 'dev' },
      labels: ['bug'],
      comments: []
    })
  });

  const reproScriptRel = '.reprokit/repro-88.mjs';
  const reproScriptAbs = path.join(repoDir, reproScriptRel);
  fs.writeFileSync(
    reproScriptAbs,
    [
      'import assert from "node:assert/strict";',
      'import { tokenize } from "../src/tokenizer.js";',
      'assert.deepEqual(tokenize("a::b"), ["a", "", "b"]);'
    ].join('\n'),
    'utf8'
  );

  git(repoDir, 'add', '--', 'src/tokenizer.js');
  git(repoDir, 'commit', '-qm', 'Synthetic failing revision');
  const beforeRevision = git(repoDir, 'rev-parse', 'HEAD');
  let beforeJson = '';
  const beforeExit = await runCli(
    ['check', reproScriptRel, '--phase', 'before', '--repo-dir', repoDir, '--expect-output', 'Error: Crash on ::', '--json'],
    { stdout: (s) => { beforeJson += s; }, stderr: () => {} }
  );
  assert.equal(beforeExit, 0);
  const beforeRes = JSON.parse(beforeJson);
  assert.equal(beforeRes.status, 'REPRODUCED');
  assert.equal(beforeRes.exitCode, 1);
  assert.equal(beforeRes.revision, beforeRevision);
  assert.match(beforeRes.stderr, /Error: Crash on ::/);

  // Before fixing, running --phase after must fail verification
  const prematureAfter = runCheck(reproScriptRel, { repoDir, phase: 'after' });
  assert.equal(prematureAfter.ok, false);
  assert.equal(prematureAfter.status, 'STILL_FAILING');

  // Apply fix in src/tokenizer.js
  fs.writeFileSync(
    path.join(repoDir, 'src', 'tokenizer.js'),
    'export function tokenize(input) {\n  return input.split(":");\n}\n',
    'utf8'
  );
  git(repoDir, 'add', '--', 'src/tokenizer.js');
  git(repoDir, 'commit', '-qm', 'Synthetic passing revision');
  const afterRevision = git(repoDir, 'rev-parse', 'HEAD');

  fs.writeFileSync(path.join(repoDir, 'unrelated.cjs'), 'process.exit(0);');
  assert.equal(runCheck('unrelated.cjs', { repoDir, phase: 'after' }).ok, true);
  assert.equal(buildSummary({ repoDir }).ready, false);

  let afterJson = '';
  const afterExit = await runCli(
    ['check', reproScriptRel, '--phase', 'after', '--repo-dir', repoDir, '--json'],
    {
      stdout: (s) => {
        afterJson += s;
      },
      stderr: () => {}
    }
  );
  assert.equal(afterExit, 0);
  const afterParsed = JSON.parse(afterJson);
  assert.equal(afterParsed.status, 'VERIFIED_FIXED');
  assert.equal(afterParsed.exitCode, 0);
  assert.equal(afterParsed.revision, afterRevision);
  assert.match(beforeRes.checkScript.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(afterParsed.checkScript, beforeRes.checkScript);

  const summary = buildSummary({ repoDir });
  assert.equal(summary.ready, true);
  assert.equal(summary.verdict, 'VERIFIED_BEFORE_AND_AFTER');
  assert.match(summary.markdown, /acme\/parser#88/);
  assert.match(summary.markdown, /REPRODUCED/);
  assert.match(summary.markdown, /VERIFIED_FIXED/);
  assert.ok(summary.markdown.includes(beforeRevision) && summary.markdown.includes(afterRevision));
  assert.ok(summary.markdown.includes(beforeRes.checkScript.sha256));
  assert.equal(summary.markdown.includes('\u2014'), false);

  fs.writeFileSync(reproScriptAbs, 'console.error("Error: Crash on ::"); process.exit(1);');
  assert.equal(runCheck(reproScriptRel, { repoDir, expectOutput: 'Error: Crash on ::' }).ok, true);
  assert.equal(buildSummary({ repoDir }).ready, false, 'A new before run invalidates a stale after run');
});

test('exit 1 is not proof without the configured output', (t) => {
  const repoDir = makeTempRepo(t);
  fs.writeFileSync(path.join(repoDir, 'failure.cjs'), 'console.error("synthetic unrelated failure"); process.exit(1);');
  for (const expectOutput of [undefined, 'specific regression marker', '   ']) {
    const result = runCheck('failure.cjs', { repoDir, expectOutput });
    assert.equal(result.status, 'NOT_REPRODUCED');
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /synthetic unrelated failure/);
  }
});

test('a replacement at the same check script path cannot verify both phases', (t) => {
  const repoDir = makeTempRepo(t);
  git(repoDir, 'init', '-q', '--template=');
  git(repoDir, 'commit', '--allow-empty', '-qm', 'Synthetic revision');
  const script = 'check.cjs';
  fs.writeFileSync(path.join(repoDir, script), 'console.error("specific bug marker"); process.exit(1);');
  assert.equal(runCheck(script, { repoDir, expectOutput: 'specific bug marker' }).status, 'REPRODUCED');

  fs.writeFileSync(path.join(repoDir, script), 'process.exit(0);');
  assert.equal(runCheck(script, { repoDir, phase: 'after' }).status, 'VERIFIED_FIXED');
  const summary = buildSummary({ repoDir });
  assert.equal(summary.before.command, summary.after.command);
  assert.equal(summary.verdict, 'INCOMPLETE_PROOF');
  assert.notEqual(summary.before.checkScript.sha256, summary.after.checkScript.sha256);
});

test('a check script that changes during execution has no verified identity', (t) => {
  const repoDir = makeTempRepo(t);
  const script = 'self-updating.cjs';
  fs.writeFileSync(path.join(repoDir, script), 'require("node:fs").appendFileSync(__filename, "\\n// changed");');
  const result = runCheck(script, { repoDir, phase: 'after' });
  assert.equal(result.status, 'VERIFIED_FIXED');
  assert.equal(result.checkScript, null);
});

test('individual shell command results remain useful but an opaque command cannot verify both phases', (t) => {
  const repoDir = makeTempRepo(t);
  git(repoDir, 'init', '-q', '--template=');
  git(repoDir, 'commit', '--allow-empty', '-qm', 'Synthetic revision');
  fs.writeFileSync(path.join(repoDir, 'check.cjs'), [
    'if (!require("node:fs").existsSync("fixed")) {',
    '  console.error("specific bug marker"); process.exit(1);',
    '}',
  ].join('\n'));
  const command = `${NODE_COMMAND} check.cjs`;
  assert.equal(runCheck(command, { repoDir, expectOutput: 'specific bug marker' }).status, 'REPRODUCED');
  fs.writeFileSync(path.join(repoDir, 'fixed'), '');
  assert.equal(runCheck(command, { repoDir, phase: 'after' }).status, 'VERIFIED_FIXED');
  const summary = buildSummary({ repoDir });
  assert.equal(summary.verdict, 'INCOMPLETE_PROOF');
  assert.equal(summary.before.checkScript, null);
  assert.equal(summary.after.checkScript, null);
});

test('a missing shell command is a launch error even if the diagnostic matches the expectation', (t) => {
  const repoDir = makeTempRepo(t);
  const result = runCheck('reprokit-no-such-program-4fb24', {
    repoDir,
    expectOutput: process.platform === 'win32' ? 'is not recognized' : 'not found'
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'LAUNCH_ERROR');
  assert.match(result.stderr, /reprokit-no-such-program-4fb24/);
});

test('Node failing to find its entry script is a launch error, not a reproduction', (t) => {
  const repoDir = makeTempRepo(t);
  for (const args of ['missing-entry-4fb24.cjs', '--stack-trace-limit=0 missing-entry-4fb24.cjs']) {
    const result = runCheck(`${NODE_COMMAND} ${args}`, { repoDir, expectOutput: 'Cannot find module' });
    assert.match(result.stderr, /Cannot find module .*missing-entry-4fb24\.cjs/);
    assert.equal(result.exitCode, 1);
    assert.equal(result.status, 'LAUNCH_ERROR');
    assert.equal(result.executionError, 'NODE_STARTUP_FAILED');
    assert.equal(result.ok, false);
  }
});

test('Node rejecting a command-line option is a launch error, not a reproduction', (t) => {
  const repoDir = makeTempRepo(t);
  for (const [flag, expectOutput] of [
    ['--reprokit-invalid-node-option', 'bad option: --reprokit-invalid-node-option'],
    ['--require', '--require requires an argument'],
    ['--input-type=invalid', '--input-type must be'],
  ]) {
    const result = runCheck(`${NODE_COMMAND} ${flag}`, { repoDir, expectOutput });
    assert.ok(result.stderr.includes(expectOutput));
    assert.equal(result.exitCode, 9);
    assert.equal(result.status, 'LAUNCH_ERROR');
    assert.equal(result.executionError, 'NODE_STARTUP_FAILED');
    assert.equal(result.ok, false);
  }
});

test('a dependency error inside a running check can still reproduce a bug', (t) => {
  const repoDir = makeTempRepo(t);
  const script = 'check-dependency.cjs';
  fs.writeFileSync(path.join(repoDir, script), 'require("./missing-dependency-4fb24.cjs");');
  const result = runCheck(`${NODE_COMMAND} ${script}`, {
    repoDir, expectOutput: "Cannot find module './missing-dependency-4fb24.cjs'"
  });
  assert.equal(result.status, 'REPRODUCED');
  assert.equal(result.exitCode, 1);
});

test('exit 9 inside a running check is not necessarily a Node startup error', (t) => {
  const repoDir = makeTempRepo(t);
  const script = 'check-option.cjs';
  for (const expectOutput of ['bad option: synthetic app option', 'node.exe: application option rejected']) {
    fs.writeFileSync(path.join(repoDir, script), `console.error(${JSON.stringify(expectOutput)}); process.exit(9);`);
    const result = runCheck(script, { repoDir, expectOutput });
    assert.equal(result.status, 'REPRODUCED');
    assert.equal(result.exitCode, 9);
  }
});

test('a zero exit never reproduces a failure even if the marker is printed', (t) => {
  const repoDir = makeTempRepo(t);
  fs.writeFileSync(path.join(repoDir, 'pass.cjs'), 'console.log("specific regression marker");');
  const result = runCheck('pass.cjs', { repoDir, expectOutput: 'specific regression marker' });
  assert.equal(result.status, 'NOT_REPRODUCED');
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 0);
});

test('timeout is recorded as an execution failure, including for the after phase', async (t) => {
  const repoDir = makeTempRepo(t);
  fs.writeFileSync(path.join(repoDir, 'slow.cjs'), 'setTimeout(() => process.exit(1), 2500);');
  let output = '';
  const code = await runCli(
    ['check', 'slow.cjs', '--repo-dir', repoDir, '--phase', 'after', '--timeout-ms=300', '--json'],
    { stdout: (s) => { output += s; }, stderr: () => {} }
  );
  assert.equal(code, 1);
  const result = JSON.parse(output);
  assert.equal(result.status, 'TIMED_OUT');
  assert.equal(result.exitCode, null);
  assert.equal(result.executionError, 'ETIMEDOUT');
  assert.equal(buildSummary({ repoDir }).after.status, 'TIMED_OUT');
});

test('a missing launch directory has no fabricated exit code', (t) => {
  const repoDir = path.join(makeTempRepo(t), 'missing');
  const result = runCheck('node --version', { repoDir, expectOutput: 'node' });
  assert.equal(result.status, 'LAUNCH_ERROR');
  assert.equal(result.exitCode, null);
  assert.equal(result.executionError, 'ENOENT');
});

test('legacy output and history remain available but legacy verdicts do not verify a fix', (t) => {
  const repoDir = makeTempRepo(t);
  const proofDir = path.join(repoDir, '.reprokit');
  fs.mkdirSync(proofDir);
  const legacy = {
    before: { version: 2, phase: 'before', command: 'old.cjs', status: 'REPRODUCED', exitCode: 1, output: 'old failure output' },
    after: { version: 2, phase: 'after', command: 'old.cjs', status: 'VERIFIED_FIXED', exitCode: 0, output: 'old pass output' }
  };
  const proofPath = path.join(proofDir, 'proof.json');
  fs.writeFileSync(proofPath, JSON.stringify(legacy));
  const summary = buildSummary({ repoDir });
  assert.equal(summary.ready, false);
  assert.equal(summary.verdict, 'INCOMPLETE_PROOF');
  assert.match(summary.markdown, /UNVERIFIED_LEGACY/);
  assert.match(summary.markdown, /old failure output/);
  assert.match(summary.markdown, /old pass output/);
  assert.deepEqual(JSON.parse(fs.readFileSync(proofPath, 'utf8')), legacy);

  fs.writeFileSync(path.join(repoDir, 'pass.cjs'), 'process.exit(0);');
  const next = runCheck('pass.cjs', { repoDir, phase: 'after' });
  assert.deepEqual(next.proof.history.slice(0, 2), [legacy.before, legacy.after]);
  assert.equal(buildSummary({ repoDir }).ready, false);
});

test('unreadable evidence is left in place rather than being silently replaced', (t) => {
  const repoDir = makeTempRepo(t);
  const proofDir = path.join(repoDir, '.reprokit');
  fs.mkdirSync(proofDir);
  const proofPath = path.join(proofDir, 'proof.json');
  fs.writeFileSync(proofPath, '{invalid');
  assert.throws(() => runCheck('node --version', { repoDir, phase: 'after' }), /left unchanged/);
  assert.equal(fs.readFileSync(proofPath, 'utf8'), '{invalid');
});

test('normalizeCommandForPlatform rewrites leading npm/npx to .cmd on win32', () => {
  assert.equal(normalizeCommandForPlatform('npm test', 'win32'), 'npm.cmd test');
  assert.equal(normalizeCommandForPlatform('npx vitest run', 'win32'), 'npx.cmd vitest run');
  assert.equal(normalizeCommandForPlatform('npm test', 'linux'), 'npm test');
});

test('CLI --help and --version exit 0 via binary entrypoint', () => {
  const helpOut = execFileSync(process.execPath, [BIN_PATH, '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /reprokit init <issueRefOrUrl>/);
  assert.match(helpOut, /reprokit check <reproCmdOrScript>/);

  const versionOut = execFileSync(process.execPath, [BIN_PATH, '--version'], { encoding: 'utf8' });
  assert.equal(versionOut.trim(), '0.1.0');
});

test('repository contains zero U+2014 em dashes across all files', () => {
  const files = collectProjectFiles(PROJECT_ROOT);
  assert.ok(files.length >= 8);
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(
      content.includes('\u2014'),
      false,
      `Found forbidden U+2014 em dash in ${path.relative(PROJECT_ROOT, file)}`
    );
  }
});
