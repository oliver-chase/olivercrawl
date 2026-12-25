#!/usr/bin/env node
// Release-due check: fails when commits on main past the newest v* tag are over 14 days old.
// Run weekly by .github/workflows/check.yml, never by `npm run check`.
//   node scripts/check-release-due.mjs [YYYY-MM-DD]   # the date to judge from; default today

import { execFileSync } from 'node:child_process';

const MAX_AGE_DAYS = 14;
const DAY_MS = 86_400_000;

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

const judgeFrom = process.argv[2] ? Date.parse(process.argv[2]) : Date.now();
if (Number.isNaN(judgeFrom)) {
  console.error(`check-release-due: not a date: ${process.argv[2]}`);
  process.exit(2);
}

let tag;
try {
  tag = git('describe', '--tags', '--abbrev=0', '--match', 'v*');
} catch {
  console.error('check-release-due: no v* tag is reachable from HEAD, so no release has been cut');
  process.exit(1);
}

// Committer times, newest first, so the last line is the oldest unreleased commit.
const times = git('log', '--format=%ct', `${tag}..HEAD`).split('\n').filter(Boolean).map(Number);
if (times.length === 0) {
  console.log(`check-release-due: 0 unreleased commits after ${tag}`);
  process.exit(0);
}

const oldestMs = times.at(-1) * 1000;
const ageDays = Math.floor((judgeFrom - oldestMs) / DAY_MS);
const summary = `${times.length} unreleased commit(s) after ${tag}, the oldest ${ageDays} days old`;

if (judgeFrom - oldestMs > MAX_AGE_DAYS * DAY_MS) {
  console.log(`check-release-due: FAIL ${summary} (limit ${MAX_AGE_DAYS} days). Tag a release.`);
  process.exit(1);
}
console.log(`check-release-due: ok ${summary} (limit ${MAX_AGE_DAYS} days)`);
