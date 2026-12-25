// Patches for findings, written against the workflow files the audit read: unified diffs that
// `git apply` takes, made only where the change is the whole fix and nothing else in the file has to
// move. Three findings have one: a concurrency group for outdated runs, a commit SHA for each action
// pinned to a tag, and a timeout for each job that has none. Every patch is checked before
// it is offered: the patched file must parse back to the workflow it was with exactly the intended
// change, and the patches to one file are checked again together. The intended change is made on a
// copy of the parsed value that shares nothing, so an edit that reaches a second place through a
// YAML alias does not pass. Where a file, a reference or a job is not one this can patch safely,
// the reason is given instead.
import { isDeepStrictEqual } from 'node:util';
import { isAlias, isMap, isScalar, isSeq, parseAllDocuments, visit } from 'yaml';
import { CANCEL_GROUP } from './advice.mjs';
import { parseUses, scanWorkflow } from './scans.mjs';
import { triggersOf } from './workflow.mjs';

const PR_TRIGGERS = ['pull_request', 'pull_request_target'];
// Lines of context around a change, as git writes them.
const CONTEXT = 3;
// A path the diff header can carry as it is: git quotes anything else, and a file name is chosen by
// whoever can push (a line break in one would start a header of its own).
const PLAIN_PATH = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
// A tag name the pin patch resolves and writes into a comment: letters, digits and . _ / + - only,
// so nothing of it can end the comment, the line or the request path.
const PLAIN_TAG = /^[A-Za-z0-9_][A-Za-z0-9_.+/-]*$/;
const NAME = /^[A-Za-z0-9_.-]+$/;
// No patch is planned for a file longer than this, in bytes of UTF-8. Planning reads a file a few
// times over, in time that grows with its length; a workflow file is a few kilobytes, and one of
// half a megabyte is not a file to edit by patch.
export const MAX_PATCH_BYTES = 512 * 1024;
// Nor for a file with more aliases than this. The parser resolves each alias by going through the
// anchors written before it, so turning a document into a value takes time that grows with the
// square of their number; a workflow that uses anchors has a handful.
export const MAX_PATCH_ALIASES = 1000;
// How a file is parsed here. logLevel: the parser keeps its warnings on the document, but converting
// one to a value would print some (a key that is a collection, quoted from the file) through the
// process. uniqueKeys: the parser's own check compares each key of a mapping with every key before
// it, which is minutes for a file of a few hundred kilobytes of keys; documentOf makes the same
// check in one pass.
const READ = { logLevel: 'error', uniqueKeys: false };
// How a document becomes a value here. The parser's guard against aliases that expand without end
// is off: to apply it, the parser walks the whole document once for an alias inside an anchored
// list, seconds for a file of a few hundred of them. The value it gives shares one object among
// the places that repeat it, so it costs nothing to build; what is done with it here is bounded by
// `unshared`, which stops at what a file can write out.
const VALUE = { maxAliasCount: -1 };

/** The block, indented by `unit` spaces, as lines. */
function cancelBlock(unit) {
  const pad = ' '.repeat(unit);
  return ['concurrency:', `${pad}group: ${CANCEL_GROUP}`, `${pad}cancel-in-progress: true`];
}

/** The offset of the start of the line holding `offset`. */
const lineStart = (text, offset) => text.lastIndexOf('\n', offset - 1) + 1;

/** The offset each line of the file starts at, read once for a file so a line is found without walking it again. */
function lineStarts(text) {
  const starts = [0];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return starts;
}

