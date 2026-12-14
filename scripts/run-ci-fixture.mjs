#!/usr/bin/env node
import { spawnSync } from 'node:child_process';

const [fixture, ...args] = process.argv.slice(2);
if (!fixture) {
  console.error('Usage: node scripts/run-ci-fixture.mjs <fixture.mjs> [args...]');
  process.exit(2);
}

const result = spawnSync(process.execPath, [fixture, ...args], {
  encoding: 'utf8',
  maxBuffer: 8 * 1024 * 1024,
});
const stdout = result.stdout || '';
const stderr = result.stderr || '';
if (stdout) process.stdout.write(stdout);
if (stderr) process.stderr.write(stderr);

if (result.error || result.status !== 0) {
  const diagnostic = [result.error?.stack || result.error?.message, stdout, stderr]
    .filter(Boolean)
    .join('\n')
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(-18)
    .join(' | ')
    .slice(-3000);
  const annotation = diagnostic
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
  process.stderr.write(`::error title=CI fixture failure::${annotation}\n`);
  process.exitCode = result.status || 1;
}
