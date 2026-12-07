import { execFileSync } from 'node:child_process';
import { projectRoot } from '../../../services/lib/runtime-config.mjs';

export function getArgValue(flag) {
  const index = process.argv.indexOf(flag);
  if (index === -1) {
    return '';
  }

  return process.argv[index + 1] || '';
}

function runGit(args) {
  return execFileSync('git', args, {
    cwd: projectRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function normalizeLines(value) {
  return String(value || '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function listChangedFiles({ base = '', head = 'HEAD', diffFilter = 'ACMR' } = {}) {
  if (base && head) {
    // Three-dot (A...B) compares merge-base(A,B) to B, so this returns the
    // files THIS branch actually changed since diverging from base — not
    // files that only differ because base has moved forward with other PRs.
    // Two-dot (A..B) would incorrectly flag unrelated files when the PR
    // branch is behind main, producing noisy or false CI failures (e.g. the
    // script-size guardrail tripping on a file this PR never touched).
    return normalizeLines(runGit(['diff', '--name-only', `--diff-filter=${diffFilter}`, `${base}...${head}`]));
  }

  if (head) {
    return normalizeLines(runGit(['show', '--pretty=', '--name-only', '--diff-filter=' + diffFilter, head]));
  }

  return normalizeLines(runGit(['ls-files']));
}

export function listCommitSubjects({ base = '', head = 'HEAD' } = {}) {
  if (base && head) {
    return normalizeLines(runGit(['log', '--format=%s', `${base}..${head}`]));
  }

  if (head) {
    return normalizeLines(runGit(['log', '--format=%s', '-n', '1', head]));
  }

  return [];
}
