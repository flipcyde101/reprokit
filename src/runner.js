import { spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_CAPTURED_CHARS = 16_384;

export function normalizeCommandForPlatform(command, platform = process.platform) {
  const trimmed = String(command ?? '').trim();
  if (!trimmed) {
    throw new Error('Reproduction command or script path is required.');
  }
  if (platform === 'win32') {
    return trimmed.replace(/^(npm|npx)(?=\s|$)/i, (match) => `${match}.cmd`);
  }
  return trimmed;
}

function truncateOutput(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  if (normalized.length <= MAX_CAPTURED_CHARS) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_CAPTURED_CHARS)}\n...[truncated]`;
}

export function capturedOutputIncludes(stream, expected) {
  return (stream ?? '').slice(0, MAX_CAPTURED_CHARS).includes(expected);
}

function nodeStartupFailed(exitCode, stderr) {
  if (exitCode === 9) {
    const diagnostic = /^(?:[^\r\n]*[\\/])?node(?:js)?(?:\.exe)?: ([^\r\n]+)/im.exec(stderr)?.[1];
    return diagnostic !== undefined &&
      /^(?:bad option: |--\S+ (?:requires an argument|must be )|.+ is not allowed in NODE_OPTIONS)/.test(diagnostic);
  }
  // A missing entry point has an empty require stack, unlike a dependency error in the check.
  return exitCode === 1 && /^node:internal\/modules\/cjs\/loader:\d+\r?$/m.test(stderr) &&
    /^\[?Error: Cannot find module /m.test(stderr) &&
    /^[ \t]+code: 'MODULE_NOT_FOUND',\r?\n[ \t]+requireStack: \[\]\r?$/m.test(stderr);
}

function readCheckScript(file) {
  try {
    const realPath = fs.realpathSync.native(file);
    if (!fs.statSync(realPath).isFile()) return null;
    return { path: realPath, sha256: hash('sha256', fs.readFileSync(realPath)) };
  } catch {
    return null;
  }
}

export function sameCheckScript(before, after) {
  return Boolean(before?.path && before.sha256 && before.path === after?.path && before.sha256 === after.sha256);
}

export function executeReproCommand(reproCmdOrScript, options = {}) {
  const repoDir = path.resolve(options.repoDir ?? process.cwd());
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? 60_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error('Timeout must be a positive integer in milliseconds (maximum 2147483647).');
  }
  const rawInput = String(reproCmdOrScript ?? '').trim();
  if (!rawInput) {
    throw new Error('Reproduction command or script path is required.');
  }

  const candidateScript = path.resolve(repoDir, rawInput);
  const isExistingScript = fs.existsSync(candidateScript) && fs.statSync(candidateScript, { throwIfNoEntry: false })?.isFile();
  const ext = isExistingScript ? path.extname(candidateScript).toLowerCase() : '';
  const interpreter = ['.js', '.mjs', '.cjs'].includes(ext) ? process.execPath : ext === '.sh' ? 'sh' : null;
  const effectiveCommand = interpreter ? `${interpreter} ${rawInput}` : normalizeCommandForPlatform(rawInput, platform);
  // Do not guess which file an opaque shell command will run.
  const initialScript = interpreter ? readCheckScript(candidateScript) : null;

  const started = Date.now();
  const result = spawnSync(interpreter ?? effectiveCommand, interpreter ? [candidateScript] : [], {
    cwd: repoDir,
    env: options.env ?? process.env,
    shell: !interpreter,
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    killSignal: 'SIGKILL'
  });

  const durationMs = Math.max(0, Date.now() - started);
  const stdout = truncateOutput(result.stdout ?? '');
  const errorSuffix = result.error ? `\n${result.error.message}` : '';
  const stderr = truncateOutput(`${result.stderr ?? ''}${errorSuffix}`);
  const exitCode = result.status ?? null;
  const shellLaunchFailed = !interpreter && ([126, 127, 9009].includes(exitCode) ||
    /^'.+' is not recognized as an internal or external command,/m.test(result.stderr ?? ''));
  const executionError = result.error?.code ??
    (result.signal ? 'SIGNALLED' : shellLaunchFailed ? 'SHELL_LAUNCH_FAILED' :
      nodeStartupFailed(exitCode, result.stderr ?? '') ? 'NODE_STARTUP_FAILED' : null);
  const finalScript = initialScript && readCheckScript(candidateScript);

  return {
    command: rawInput,
    effectiveCommand,
    checkScript: sameCheckScript(initialScript, finalScript) ? initialScript : null,
    exitCode,
    executionError,
    signal: result.signal ?? null,
    durationMs,
    stdout,
    stderr,
    output: [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join('\n')
  };
}