/** The index (from 0) of the line holding `offset`, by binary search of the line starts. */
function lineAt(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** The file as lines without their line feeds (a carriage return stays on its line), and whether the last line ends. */
function linesOf(text) {
  const finalNewline = text.endsWith('\n');
  const lines = text.split('\n');
  if (finalNewline) lines.pop();
  return { lines, finalNewline };
}

/**
 * Edits in file order, checked: each is { at, remove, add }, replacing `remove` lines from line
 * `at` (from 0) with the lines `add` (no line feeds; a carriage return where the file has them);
 * `remove: 0` inserts before line `at`. An insertion at a line comes before a replacement of it.
 * Throws where two edits take the same line or one reaches past the file.
 */
function ordered(edits, count) {
  const sorted = edits.map((e, i) => ({ ...e, i })).sort((a, b) => a.at - b.at || a.remove - b.remove || a.i - b.i);
  let end = 0;
  for (const e of sorted) {
    if (!Number.isInteger(e.at) || !Number.isInteger(e.remove) || e.remove < 0 || e.at < end || e.at >= count || e.at + e.remove > count) throw new Error('edits overlap or reach past the file');
    end = e.at + e.remove;
  }
  return sorted;
}

/** `text` with the edits applied. Pure. */
export function applyEdits(text, edits) {
  const { lines, finalNewline } = linesOf(text);
  const out = [];
  let i = 0;
  for (const e of ordered(edits, lines.length)) {
    while (i < e.at) out.push(lines[i++]);
    out.push(...e.add);
    i += e.remove;
  }
  while (i < lines.length) out.push(lines[i++]);
  return out.join('\n') + (finalNewline ? '\n' : '');
}

/**
 * The edits as a unified diff (git's form) of the file at `path`: one hunk for each run of edits
 * whose context meets, three lines of context on each side. Lines keep their own ends, and a last
 * line without one is marked as git marks it. Pure.
 */
export function editsPatch(path, text, edits) {
  const { lines, finalNewline } = linesOf(text);
  const sorted = ordered(edits, lines.length);
  const hunks = [];
  for (const e of sorted) {
    const last = hunks[hunks.length - 1];
    if (last && e.at - last.end <= 2 * CONTEXT) {
      last.edits.push(e);
      last.end = e.at + e.remove;
    } else hunks.push({ edits: [e], end: e.at + e.remove });
  }
  const out = [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`];
  const open = (i) => !finalNewline && i === lines.length - 1;
  const mark = '\\ No newline at end of file';
  let delta = 0;
  for (const h of hunks) {
    const from = Math.max(0, h.edits[0].at - CONTEXT);
    const to = Math.min(lines.length, h.end + CONTEXT);
    const body = [];
    let added = 0;
    let removed = 0;
    let i = from;
    const keep = () => {
      body.push(` ${lines[i]}`);
      if (open(i)) body.push(mark);
      i += 1;
    };
    for (const e of h.edits) {
      while (i < e.at) keep();
      for (let k = 0; k < e.remove; k += 1) {
        body.push(`-${lines[i]}`);
        if (open(i)) body.push(mark);
        i += 1;
        removed += 1;
      }
      for (const l of e.add) body.push(`+${l}`);
      added += e.add.length;
      // The file's last line replaced: the line that takes its place has no line end either.
      if (e.remove && e.add.length && i === lines.length && !finalNewline) body.push(mark);
    }
    while (i < to) keep();
    const oldCount = to - from;
    out.push(`@@ -${from + 1},${oldCount} +${from + 1 + delta},${oldCount - removed + added} @@`, ...body);
    delta += added - removed;
  }
  return `${out.join('\n')}\n`;
}

/**
 * The text's one YAML document, { doc }, or { refused } with the reason it is none a patch is
 * planned for: more than one document, a parse error, a key written twice in a mapping (which the
 * parser calls an error, and READ leaves to this), or more aliases than MAX_PATCH_ALIASES. The
 * last two are counted in one pass over the document.
 */
function documentOf(text) {
  const docs = parseAllDocuments(text, READ);
  if (docs.length !== 1) return { refused: 'the file holds more than one YAML document' };
  const doc = docs[0];
  if (doc.errors.length) return { refused: 'the file does not parse as YAML' };
  let aliases = 0;
  let twice = false;
  visit(doc, {
    Alias() {
      aliases += 1;
      return aliases > MAX_PATCH_ALIASES ? visit.BREAK : undefined;
    },
    Map(_, map) {
      const seen = new Set();
      for (const pair of map.items) {
        if (!isScalar(pair.key)) continue;
        if (seen.has(pair.key.value)) {
          twice = true;
          return visit.BREAK;
        }
        seen.add(pair.key.value);
      }
      return undefined;
    },
  });
  if (twice) return { refused: 'the file does not parse as YAML' };
  if (aliases > MAX_PATCH_ALIASES) return { refused: `the file has more than ${MAX_PATCH_ALIASES} YAML aliases, too many to plan a patch for` };
  return { doc };
}

// The last text read and what it gave: the plans for one file (three kinds, then their
// combinations) each start from the file, and it is parsed once for all of them.
let last = { text: null, read: null };

/**
 * The text as a document and its value, { doc, js }, or { refused } with the reason: none that
 * documentOf gives; an alias that names no anchor (`jobs: *missing`) or reaches itself, which
 * parses with no error and fails to convert; or aliases that repeat a value at more places than
 * `unshared` copies, so there is nothing to check a patch against.
 */
function sourceOf(text) {
  if (last.text === text) return last.read;
  const read = (() => {
    const { doc, refused } = documentOf(text);
    if (refused) return { refused };
    let js;
    try { js = doc.toJS(VALUE); } catch { return { refused: 'the file does not read as a workflow (an alias that resolves to nothing, or to itself)' }; }
    try { unshared(js); } catch { return { refused: 'the file\'s YAML aliases repeat a value at too many places, or inside itself, to check a patch against' }; }
    return { doc, js };
  })();
  last = { text, read };
  return read;
}

/**
 * The file as the patches read it: { doc, top, js }, or { refused } with the reason for a file no
 * patch is written for: one that was not read, is longer than MAX_PATCH_BYTES, is none sourceOf
 * gives, is not a block mapping at the top, or has a name a diff header cannot carry as it is.
 */
function readable(path, text) {
  const no = (refused) => ({ refused });
  if (!PLAIN_PATH.test(String(path)) || String(path).split('/').some((s) => s === '.' || s === '..')) return no('the file\'s name has characters a patch header cannot carry as they are');
  if (typeof text !== 'string' || !text.trim()) return no('the workflow file was not read');
  if (Buffer.byteLength(text, 'utf8') > MAX_PATCH_BYTES) return no(`the file is longer than ${MAX_PATCH_BYTES / 1024} KB, too long to plan a patch for`);
  const { doc, js, refused } = sourceOf(text);
  if (refused) return no(refused);
  const top = doc.contents;
  if (!isMap(top) || top.flow) return no('the top level is not a block mapping');
  return { doc, top, js };
}

const keyOf = (pair) => (isScalar(pair.key) ? pair.key.value : undefined);
const pairOf = (map, name) => (isMap(map) ? map.items.find((p) => keyOf(p) === name) : undefined);

/**
 * A copy of a parsed value in which nothing is shared: an alias gives one object at two places, and
 * a change meant for one must not show at the other. The copy holds at most MAX_PATCH_BYTES values,
 * as many as a file of that length can write out: a list of aliases to a list of aliases repeats
 * one value at a number of places that doubles with each level, in a file of a few lines. Throws
 * past that, on a value that holds itself, and on anything but plain objects, arrays and scalars.
 */
function unshared(v, budget = { left: MAX_PATCH_BYTES }, above = new Set()) {
  budget.left -= 1;
  if (budget.left < 0) throw new Error('more values than a file writes out');
  if (v === null || typeof v !== 'object') return v;
  const plain = Array.isArray(v) || [Object.prototype, null].includes(Object.getPrototypeOf(v));
  if (!plain || above.has(v)) throw new Error('not a plain value');
  above.add(v);
  const out = Array.isArray(v) ? v.map((x) => unshared(x, budget, above)) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unshared(x, budget, above)]));
  above.delete(v);
  return out;
}

/** Sets the value at `path` (keys and indexes) of a parsed value; throws where the path does not lead. */
function setAt(js, path, value) {
  let at = js;
  for (const k of path.slice(0, -1)) {
    // Own keys only: a job named __proto__ must not lead to the prototype every object shares.
    if (at === null || typeof at !== 'object' || !Object.hasOwn(at, k)) throw new Error('no such path');
    at = at[k];
  }
  if (at === null || typeof at !== 'object') throw new Error('no such path');
  at[path[path.length - 1]] = value;
}

/**
 * `text` with the plans' edits, when it reads as the workflow with exactly their changes: each
 * plan's `apply` makes its change on the file's parsed value, copied so that no two places share an
 * object, and the patched text must parse to the same value. An edit to an anchored value changes
 * every place that repeats it; a plan that names only one of them does not pass. Null otherwise.
 * Both sides are read as documents, which keep a parser warning (an unknown tag, quoted with the
 * file's own line) to themselves where `parse` would print it.
 */
function patched(text, plans) {
  try {
    const want = unshared(sourceOf(text).js);
    for (const p of plans) p.apply(want);
    const after = applyEdits(text, plans.flatMap((p) => p.edits));
    const again = documentOf(after).doc;
    // The comparison goes through `want`, a copy of bounded size, and stops at the first difference.
    return again && isDeepStrictEqual(again.toJS(VALUE), want) ? after : null;
  } catch {
    return null;
  }
}

/**
 * A top-level concurrency group cancelling a pull request's outdated runs (CANCEL_GROUP). Refused
 * for a file that already has a top-level concurrency setting (adding cancel-in-progress to it is a
 * change to review by hand); a reusable workflow (workflow_call), whose group would also bind the
 * runs that call it; one with no pull request trigger; one with no top-level `jobs` at the start of
 * a line. The block goes before `jobs`, above any comment lines that sit directly on it, indented
 * as the file indents its jobs.
 */
function cancelPlan(text, { top, js }) {
  const no = (refused) => ({ refused });
  if (pairOf(top, 'concurrency')) return no('the workflow already has a concurrency setting; add cancel-in-progress to it by hand');
  const triggers = triggersOf(js);
  if (triggers.includes('workflow_call')) return no('a reusable workflow (workflow_call): a concurrency group here also binds the runs that call it');
  if (!triggers.some((t) => PR_TRIGGERS.includes(t))) return no('no pull request trigger');
  const jobs = pairOf(top, 'jobs');
  const at = jobs?.key?.range?.[0];
  if (!Number.isInteger(at) || lineStart(text, at) !== at) return no('no top-level jobs key at the start of a line to place the group before');

  // Above the comment lines that sit directly on `jobs` (they describe it), below anything else.
  let offset = at;
  for (;;) {
    if (offset === 0) break;
    const prev = lineStart(text, offset - 1);
    if (!/^#/.test(text.slice(prev, offset))) break;
    offset = prev;
  }
  // The jobs' own indent: the column of the first job's key, else two spaces.
  const first = isMap(jobs.value) ? jobs.value.items[0]?.key?.range?.[0] : null;
  const unit = Number.isInteger(first) && first - lineStart(text, first) > 0 ? first - lineStart(text, first) : 2;
  const cr = text.slice(0, at).endsWith('\r\n') || /\r\n/.test(text) ? '\r' : '';
  return {
    edits: [{ at: lineAt(lineStarts(text), offset), remove: 0, add: [...cancelBlock(unit), ''].map((l) => `${l}${cr}`) }],
    apply: (js) => { js.concurrency = { group: CANCEL_GROUP, 'cancel-in-progress': true }; },
  };
}

/**
 * What the pin patch does with an unpinned `uses:` reference: { key, owner, repo, ref } for a tag to
 * resolve (key is owner/repo@ref, the owner and repository in lower case), { reason } for one it
 * leaves alone, null for a reference that needs no pin (a commit SHA, a local action, a Docker
 * image). `call` says the reference is a job's (a reusable workflow), `self` the audited repository.
 */
export function pinTarget(uses, { self = null, call = false } = {}) {
  const u = parseUses(uses);
  if (!u || u.pinned) return null;
  const repo = u.name.split('/')[0];
  if (![u.owner, repo].every((s) => NAME.test(s) && s !== '.' && s !== '..')) return { reason: 'not an owner/repository reference' };
  const full = `${u.owner}/${repo}`.toLowerCase();
  if (call && self && full === String(self).toLowerCase()) return { reason: 'this repository\'s own reusable workflow: call it locally (uses: ./.github/workflows/...), which runs from the caller\'s commit' };
  if (!PLAIN_TAG.test(u.ref) || u.ref.includes('..') || u.ref.includes('//') || /[/.]$/.test(u.ref)) return { reason: 'a ref with characters outside a plain tag name' };
  return { key: `${full}@${u.ref}`, owner: u.owner, repo, ref: u.ref };
}

/**
 * The tags an audit resolves for the pin patch: every distinct owner/repo@ref the workflow files
 * (path -> text) reference unpinned, in the order the files name them. Pure.
 */
export function pinTargets(files, { self = null } = {}) {
  const out = new Map();
  for (const text of files.values()) {
    for (const u of scanWorkflow(text).unpinned) {
      const t = pinTarget(u.uses, { self, call: u.step === undefined });
      if (t && t.key && !out.has(t.key)) out.set(t.key, t);
    }
  }
  return [...out.values()];
}

/**
 * Each unpinned reference moved to the commit its tag names (`pins`: key -> { sha } or { reason },
 * as collect resolved them), the tag kept in a comment after it so Dependabot and Renovate keep
 * proposing new pins. Only a reference written on one line, plain or quoted, with nothing after it
 * but a comment, is edited: a reference inside a flow mapping has no place for the comment. A step
 * or job written once behind an anchor is pinned once, for every job that repeats it. A reference
 * whose anchor (its own, or its step's or job's) is repeated anywhere else, as an `env` value say,
 * is left: the edit would change that value too. The rest are left as well, each with its reason.
 */
function pinPlan(text, { doc, top }, { pins = new Map(), self = null } = {}) {
  // Every place a reference is read from, following aliases: `direct` ones are written right there
  // in the text; the others repeat a node written elsewhere. `within` holds the nodes around it.
  // Where each alias points, read in one pass in the order the file is written: an alias takes
  // the nearest node before it that carries its anchor. (The parser's own resolve walks the whole
  // document for each alias.)
  const anchors = new Map();
  const pointsAt = new Map();
  visit(doc, {
    Node(_, node) {
      if (isAlias(node)) pointsAt.set(node, anchors.get(node.source));
      else if (node.anchor) anchors.set(node.anchor, node);
    },
  });
  const followed = new Set();
  const through = (node) => {
    if (!isAlias(node)) return node;
    followed.add(node);
    return pointsAt.get(node);
  };
  const sites = [];
  const jobsRaw = pairOf(top, 'jobs')?.value;
  const jobs = through(jobsRaw);
  for (const jp of isMap(jobs) ? jobs.items : []) {
    const id = keyOf(jp);
    const job = through(jp.value);
    if (id === undefined || !isMap(job)) continue;
    const viaJob = isAlias(jobsRaw) || isAlias(jp.value);
    const add = (pair, path, call, via, within) => {
      if (pair) sites.push({ path, node: through(pair.value), call, direct: !via && !isAlias(pair.value), within });
    };
    add(pairOf(job, 'uses'), ['jobs', String(id), 'uses'], true, viaJob, [top, jobs, job]);
    const stepsRaw = pairOf(job, 'steps')?.value;
    const steps = through(stepsRaw);
    (isSeq(steps) ? steps.items : []).forEach((raw, i) => {
      const st = through(raw);
      add(pairOf(st, 'uses'), ['jobs', String(id), 'steps', i, 'uses'], false, viaJob || isAlias(stepsRaw) || isAlias(raw), [top, jobs, job, steps, st]);
    });
  }
  // What an alias the walk did not follow points at: a value repeated outside a reference.
  const repeated = new Set();
  for (const [alias, node] of pointsAt) if (!followed.has(alias)) repeated.add(node);

  // A file is read in time that grows with its size, whatever it holds: the same reference on
  // every line, every reference on one line, a comment of a million spaces. So a line is found
  // from the line starts, never by walking the file, and what follows a reference is read once.
  const { lines } = linesOf(text);
  const starts = lineStarts(text);
  const editedLines = new Set();
  const edits = [];
  const edited = new Map();
  const pinned = new Map();
  const left = new Map();
  const leftUses = new Set();
  const leave = (uses, reason) => {
    left.set(`${uses}\u0000${reason}`, { uses, reason });
    leftUses.add(uses);
  };
  const usesOf = (s) => (isScalar(s.node) && typeof s.node.value === 'string' ? s.node.value : null);
  for (const s of sites.filter((x) => x.direct)) {
    const uses = usesOf(s);
    const target = uses === null ? null : pinTarget(uses, { self, call: s.call });
    if (!target) continue;
    if (target.reason) { leave(uses, target.reason); continue; }
    const pin = pins.get(target.key);
    if (!pin || !/^[0-9a-f]{40}$/.test(String(pin.sha))) { leave(uses, pin && pin.reason ? pin.reason : 'its tag was not resolved'); continue; }
    if ([s.node, ...s.within].some((n) => repeated.has(n))) { leave(uses, 'behind a YAML anchor that another value in the file repeats: the pin would change that value too'); continue; }
    // The reference as the file writes it must be the reference and nothing else: the patch writes
    // owner/name@sha from the parsed parts, never by cutting the tag out of the text.
    const u = parseUses(uses);
    if (uses !== `${u.owner}/${u.name}@${u.ref}`) { leave(uses, 'written with space or a line end inside the value'); continue; }
    const [start, end] = s.node.range || [];
    const src = Number.isInteger(start) ? text.slice(start, end) : '';
    const quoted = s.node.type === 'QUOTE_DOUBLE' || s.node.type === 'QUOTE_SINGLE';
    const literal = s.node.type === 'PLAIN' ? src === uses : quoted && src.length === uses.length + 2 && src.slice(1, -1) === uses;
    if (!literal) { leave(uses, 'written as a block scalar, over several lines or with escapes'); continue; }
    const at = lineAt(starts, start);
    if (editedLines.has(at)) { leave(uses, 'on a line with another reference'); continue; }
    // The line without its carriage return, by its end and not by a copy of it.
    const whole = lines[at];
    const cr = whole.endsWith('\r') ? '\r' : '';
    const stop = whole.length - cr.length;
    const from = start - starts[at];
    // What follows the reference on its line: nothing, or space and then a comment. Anything else
    // is a flow mapping's next character.
    let next = from + src.length;
    while (next < stop && /\s/.test(whole[next])) next += 1;
    const comment = next < stop && whole[next] === '#' && next > from + src.length;
    if (next < stop && !comment) { leave(uses, 'inside a flow mapping ({ }), where the tag cannot follow it as a comment'); continue; }
    const trailing = whole.slice(from + src.length, stop);
    const said = comment ? whole.slice(next + 1, stop).trimStart() : '';
    // A comment that already names the tag is kept as it is; any other follows the tag.
    const named = comment && said.startsWith(u.ref) && !/[A-Za-z0-9_.+/-]/.test(said.charAt(u.ref.length));
    const tail = !comment ? ` # ${u.ref}` : named ? trailing : ` # ${u.ref} ${trailing.trimStart()}`;
    const value = `${u.owner}/${u.name}@${pin.sha}`;
    const quote = quoted ? src[0] : '';
    edits.push({ at, remove: 1, add: [`${whole.slice(0, from)}${quote}${value}${quote}${tail}${cr}`] });
    editedLines.add(at);
    edited.set(s.node, value);
    pinned.set(uses, { uses, sha: pin.sha });
  }
  // A reference read through an alias whose anchor is no reference the patch edits (it sits
  // outside the jobs, or was left above) is named too.
  for (const s of sites.filter((x) => !x.direct && !edited.has(x.node))) {
    const uses = usesOf(s);
    const target = uses === null ? null : pinTarget(uses, { self, call: s.call });
    if (target && !leftUses.has(uses)) leave(uses, target.reason || 'written through a YAML alias: pin the value where its anchor is');
  }
  // What the scan found unpinned and the walk above did not account for (a reference in a place
  // the walk does not read) is named too: a reference is accounted for when a reason is given for
  // it, or when every place the scan saw it is one the patch edits.
  const editedAt = new Map();
  for (const x of sites) {
    if (edited.has(x.node)) editedAt.set(usesOf(x), (editedAt.get(usesOf(x)) || 0) + 1);
  }
  const scanned = new Map();
  for (const u of scanWorkflow(text).unpinned) scanned.set(u.uses, (scanned.get(u.uses) || 0) + 1);
  for (const [uses, count] of scanned) {
    if (!leftUses.has(uses) && count > (editedAt.get(uses) || 0)) leave(uses, 'not reached by the patch (outside a job\'s steps)');
  }
  const meta = { pinned: [...pinned.values()], references: edits.length, left: [...left.values()] };
  if (!edits.length) return { refused: meta.left.length ? 'no reference in this file is one the patch can pin' : 'no unpinned reference found where the patch looks (a job\'s uses, or a step\'s)', ...meta };
  // Every place that reads an edited reference, the ones that repeat it through an alias included.
  const changes = sites.filter((x) => edited.has(x.node)).map((x) => ({ path: x.path, value: edited.get(x.node) }));
  return { edits, apply: (js) => { for (const c of changes) setAt(js, c.path, c.value); }, ...meta };
}

/**
 * `timeout-minutes` on each of `jobs` ([{ id, minutes, skip? }]) that has none: the line goes
 * before the job's `steps`, indented as the job's keys are, above the comment lines at that indent
 * that sit directly on `steps`. A job that has a limit already keeps it: someone chose that number,
 * and tightening it is a change to review by hand. A job the caller gives a reason to `skip` (its
 * timing is too thin to set a limit from) is left with that reason. So is a job the file does not
 * write as a block mapping, one written with an anchor (a limit set on it would reach every job
 * that repeats it), and one with no `steps` at the start of a line.
 */
function timeoutPlan(text, { top }, { jobs = [] } = {}) {
  const { lines } = linesOf(text);
  const starts = lineStarts(text);
  const map = pairOf(top, 'jobs')?.value;
  // The jobs by id and the lines taken, each looked up and never searched: a file of many jobs is
  // read in time that grows with its size.
  const byId = new Map((isMap(map) ? map.items : []).filter((p) => keyOf(p) !== undefined).map((p) => [String(keyOf(p)), p]));
  const taken = new Set();
  const edits = [];
  const changes = [];
  const set = [];
  const left = [];
  for (const want of jobs) {
    const leave = (reason) => left.push({ job: String(want.id), reason });
    if (!Number.isInteger(want.minutes) || want.minutes < 1) { leave('no whole number of minutes to set'); continue; }
    const jp = byId.get(String(want.id));
    if (!jp || !isMap(jp.value) || jp.value.flow) { leave('the job is not written as a block mapping in this file'); continue; }
    if (pairOf(jp.value, 'timeout-minutes')) { leave('it has a timeout-minutes already: tighten it by hand'); continue; }
    if (jp.value.anchor) { leave('the job is written with a YAML anchor: a limit set on it would reach every job that repeats it'); continue; }
    if (want.skip) { leave(String(want.skip)); continue; }
    const key = pairOf(jp.value, 'steps')?.key?.range?.[0];
    const indent = Number.isInteger(key) ? text.slice(starts[lineAt(starts, key)], key) : null;
    if (indent === null || indent.trim()) { leave('no steps key at the start of a line to place the limit before'); continue; }
    let at = lineAt(starts, key);
    const cr = lines[at].endsWith('\r') ? '\r' : '';
    while (at > 0 && lines[at - 1].startsWith(`${indent}#`)) at -= 1;
    if (taken.has(at)) { leave('on a line another job\'s limit already goes before'); continue; }
    taken.add(at);
    edits.push({ at, remove: 0, add: [`${indent}timeout-minutes: ${want.minutes}${cr}`] });
    changes.push({ path: ['jobs', String(keyOf(jp)), 'timeout-minutes'], value: want.minutes });
    set.push({ job: String(want.id), minutes: want.minutes });
  }
  if (!edits.length) return { refused: 'no job in this file is one the patch can set a limit on', jobs: [], left };
  return { edits, apply: (js) => { for (const c of changes) setAt(js, c.path, c.value); }, jobs: set, left };
}

const PLANS = { cancel: cancelPlan, pins: pinPlan, timeouts: timeoutPlan };
const UNCHECKED = 'the patched file does not read as the workflow plus the change; left for a hand edit';

/**
 * One fix for the workflow file `text` at `path`, checked on its own: { path, edits, apply, ... }
 * with what it changes, or { path, refused, ... } with the reason. `kind` is cancel (a concurrency
 * group), pins (`opts.pins`, `opts.self`) or timeouts (`opts.jobs`). A patch that cannot be built
 * is a refusal, never an error: an audit is reported whatever one workflow file holds. Pure.
 */
export function planFix(kind, path, text, opts = {}) {
  try {
    const file = readable(path, text);
    if (file.refused) return { path, refused: file.refused };
    const plan = PLANS[kind](text, file, opts);
    if (plan.refused) return { path, ...plan };
    return patched(text, [plan]) === null ? { path, refused: UNCHECKED } : { path, ...plan };
  } catch {
    return { path, refused: 'the patch could not be built from this file; left for a hand edit' };
  }
}

/**
 * One diff for a file from the plans that hold together: each plan, in order, is kept when the file
 * with it and the ones kept before still reads as the workflow plus exactly their changes. Returns
 * { patch, kept, dropped }; patch is null when no plan is kept. Pure.
 */
export function filePatch(path, text, plans) {
  const kept = [];
  const dropped = [];
  for (const p of plans) {
    if (patched(text, [...kept, p]) === null) dropped.push(p);
    else kept.push(p);
  }
  return { patch: kept.length ? editsPatch(path, text, kept.flatMap((p) => p.edits)) : null, kept, dropped };
}

/** A plan as the report carries it: its patch on its own, or the reason there is none. Pure. */
export function offeredFix(text, { edits, apply, ...plan }) {
  if (plan.refused) return plan;
  const { path, ...what } = plan;
  return { path, patch: editsPatch(path, text, edits), ...what };
}

/**
 * The patch that adds a top-level concurrency group cancelling a pull request's outdated runs
 * (CANCEL_GROUP), for the workflow file `text` at `path`: { path, patch } or { path, refused } with
 * the reason. Pure.
 */
export const cancelOutdatedFix = (path, text) => offeredFix(text, planFix('cancel', path, text));

/**
 * The patch that pins each tagged `uses:` reference of the file to the commit its tag names:
 * { path, patch, pinned, references, left } or { path, refused, pinned, left }. `pins` maps
 * owner/repo@ref (pinTarget's key) to { sha } or { reason }; `self` is the audited repository. Pure.
 */
export const pinFix = (path, text, { pins, self } = {}) => offeredFix(text, planFix('pins', path, text, { pins, self }));

/**
 * The patch that sets `timeout-minutes` on the file's `jobs` ([{ id, minutes, skip? }]):
 * { path, patch, jobs, left } or { path, refused, jobs, left }. Pure.
 */
export const timeoutFix = (path, text, jobs) => offeredFix(text, planFix('timeouts', path, text, { jobs }));
