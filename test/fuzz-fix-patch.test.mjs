/**
 * The fix_patch fuzz target, run as CI's fuzzer runs it: on its seeds, and on a file its own check
 * once could not read though the planner was right about it.
 */
import assert from 'node:assert/strict';
import { constants } from 'node:buffer';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fuzz } from '../fuzz/fix_patch.fuzz.js';
import { pinFix } from '../src/fix.mjs';

const SEEDS = join(dirname(fileURLToPath(import.meta.url)), '..', 'fuzz', 'seeds', 'fix_patch');

test('fix_patch fuzz target: every seed passes', () => {
  const seeds = readdirSync(SEEDS);
  assert.ok(seeds.length > 0);
  for (const name of seeds) assert.doesNotThrow(() => fuzz(readFileSync(join(SEEDS, name))), name);
});

test('fix_patch fuzz target: a long string that aliases repeat is checked without being written out', () => {
  // An 8 KiB scalar under 16 levels of lists that each hold the one before twice: 65,536 places,
  // one string. The planner's copy holds it once and stays inside its budget, so a patch is
  // offered; as JSON text the last level alone is longer than a string can be, which is how the
  // target's own check used to copy the file ("Invalid string length", reported as a crash).
  const length = 8192;
  const levels = 16;
  const text = `on: pull_request\nx0: &x0 ${'a'.repeat(length)}\n${Array.from({ length: levels }, (_, i) => `x${i + 1}: &x${i + 1} [*x${i}, *x${i}]\n`).join('')}jobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n`;
  assert.ok(2 ** levels * length > constants.MAX_STRING_LENGTH);
  assert.ok(pinFix('.github/workflows/ci.yml', text, { pins: new Map([['actions/checkout@v4', { sha: 'a'.repeat(40) }]]) }).patch);
  assert.doesNotThrow(() => fuzz(Buffer.from(text)));
});
