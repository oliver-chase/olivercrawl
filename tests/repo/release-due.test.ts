import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../scripts/check-release-due.mjs', import.meta.url));
const scratch: string[] = [];

afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

type Commit = { message: string; date: string; tag?: string };

// Each case gets its own repository, so one timeline cannot leak into another.
// Commits take their dates from the environment, so the timeline is fixed.
function repoWith(commits: Commit[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'release-due-'));
  scratch.push(dir);
  const run = (args: string[], date?: string) => {
    const env = date ? { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : process.env;
    const result = spawnSync('git', args, { cwd: dir, env, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  };
  run(['init', '-q']);
  run(['config', 'user.name', 'Test']);
  run(['config', 'user.email', 'test@example.invalid']);
  run(['config', 'commit.gpgsign', 'false']);
  for (const { message, date, tag } of commits) {
    run(['commit', '--allow-empty', '-q', '-m', message], date);
    if (tag) run(['tag', tag]);
  }
  return dir;
}

const release = { message: 'release', date: '2026-11-01T00:00:00Z', tag: 'v0.21.0' };

describe('check-release-due', () => {
  it.each([
    {
      name: 'fails when the oldest unreleased commit is 15 days old',
      commits: [release, { message: 'safety fix', date: '2026-11-10T00:00:00Z' }],
      status: 1,
      output: ['1 unreleased commit(s) after v0.21.0', 'the oldest 15 days old'],
    },
    {
      name: 'passes when the oldest unreleased commit is 3 days old',
      commits: [release, { message: 'recent fix', date: '2026-11-22T00:00:00Z' }],
      status: 0,
      output: ['the oldest 3 days old'],
    },
    {
      name: 'passes when the newest tag points at the tip of main',
      commits: [release],
      status: 0,
      output: ['0 unreleased commits after v0.21.0'],
    },
  ])('$name', ({ commits, status, output }) => {
    const dir = repoWith(commits);
    const result = spawnSync(process.execPath, [script, '2026-11-25'], { cwd: dir, encoding: 'utf8' });
    expect(result.status).toBe(status);
    for (const text of output) expect(result.stdout).toContain(text);
  });
});
