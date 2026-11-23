import { spawnSync } from 'node:child_process';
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
    (shellLaunchFailed ? 'SHELL_LAUNCH_FAILED' : result.signal ? 'SIGNALLED' : null);

  return {
    command: rawInput,
    effectiveCommand,
    exitCode,
    executionError,
    signal: result.signal ?? null,
    durationMs,
    stdout,
    stderr,
    output: [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join('\n')
  };
}
