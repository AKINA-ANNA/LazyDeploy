import { existsSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { lastMeaningfulLine, runCli, sensitiveEnvValues } from './cliRunner.js';

function within(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

export function splitCommandArgs(commandString) {
  const raw = String(commandString ?? '').trim();
  if (!raw) return null;
  if (/[;&|`$<>]/.test(raw)) {
    const err = new Error(`Unsafe shell characters in command: ${raw}`);
    err.code = 'INVALID_BUILD_COMMAND';
    throw err;
  }
  const tokens = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) tokens.push(current);
  if (tokens.length === 0) return null;
  return { cmd: tokens[0], args: tokens.slice(1) };
}

export async function resolveOutputDirectory(folderPath, outputDir = '.') {
  const raw = typeof outputDir === 'string' && outputDir.trim() ? outputDir.trim() : '.';
  if (raw.includes('\0') || path.isAbsolute(raw)) {
    const err = new Error(`Output directory must be a relative path inside the project: ${raw}`);
    err.code = 'INVALID_OUTPUT_DIR';
    throw err;
  }
  const resolved = path.resolve(folderPath, raw);
  if (!within(folderPath, resolved)) {
    const err = new Error('Output directory must stay inside the project folder.');
    err.code = 'INVALID_OUTPUT_DIR';
    throw err;
  }
  let real;
  try {
    real = await realpath(resolved);
  } catch {
    const err = new Error(`Output directory does not exist: ${raw}`);
    err.code = 'INVALID_OUTPUT_DIR';
    throw err;
  }
  if (!within(folderPath, real) || !(await stat(real)).isDirectory()) {
    const err = new Error(`Output path is not a directory: ${raw}`);
    err.code = 'INVALID_OUTPUT_DIR';
    throw err;
  }
  return real;
}

/**
 * Runs local install/build commands when needed.
 * Skips cleanly for backend projects or static projects without package.json/buildCommand.
 */
export async function runLocalBuild(folderPath, blueprint = {}, emitLog = () => {}, options = {}) {
  const hasPackageJson = existsSync(path.join(folderPath, 'package.json'));
  const projectType = String(blueprint?.projectType ?? '').toLowerCase();
  const buildCommand = blueprint?.buildCommand ?? null;
  const installCommand = blueprint?.installCommand ?? null;
  const outputDirectory = blueprint?.outputDirectory ?? '.';

  if (projectType === 'backend' || (!hasPackageJson && !buildCommand)) {
    emitLog('> Skipping local build (static or remote-built project)');
    return { skipped: true, outputDirectory };
  }

  const envVars = options.envVars ?? {};
  const env = { ...(options.env ?? process.env), ...envVars };
  const secrets = [
    ...sensitiveEnvValues(options.env ?? process.env),
    ...Object.values(envVars).filter((v) => typeof v === 'string' && v.length > 0),
  ];

  if (installCommand) {
    const hasNodeModules = existsSync(path.join(folderPath, 'node_modules'));
    if (!hasNodeModules || blueprint?.forceInstall === true) {
      const parsed = splitCommandArgs(installCommand);
      if (parsed) {
        emitLog(`> Running install: ${installCommand}`);
        const installRes = await runCli(parsed.cmd, parsed.args, {
          cwd: folderPath,
          env,
          secrets,
          spawnImpl: options.spawnImpl,
          timeoutMs: options.timeoutMs ?? 10 * 60 * 1000,
          skipLocalBin: true,
          onLine: (line) => emitLog(line),
        });
        if (installRes.code !== 0) {
          const detail = lastMeaningfulLine(installRes.stderr) ?? lastMeaningfulLine(installRes.output);
          const err = new Error(
            detail
              ? `Install command failed with exit code ${installRes.code}. ${detail}`
              : `Install command failed with exit code ${installRes.code}.`,
          );
          err.code = 'BUILD_COMMAND_FAILED';
          throw err;
        }
      }
    } else {
      emitLog('> node_modules already present — skipping install');
    }
  }

  if (buildCommand) {
    const parsed = splitCommandArgs(buildCommand);
    if (parsed) {
      emitLog(`> Running build: ${buildCommand}`);
      const buildRes = await runCli(parsed.cmd, parsed.args, {
        cwd: folderPath,
        env,
        secrets,
        spawnImpl: options.spawnImpl,
        timeoutMs: options.timeoutMs ?? 15 * 60 * 1000,
        onLine: (line) => emitLog(line),
      });
      if (buildRes.code !== 0) {
        const detail = lastMeaningfulLine(buildRes.stderr) ?? lastMeaningfulLine(buildRes.output);
        const err = new Error(
          detail
            ? `Build command failed with exit code ${buildRes.code}. ${detail}`
            : `Build command failed with exit code ${buildRes.code}.`,
        );
        err.code = 'BUILD_COMMAND_FAILED';
        throw err;
      }
    }
  }

  await resolveOutputDirectory(folderPath, outputDirectory);
  emitLog(`> Verified build output directory: ${outputDirectory}`);

  return { skipped: false, outputDirectory };
}
