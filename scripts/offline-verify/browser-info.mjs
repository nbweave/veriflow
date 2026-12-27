// Ordinary browser prerequisite only; does not trace or alter the following tests.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

if (process.argv.length !== 3) throw new Error('EXPECTED_PRIVATE_REPORT_PATH');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(join(root, 'apps/worker/package.json'));
const { chromium } = require('playwright');
const sdk = require('playwright/package.json');
const sdkRequire = createRequire(require.resolve('playwright/package.json'));
const core = dirname(sdkRequire.resolve('playwright-core/package.json'));
const registry = JSON.parse(readFileSync(join(core, 'browsers.json'), 'utf8'));
const sdkDeclaredExecutable = chromium.executablePath();
const resolvedSdkDeclaredExecutable = realpathSync(sdkDeclaredExecutable);
let browser;
let result;
try {
  // Keep the existing test launch convention: no flags, TLS or sandbox changes.
  browser = await chromium.launch({ headless: true });
  result = {
    scope: 'one original SDK prerequisite launch; not every test browser',
    sdkVersion: sdk.version,
    browserVersion: browser.version(),
    sdkDeclaredExecutable,
    resolvedSdkDeclaredExecutable,
    declaredExecutableSha256: createHash('sha256').update(readFileSync(resolvedSdkDeclaredExecutable)).digest('hex'),
    launchedExecutablePath: 'UNKNOWN_NOT_OBSERVED',
    selectionQualification: 'SDK-declared Chromium path can differ from the headless-shell chosen by launch; not process-image attestation',
    playwrightBrowsersPath: process.env.PLAYWRIGHT_BROWSERS_PATH ?? null,
    declaredRegistry: registry.browsers.filter(row => ['chromium', 'chromium-headless-shell'].includes(row.name)),
    declaredExecutablePathWasAliased: sdkDeclaredExecutable !== resolvedSdkDeclaredExecutable,
    launchOptions: { headless: true },
  };
} finally {
  if (browser) await browser.close();
}
if (!result) throw new Error('BROWSER_PREREQUISITE_FAILED');
writeFileSync(process.argv[2], JSON.stringify({ ...result, originalCloseResolved: true }) + '\n', { flag: 'wx', mode: 0o600 });
