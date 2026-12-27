#!/usr/bin/env node

import { existsSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = new URL('../', import.meta.url);
const ROOT_PATH = fileURLToPath(ROOT);

export function inspectText(file, content) {
  const issues = [];
  const lines = content.split(/\r?\n/u);

  for (const [index, line] of lines.entries()) {
    const lineNumber = index + 1;
    const trailingWhitespace = line.match(/[\t ]+$/u)?.[0];
    const isMarkdownHardBreak = extname(file).toLowerCase() === '.md' && trailingWhitespace === '  ';

    if (trailingWhitespace && !isMarkdownHardBreak) {
      issues.push({ file, line: lineNumber, kind: 'trailing-whitespace' });
    }

    if (/^(?:<{7}|>{7})(?:[\t ]|$)/u.test(line)) {
      issues.push({ file, line: lineNumber, kind: 'merge-conflict-marker' });
    }
  }

  if (extname(file).toLowerCase() === '.json') {
    try {
      JSON.parse(content);
    } catch (error) {
      issues.push({
        file,
        line: 1,
        kind: 'invalid-json',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return issues;
}

export function classifyAudit(output, commandExitCode) {
  let report;
  try {
    report = JSON.parse(output);
  } catch {
    report = undefined;
  }

  const vulnerabilityCounts = report?.metadata?.vulnerabilities;
  const high = Number(vulnerabilityCounts?.high ?? 0);
  const critical = Number(vulnerabilityCounts?.critical ?? 0);
  const advisories = Object.values(report?.advisories ?? {});
  const blockingAdvisories = advisories.filter((advisory) =>
    ['high', 'critical'].includes(String(advisory?.severity ?? '').toLowerCase()),
  );

  if (high > 0 || critical > 0 || blockingAdvisories.length > 0) {
    return {
      blocking: true,
      reason: `dependency audit found ${high} high and ${critical} critical vulnerabilities`,
    };
  }

  if (commandExitCode === 0) {
    return { blocking: false, reason: 'dependency audit passed' };
  }

  const registryUnavailable =
    /(?:ERR_PNPM_META_FETCH_FAIL|ERR_PNPM_REGISTR|ECONNRESET|ECONNREFUSED|ENETUNREACH|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|fetch failed|socket hang up|registry[^\n]*(?:unavailable|timed out)|429 Too Many Requests|5\d\d (?:Service Unavailable|Bad Gateway|Gateway Timeout))/iu.test(
      output,
    );

  if (registryUnavailable) {
    return {
      blocking: false,
      warning: true,
      reason: 'dependency audit could not reach the package registry; no vulnerability result was available',
    };
  }

  return {
    blocking: true,
    reason: `dependency audit failed without a recognized registry outage (exit ${commandExitCode})`,
  };
}

function trackedFiles() {
  const result = spawnSync('git', ['ls-files', '-z'], {
    cwd: ROOT_PATH,
    encoding: 'buffer',
  });
  if (result.status !== 0) {
    throw new Error(`git ls-files failed: ${result.stderr.toString('utf8').trim()}`);
  }
  return result.stdout
    .toString('utf8')
    .split('\0')
    .filter(Boolean);
}

function checkShellSyntax(files) {
  const issues = [];
  for (const file of files.filter((candidate) => candidate.endsWith('.sh'))) {
    const result = spawnSync('bash', ['-n', file], {
      cwd: ROOT_PATH,
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      issues.push({
        file,
        line: 1,
        kind: 'invalid-shell-syntax',
        detail: result.stderr.trim(),
      });
    }
  }
  return issues;
}

function runFileGate() {
  const files = trackedFiles();
  const presentFiles = files.filter((file) => existsSync(join(ROOT_PATH, file)));
  const issues = [];

  for (const file of presentFiles) {
    const absolute = join(ROOT_PATH, file);
    // `git ls-files` intentionally includes tracked paths deleted in the
    // current change. A deletion is not a malformed file and must not make
    // the content gate crash before the diff can be reviewed.
    const content = readFileSync(absolute);
    if (content.includes(0)) {
      continue;
    }
    issues.push(...inspectText(file, content.toString('utf8')));
  }

  issues.push(...checkShellSyntax(presentFiles));

  if (issues.length > 0) {
    for (const issue of issues) {
      const detail = issue.detail ? `: ${issue.detail}` : '';
      console.error(`${issue.file}:${issue.line}: ${issue.kind}${detail}`);
    }
    console.error(`Quality gate failed with ${issues.length} issue(s).`);
    process.exitCode = 1;
    return;
  }

  console.log(`Quality gate passed for ${presentFiles.length} present tracked files (${files.length - presentFiles.length} tracked deletion(s) skipped).`);
}

function runAuditClassifier(reportPath, exitCode) {
  if (!reportPath || !/^\d+$/u.test(String(exitCode ?? ''))) {
    console.error('Usage: node scripts/quality-gate.mjs audit <report-path> <command-exit-code>');
    process.exitCode = 2;
    return;
  }

  const result = classifyAudit(readFileSync(reportPath, 'utf8'), Number(exitCode));
  if (result.blocking) {
    console.error(`Dependency audit blocked CI: ${result.reason}.`);
    process.exitCode = 1;
    return;
  }

  if (result.warning) {
    console.log(`::warning title=Dependency audit unavailable::${result.reason}.`);
    return;
  }

  console.log(result.reason);
}

const isEntryPoint = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntryPoint) {
  if (process.argv[2] === 'audit') {
    runAuditClassifier(process.argv[3], process.argv[4]);
  } else {
    runFileGate();
  }
}
