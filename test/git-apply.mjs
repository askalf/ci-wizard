// `git apply` for the patch tests: a patch is only right when git takes it and the file after reads
// as intended. Without git on the machine the tests check the patch text alone.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export let hasGit = true;
try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { hasGit = false; }

/** `files` (path -> text) in a fresh directory, `patch` applied by git; path -> the text after, or null without git. */
export function appliedAll(files, patch) {
  if (!hasGit) return null;
  const dir = mkdtempSync(join(tmpdir(), 'ci-wizard-fix-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  writeFileSync(join(dir, 'fix.patch'), patch);
  execFileSync('git', ['apply', '--whitespace=nowarn', 'fix.patch'], { cwd: dir, stdio: 'pipe' });
  return Object.fromEntries(Object.keys(files).map((path) => [path, readFileSync(join(dir, path), 'utf8')]));
}

/** `text` at `path` with `patch` applied by git; the file after, or null without git. */
export function applied(text, patch, path = '.github/workflows/ci.yml') {
  const after = appliedAll({ [path]: text }, patch);
  return after === null ? null : after[path];
}
