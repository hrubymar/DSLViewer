'use strict';
/**
 * Test runner wrapper: runs the node:test suite, echoes its output,
 * and on failure in GitHub Actions also emits the failing-test
 * details as ::error:: workflow annotations. Annotations are visible
 * through the public API even when job logs require sign-in, which
 * makes platform-specific CI failures (e.g. Windows-only) diagnosable
 * without downloading logs.
 */
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const root = path.join(__dirname, '..');
const result = spawnSync(process.execPath, ['--test', 'test/*.test.js'], {
  cwd: root,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
const out = `${result.stdout || ''}${result.stderr || ''}`;
process.stdout.write(out);
if (result.error) {
  console.error(result.error);
  process.exit(1);
}
if (result.status !== 0 && process.env.GITHUB_ACTIONS === 'true') {
  const marker = out.indexOf('failing tests:');
  const details = (marker >= 0 ? out.slice(marker) : out.slice(-8000))
    .replace(/\x1b\[[0-9;]*m/g, '');
  const escape = (s) => s.replace(/%/g, '%25')
    .replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  for (let i = 0; i < details.length && i < 18000; i += 3000) {
    console.log(`::error title=npm test failure::${escape(details.slice(i, i + 3000))}`);
  }
}
process.exit(result.status == null ? 1 : result.status);
