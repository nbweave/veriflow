#!/usr/bin/env node

import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = new URL('../', import.meta.url);
const ROOT_PATH = fileURLToPath(ROOT);
const ALLOW_MARKER = /secret-scan:\s*allow=[A-Za-z0-9][A-Za-z0-9 _.\/-]{2,80}\s*$/iu;
const EXPLICIT_PLACEHOLDER = /^(?:\$\{[^}]+\}|\$\d+|\{\{[^}]+\}\}|<[^>]+>|\[redacted\]|JBSWY3DPEHPK3PXP|(?:change|replace)(?:[-_ ].+)?|placeholder|example|dummy|fake|redacted|not[-_ ]?set|your[-_ ].+|(?:test|fixture|mock|local|dev|ci)(?:[-_ ].+)?|x{8,})$/iu;
const SENSITIVE_KEY = String.raw`(?:[A-Za-z0-9]+[_-])*(?:password|passwd|secret|token|api[_-]?key)(?:[_-]base32)?`;
const SOURCE_SENSITIVE_KEY = String.raw`(?:(?:[A-Za-z0-9]+[_-])*(?:password|passwd|secret|api[_-]?key)(?:[_-]base32)?|(?:access|auth|client|refresh|bearer|worker[_-]callback)[_-]token)`;

const TOKEN_PATTERNS = [
  ['private-key', /-----BEGIN (?:(?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/gu],
  ['age-private-key', /AGE-SECRET-KEY-1[0-9A-Z]{20,}/gu],
  ['github-token', /(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/gu],
  ['gitlab-token', /glpat-[0-9A-Za-z_-]{20,}/gu],
  ['npm-token', /npm_[0-9A-Za-z]{36,}/gu],
  ['aws-access-key', /(?:AKIA|ASIA)[0-9A-Z]{16}/gu],
  ['google-api-key', /AIza[0-9A-Za-z_-]{35}/gu],
  ['slack-token', /xox[baprs]-[0-9A-Za-z-]{20,}/gu],
  ['stripe-live-secret', /sk_live_[0-9A-Za-z]{20,}/gu],
];

function lineNumberAt(content, index) {
  return content.slice(0, index).split('\n').length;
}

function lineAt(content, index) {
  const start = content.lastIndexOf('\n', index - 1) + 1;
  const end = content.indexOf('\n', index);
  return content.slice(start, end === -1 ? content.length : end);
}

function isAllowedLine(line) {
  return ALLOW_MARKER.test(line);
}

function isPlaceholder(value) {
  const normalized = value.trim().replace(/^['"`]|['"`]$/gu, '');
  return normalized.length === 0 || EXPLICIT_PLACEHOLDER.test(normalized);
}

function isExplicitTestPath(file) {
  return (
    /(?:^|\/)(?:test|tests|fixtures?|mocks?)(?:\/|$)/iu.test(file) ||
    /\.(?:test|spec)\.[^/]+$/iu.test(file) ||
    file.startsWith('apps/fixture/') ||
    file.startsWith('playwright-pilot/')
  );
}

function looksLikeCredentialLiteral(value) {
  if (value.length < 12) {
    return false;
  }
  const classes = [/[a-z]/u, /[A-Z]/u, /\d/u, /[^A-Za-z0-9]/u].filter((pattern) => pattern.test(value)).length;
  return value.length >= 24 || classes >= 3;
}

function isConfigFile(file) {
  return (
    /(?:^|\/)\.env(?:\.[^/]+)?$/u.test(file) ||
    /\.(?:ya?ml|json|toml|ini|conf)$/iu.test(file)
  );
}

export function scanContent(file, content) {
  const findings = [];
  const seen = new Set();

  const record = (kind, index, allowReviewedException = true) => {
    const line = lineAt(content, index);
    if (allowReviewedException && isAllowedLine(line)) {
      return;
    }
    const lineNumber = lineNumberAt(content, index);
    const key = `${file}:${lineNumber}:${kind}`;
    if (!seen.has(key)) {
      findings.push({ file, line: lineNumber, kind });
      seen.add(key);
    }
  };

  for (const [kind, pattern] of TOKEN_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of content.matchAll(pattern)) {
      record(kind, match.index ?? 0, false);
    }
  }

  if (!isExplicitTestPath(file) && !file.startsWith('docs/')) {
    const quotedSensitiveAssignment = new RegExp(
      String.raw`\b${SOURCE_SENSITIVE_KEY}\b[\t ]*[:=][\t ]*['"\u0060]([^'"\u0060\r\n]+)['"\u0060]`,
      'giu',
    );
    for (const match of content.matchAll(quotedSensitiveAssignment)) {
      const value = match[1] ?? '';
      if (!isPlaceholder(value) && looksLikeCredentialLiteral(value)) {
        record('hardcoded-sensitive-value', match.index ?? 0);
      }
    }
  }

  if (isConfigFile(file)) {
    const configSensitiveAssignment = new RegExp(
      String.raw`^(?:[\t ]*[-]?[\t ]*)?['"]?${SENSITIVE_KEY}['"]?[\t ]*[:=][\t ]*(?:['"\u0060]([^'"\u0060\r\n]*)['"\u0060]|([^\s,;#\r\n]*))`,
      'gimu',
    );
    for (const match of content.matchAll(configSensitiveAssignment)) {
      const value = match[1] ?? match[2] ?? '';
      const isNestedConfigValue = value === '{' || value === '[';
      if (!isNestedConfigValue && !isPlaceholder(value)) {
        record('hardcoded-sensitive-value', match.index ?? 0);
      }
    }
  }

  const credentialUrl = /\b[a-z][a-z0-9+.-]*:\/\/([^\s/:@]+):([^\s/@]+)@/giu;
  for (const match of content.matchAll(credentialUrl)) {
    if (
      !isExplicitTestPath(file) &&
      !isPlaceholder(match[1] ?? '') &&
      !isPlaceholder(match[2] ?? '')
    ) {
      record('credential-in-url', match.index ?? 0);
    }
  }

  return findings;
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

export function presentTrackedFiles(files, rootPath = ROOT_PATH) {
  return files.filter((file) => existsSync(join(rootPath, file)));
}

function main() {
  const files = trackedFiles();
  const presentFiles = presentTrackedFiles(files);
  const findings = [];

  for (const file of presentFiles) {
    const content = readFileSync(join(ROOT_PATH, file));
    if (content.includes(0)) {
      continue;
    }
    findings.push(...scanContent(file, content.toString('utf8')));
  }

  if (findings.length > 0) {
    for (const finding of findings) {
      console.error(`${finding.file}:${finding.line}: possible ${finding.kind} (value suppressed)`);
    }
    console.error(`Secret scan failed with ${findings.length} finding(s).`);
    process.exitCode = 1;
    return;
  }

  console.log(`Secret scan passed for ${presentFiles.length} present tracked files (${files.length - presentFiles.length} tracked deletion(s) skipped).`);
}

const isEntryPoint = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntryPoint) {
  main();
}
