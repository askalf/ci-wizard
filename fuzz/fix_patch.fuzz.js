// Fuzz the patch path: `--fix` writes a diff against another repository's workflow file, which is
// untrusted input from the first byte to the last. Each of the three patches (the concurrency
// group, the pins, the timeouts) is planned for the fuzzed file, with a commit for every tag it
// references and a limit for every job it declares. Contracts: a plan is a refusal or a patch,
// never a throw; a patched file still parses, references nothing unpinned that the plan did not
// list as left, and differs from the file only in what the patches set (a pin that reaches an
// `env` value through an anchor fails here); and the diff, applied by a strict unified-diff reader
// written here apart from the code that makes it, gives exactly the patched text, for each plan
// alone and for the plans of one file together.
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'yaml';
import { applyEdits, filePatch, pinTargets, planFix } from '../src/fix.mjs';
import { scanWorkflow } from '../src/scans.mjs';
import { parseWorkflow } from '../src/workflow.mjs';

process.removeAllListeners('warning');

const PATH = '.github/workflows/ci.yml';
const MARK = '\\ No newline at end of file';

function fail(msg) {
  throw new Error(msg);
}

/** `text` with a unified diff of one file applied, every context and removed line checked. */
function applyUnified(text, patch) {
  const open = !text.endsWith('\n');
  const src = text.split('\n');
  if (!open) src.pop();
  const lines = patch.split('\n');
  if (lines.pop() !== '') fail('the patch does not end with a line feed');
  if (lines[0] !== `diff --git a/${PATH} b/${PATH}` || lines[1] !== `--- a/${PATH}` || lines[2] !== `+++ b/${PATH}`) fail('the patch header is not the file\'s');
  const out = [];
  let at = 0;
  let i = 3;
  let endsOpen = open;
  while (i < lines.length) {
    const h = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(lines[i]);
    if (!h) fail(`not a hunk header: ${lines[i]}`);
    i += 1;
    const [oldStart, oldCount, newStart, newCount] = h.slice(1).map(Number);
    if (oldStart - 1 < at) fail('hunks overlap or are out of order');
    while (at < oldStart - 1) out.push(src[at++]);
    if (out.length !== newStart - 1) fail('a hunk\'s new start does not follow the lines before it');
    let olds = 0;
    let news = 0;
    while (olds < oldCount || news < newCount) {
      const l = lines[i];
      if (l === undefined) fail('a hunk ends before its counts');
      i += 1;
      const marked = lines[i] === MARK;
      if (marked) i += 1;
      const body = l.slice(1);
      if (l[0] === ' ' || l[0] === '-') {
        if (src[at] !== body) fail('a context or removed line is not the file\'s line');
        if (marked !== (open && at === src.length - 1)) fail('the missing line end is marked on the wrong old line');
        at += 1;
        olds += 1;
      }
      if (l[0] === ' ' || l[0] === '+') {
        out.push(body);
        news += 1;
        // The last line of the new file ends as its own mark says.
        endsOpen = marked;
      } else if (l[0] !== '-') fail(`not a diff line: ${l}`);
    }
    if (olds !== oldCount || news !== newCount) fail('a hunk\'s counts do not match its lines');
  }
  const last = at === src.length;
  while (at < src.length) out.push(src[at++]);
  return out.join('\n') + ((last ? endsOpen : open) ? '' : '\n');
}

// What no patch may touch: the workflow as a copy that shares no object (an alias becomes a value
// of its own) with the three things the patches set taken out. A patch that reaches anything else,
// a value an anchor repeats in an `env` say, changes this.
// Read without the parser's limit on alias expansion: a patch is planned for a file past it, when
// the copy below stays within what the planner itself copies.
const QUIET = { logLevel: 'error', maxAliasCount: -1 };
// The copy is made value by value, not through JSON text: a long string that aliases repeat at
// thousands of places is one string in the copy, and would be written out at each of them in the
// text, past the longest string there is.
const copy = (v) => {
  if (Array.isArray(v)) return v.map(copy);
  return v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, copy(x)])) : v;
};
function untouched(text) {
  const js = copy(parse(text, QUIET) ?? null);
  if (!js || typeof js !== 'object' || Array.isArray(js)) return js;
  delete js.concurrency;
  for (const j of Object.values(js.jobs && typeof js.jobs === 'object' ? js.jobs : {})) {
    if (!j || typeof j !== 'object') continue;
    delete j['timeout-minutes'];
    if (typeof j.uses === 'string') j.uses = '';
    for (const st of Array.isArray(j.steps) ? j.steps : []) {
      if (st && typeof st === 'object' && typeof st.uses === 'string') st.uses = '';
    }
  }
  return js;
}

export function fuzz(data) {
  const text = data.toString('utf8');
  const files = new Map([[PATH, text]]);
  const pins = new Map(pinTargets(files, { self: 'o/r' }).map((t, i) => [t.key, { sha: i.toString(16).padStart(8, '0').repeat(5) }]));
  const ids = Object.keys(parseWorkflow(text).jobs || {});
  const plans = [
    planFix('cancel', PATH, text),
    planFix('pins', PATH, text, { pins, self: 'o/r' }),
    planFix('timeouts', PATH, text, { jobs: ids.slice(0, 32).map((id, i) => ({ id, minutes: 5 + i })) }),
  ];
  const before = scanWorkflow(text).unpinned.length;
  const good = [];
  for (const p of plans) {
    if (!p || p.path !== PATH) fail('a plan lost its path');
    if (p.refused !== undefined) {
      if (typeof p.refused !== 'string' || !p.refused || p.edits) fail('a refusal has no reason, or carries edits');
      continue;
    }
    if (!Array.isArray(p.edits) || !p.edits.length) fail('a plan that is no refusal has no edit');
    const after = applyEdits(text, p.edits);
    if (applyUnified(text, filePatch(PATH, text, [p]).patch) !== after) fail('the diff of one plan does not give its patched text');
    if (!isDeepStrictEqual(untouched(after), untouched(text))) fail('a patch changed something other than what it sets');
    good.push(p);
  }
  const pinned = plans[1];
  if (!pinned.refused) {
    const still = scanWorkflow(applyEdits(text, pinned.edits)).unpinned;
    if (still.length >= before) fail('the pin patch pinned nothing');
    if (still.some((u) => !pinned.left.some((l) => l.uses === u.uses))) fail('a reference left unpinned is not listed');
    // Each reference it says it pinned is in the patched file as that reference at its commit.
    const jobs = Object.values(parse(applyEdits(text, pinned.edits), QUIET).jobs || {}).filter((j) => j && typeof j === 'object');
    const used = new Set(jobs.flatMap((j) => [j.uses, ...(Array.isArray(j.steps) ? j.steps.map((st) => st && st.uses) : [])]));
    for (const p of pinned.pinned) {
      if (!/^[0-9a-f]{40}$/.test(p.sha) || !used.has(`${p.uses.slice(0, p.uses.indexOf('@'))}@${p.sha}`)) fail('a reference the patch says it pinned is not in the patched file at its commit');
    }
  }
  if (!good.length) return;
  const { patch, kept, dropped } = filePatch(PATH, text, good);
  if (kept.length + dropped.length !== good.length || !kept.length) fail('the combined patch lost a plan');
  if (applyUnified(text, patch) !== applyEdits(text, kept.flatMap((p) => p.edits))) fail('the combined diff does not give the combined text');
}
