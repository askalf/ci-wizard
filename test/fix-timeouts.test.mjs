// The patch for "jobs without a working timeout": where the limit goes, the jobs it leaves with the
// reason, and the audit and report that carry it beside the other patches to the same file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';
import { analyse } from '../src/analyse.mjs';
import { report } from '../src/report.mjs';
import { timeoutFix } from '../src/fix.mjs';
import { applied, appliedAll } from './git-apply.mjs';
import { data, job, run, runs } from './helpers.mjs';

const PATH = '.github/workflows/ci.yml';
const timed = (seconds, name = 'test') => ({ ...job({ steps: [['Set up job', 0], ['Run tests', seconds - 3], ['Complete job', 0]], head: 1, tail: 2 }), name });

/** The patch applies, and the file after it reads as the workflow with `limits` (job -> minutes) set and nothing else changed. */
function holds(text, jobs, path = PATH) {
  const r = timeoutFix(path, text, jobs);
  assert.ok(r.patch, r.refused);
  const after = applied(text, r.patch, path);
  if (after !== null) {
    const want = parse(text);
    for (const j of r.jobs) want.jobs[j.job]['timeout-minutes'] = j.minutes;
    assert.deepEqual(parse(after), want);
  }
  return { ...r, after };
}

const WF = [
  'on: push', 'jobs:',
  '  test:', '    runs-on: ubuntu-latest', '    env:', '      A: 1', '      # about the env', '    # the steps', '    # of the job', '    steps:', '      - run: make',
  '  build:', '    timeout-minutes: 600 # generous', '    runs-on: ubuntu-latest', '    steps:', '      - run: make',
  "  quoted:", "    timeout-minutes: '900'", '    runs-on: ubuntu-latest', '    steps: [{run: make}]',
  '',
].join('\n');

test('a job with no limit gets the line before its steps, above the comment on them; one with a limit keeps it', () => {
  const r = holds(WF, [{ id: 'test', minutes: 15 }, { id: 'build', minutes: 20 }, { id: 'quoted', minutes: 10 }]);
  assert.deepEqual(r.jobs, [{ job: 'test', minutes: 15 }]);
  // A limit somebody set, however loose, is theirs to tighten: the finding says so, the patch leaves it.
  assert.deepEqual(r.left.map((l) => l.job), ['build', 'quoted']);
  assert.ok(r.left.every((l) => /has a timeout-minutes already: tighten it by hand/.test(l.reason)));
  assert.doesNotMatch(r.patch, /^[+-].*(600|900)/m);
  if (r.after !== null) {
    // Indented as the job's own keys; the comment at that indent stays on steps, the deeper one on env.
    assert.ok(r.after.includes('      # about the env\n    timeout-minutes: 15\n    # the steps\n    # of the job\n    steps:\n'), r.after);
  }
  // steps written on one line still takes the limit before it.
  const inline = holds('on: push\njobs:\n  t:\n    runs-on: x\n    steps: [{run: make}]\n', [{ id: 't', minutes: 10 }]);
  if (inline.after !== null) assert.ok(inline.after.includes('    runs-on: x\n    timeout-minutes: 10\n    steps: [{run: make}]\n'));
});

test('line ends follow the file, and a job id that is a number is found', () => {
  const crlf = 'on: push\r\njobs:\r\n  test:\r\n    runs-on: x\r\n    steps:\r\n      - run: make\r\n  slow:\r\n    runs-on: x\r\n    steps:\r\n      - run: make\r\n';
  const r = holds(crlf, [{ id: 'test', minutes: 10 }, { id: 'slow', minutes: 30 }]);
  if (r.after !== null) {
    assert.ok(r.after.includes('    runs-on: x\r\n    timeout-minutes: 10\r\n    steps:\r\n'));
    assert.ok(r.after.includes('    runs-on: x\r\n    timeout-minutes: 30\r\n    steps:\r\n'));
    assert.equal(r.after.replace(/\r\n/g, '').includes('\n'), false, 'no bare LF in a CRLF file');
  }
  holds('on: push\njobs:\n  2024:\n    runs-on: x\n    steps:\n      - run: make\n', [{ id: '2024', minutes: 10 }]);
});

test('a job it cannot set a limit on safely is left with the reason, and the others are still patched', () => {
  const text = [
    'on: push', 'jobs:',
    '  flow: {runs-on: x, steps: [{run: make}]}',
    '  empty:', '    timeout-minutes:', '    runs-on: x', '    steps:', '      - run: make',
    '  inline:', '    runs-on: x', '    with: {a: 1}', '    steps:', '      - run: make',
    '',
  ].join('\n');
  const r = holds(text, [{ id: 'flow', minutes: 10 }, { id: 'empty', minutes: 10 }, { id: 'gone', minutes: 10 }, { id: 'inline', minutes: 10.5 }, { id: 'inline', minutes: 15 }]);
  assert.deepEqual(r.jobs, [{ job: 'inline', minutes: 15 }]);
  const why = r.left.map((l) => `${l.job}: ${l.reason}`);
  assert.match(why[0], /^flow: the job is not written as a block mapping/);
  assert.match(why[1], /^empty: it has a timeout-minutes already/);
  assert.match(why[2], /^gone: the job is not written as a block mapping/);
  assert.match(why[3], /^inline: no whole number of minutes/);
  // Nothing it can set: no patch, and each job still says why.
  const none = timeoutFix(PATH, text, [{ id: 'flow', minutes: 10 }]);
  assert.equal(none.patch, undefined);
  assert.match(none.refused, /no job in this file is one the patch can set a limit on/);
  assert.equal(none.left.length, 1);
  assert.match(timeoutFix(PATH, 'on: push\njobs: [\n', [{ id: 'a', minutes: 10 }]).refused, /does not parse/);
});

const file = (extra = '') => `on: pull_request\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: make\n${extra}`;
const twoRuns = (seconds) => [[timed(seconds)], [timed(seconds / 2)], [timed(seconds / 2)]];

test('the report carries the limit as a patch, checked beside the other patches to the file', () => {
  // Pull request runs that overlap, so the same file also gets the concurrency group.
  const prRuns = Array.from({ length: 6 }, (_, i) => run({ event: 'pull_request', sha: `p${i}`, branch: 'fix/a', at: i * 300, wall: 600 }));
  const a = analyse('o/r', data({ workflows: [{ name: 'CI', runs: prRuns, jobsPerRun: twoRuns(240), file: file() }] }));
  const fx = a.fixes.find((f) => f.what === 'jobs without a working timeout');
  assert.equal(fx.workflow, 'CI');
  assert.equal(fx.path, PATH);
  // 3 times the longest sampled run (4 minutes), rounded up to 5 minutes: the finding's own number.
  assert.deepEqual(fx.jobs, [{ job: 'test', minutes: 15 }]);
  assert.match(fx.patch, /\+    timeout-minutes: 15\n/);
  assert.match(a.findings.find((f) => f.what === 'jobs without a working timeout').example, /timeout-minutes: 15 /);
  assert.ok(a.fixes.some((f) => f.what === 'outdated runs keep going' && f.patch));
  // One diff for the file with both fixes; each fix's own patch applies alone too.
  assert.equal(a.fix_patch.match(/^diff --git /gm).length, 1);
  const after = appliedAll({ [PATH]: file() }, a.fix_patch);
  if (after !== null) {
    const doc = parse(after[PATH]);
    assert.equal(doc.jobs.test['timeout-minutes'], 15);
    assert.equal(doc.concurrency['cancel-in-progress'], true);
    assert.equal(parse(applied(file(), fx.patch)).concurrency, undefined);
  }
  assert.match(report(a), /\*\*Patch:\*\* `--fix FILE` sets `timeout-minutes` on 1 job in `\.github\/workflows\/ci\.yml`, each to the limit suggested here, checked to parse back to the same workflow plus the limits; apply it with `git apply FILE`\./);
});

test('a workflow timed from too few runs gets no limit by patch: one run is no measure of its slowest', () => {
  const a = analyse('o/r', data({ workflows: [{ name: 'CI', runs: runs(10), jobsPerRun: [[timed(240)]], file: file() }] }));
  assert.ok(a.findings.some((f) => f.what === 'jobs without a working timeout'));
  const fx = a.fixes.find((f) => f.what === 'jobs without a working timeout');
  assert.equal(fx.patch, undefined);
  assert.match(fx.refused, /timed from only 1 successful run, too few to set a limit from/);
  assert.equal(a.fix_patch, '');
  assert.match(report(a), /\*\*Patch:\*\* none for `\.github\/workflows\/ci\.yml`: timed from only 1 successful run, too few to set a limit from \(a longer window, --days, reads more\)\.$/m);
});

test('jobs of several workflows: one finding, a patch per file, and the file it cannot patch says why', () => {
  const a = analyse('o/r', data({ workflows: [
    { name: 'CI', path: PATH, runs: runs(10), jobsPerRun: twoRuns(240), file: file() },
    { name: 'Docs', path: '.github/workflows/docs.yml', runs: runs(10), jobsPerRun: twoRuns(600), file: 'on: push\njobs:\n  test: {runs-on: x, steps: [{run: make}]}\n' },
    { name: 'Lint', path: '.github/workflows/lint.yml', runs: runs(10), jobsPerRun: twoRuns(60), file: file('  other:\n    runs-on: x\n    steps:\n      - run: make\n') },
  ] }));
  assert.equal(a.findings.filter((f) => f.what === 'jobs without a working timeout').length, 1);
  const fixes = a.fixes.filter((f) => f.what === 'jobs without a working timeout');
  assert.deepEqual(fixes.map((f) => [f.workflow, Boolean(f.patch)]).sort(), [['CI', true], ['Docs', false], ['Lint', true]]);
  assert.equal(a.fix_patch.match(/^diff --git /gm).length, 2);
  const md = report(a);
  assert.match(md, /sets `timeout-minutes` on 2 jobs in 2 files \(/);
  assert.match(md, /Left for a hand edit: test in `\.github\/workflows\/docs\.yml` \(the job is not written as a block mapping in this file\)\./);
});

test('a loose limit somebody set stays in the finding and out of the patch', () => {
  const two = 'on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: make\n  build:\n    timeout-minutes: 600\n    runs-on: ubuntu-latest\n    steps:\n      - run: make\n';
  const both = (seconds) => [timed(seconds, 'test'), timed(seconds, 'build')];
  const a = analyse('o/r', data({ workflows: [{ name: 'CI', runs: runs(10), jobsPerRun: [both(240), both(120), both(120)], file: two }] }));
  const [f] = a.findings.filter((x) => x.what === 'jobs without a working timeout');
  assert.match(f.evidence, /2 jobs: test \(no timeout-minutes.*build \(timeout-minutes 600/);
  const fx = a.fixes.find((x) => x.what === 'jobs without a working timeout');
  assert.deepEqual(fx.jobs, [{ job: 'test', minutes: 15 }]);
  assert.deepEqual(fx.left, [{ job: 'build', reason: 'it has a timeout-minutes already: tighten it by hand' }]);
  const after = applied(two, a.fix_patch);
  if (after !== null) assert.deepEqual([parse(after).jobs.test['timeout-minutes'], parse(after).jobs.build['timeout-minutes']], [15, 600]);
  assert.match(report(a), /sets `timeout-minutes` on 1 job in `\.github\/workflows\/ci\.yml`.*Left for a hand edit: build in `\.github\/workflows\/ci\.yml` \(it has a timeout-minutes already: tighten it by hand\)\./);
});

test('a job written with an anchor is left: a limit set on it would reach the jobs that repeat it', () => {
  const text = ['on: push', 'jobs:', '  fast: &job', '    runs-on: ubuntu-latest', '    steps:', '      - run: make', '  slow: *job', '  plain:', '    runs-on: ubuntu-latest', '    steps:', '      - run: make', ''].join('\n');
  const r = holds(text, [{ id: 'fast', minutes: 5 }, { id: 'slow', minutes: 90 }, { id: 'plain', minutes: 10 }]);
  assert.deepEqual(r.jobs, [{ job: 'plain', minutes: 10 }]);
  assert.deepEqual(r.left.map((l) => l.job), ['fast', 'slow']);
  assert.match(r.left[0].reason, /anchor/);
  if (r.after !== null) assert.equal(parse(r.after).jobs.slow['timeout-minutes'], undefined);
  // With nothing but the anchored job to set, there is no patch.
  const only = timeoutFix(PATH, text, [{ id: 'fast', minutes: 5 }]);
  assert.equal(only.patch, undefined);
  assert.match(only.refused, /no job in this file/);
});

test('a job the audit timed too few times is left, in a workflow timed from enough runs', () => {
  // Three sampled runs: test ran in each, deploy (behind an if:) in one, a quick one.
  const file = ['on: push', 'jobs:', '  test:', '    runs-on: ubuntu-latest', '    steps:', '      - run: make', '  deploy:', "    if: github.ref == 'refs/heads/main'", '    runs-on: ubuntu-latest', '    steps:', '      - run: make deploy', ''].join('\n');
  const a = analyse('o/r', data({ workflows: [{ name: 'CI', runs: runs(10), jobsPerRun: [[timed(240), timed(120, 'deploy')], [timed(200)], [timed(220)]], file }] }));
  // The finding still names both jobs: the advice stands, the patch only sets what it measured.
  assert.match(a.findings.find((f) => f.what === 'jobs without a working timeout').evidence, /deploy \(no timeout-minutes/);
  const fx = a.fixes.find((f) => f.what === 'jobs without a working timeout');
  assert.deepEqual(fx.jobs.map((j) => j.job), ['test']);
  assert.deepEqual(fx.left.map((l) => l.job), ['deploy']);
  assert.match(fx.left[0].reason, /it ran in only 1 of the sampled runs, too few to set a limit from/);
  assert.deepEqual(a.fix_patch.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')), ['+    timeout-minutes: 15']);
  assert.match(report(a), /Left for a hand edit: deploy in `\.github\/workflows\/ci\.yml` \(it ran in only 1 of the sampled runs/);
});

test('a matrix that ran in one sampled run is one run of evidence, whatever its legs', () => {
  // Three sampled runs: test ran in each; the deploy matrix ran once, as three legs.
  const file = ['on: push', 'jobs:', '  test:', '    runs-on: ubuntu-latest', '    steps:', '      - run: make', '  deploy:', "    if: github.ref == 'refs/heads/main'", '    strategy:', '      matrix:', '        region: [eu, us, ap]', '    runs-on: ubuntu-latest', '    steps:', '      - run: make deploy', ''].join('\n');
  const legs = ['eu', 'us', 'ap'].map((r) => timed(120, `deploy (${r})`));
  const a = analyse('o/r', data({ workflows: [{ name: 'CI', runs: runs(10), jobsPerRun: [[timed(240), ...legs], [timed(200)], [timed(220)]], file }] }));
  // The advice says what it measured, three timings in one run; the patch counts the one run.
  assert.match(a.findings.find((f) => f.what === 'jobs without a working timeout').evidence, /test \(no timeout-minutes, so GitHub's 360; longest of 3 sampled runs 4\.0 min\); deploy \(no timeout-minutes, so GitHub's 360; longest of 3 timings in 1 sampled run 2\.0 min\)/);
  assert.deepEqual(a.workflows[0].job_durations['deploy (eu)'].sampled_in, [0]);
  assert.deepEqual(a.workflows[0].job_durations.test.sampled_in, [0, 1, 2]);
  const fx = a.fixes.find((f) => f.what === 'jobs without a working timeout');
  assert.deepEqual(fx.jobs.map((j) => j.job), ['test']);
  assert.deepEqual(fx.left, [{ job: 'deploy', reason: 'it ran in only 1 of the sampled runs, too few to set a limit from (--per-workflow times more runs)' }]);
  // The same matrix in all three runs is three runs of evidence, and gets its limit.
  const all = analyse('o/r', data({ workflows: [{ name: 'CI', runs: runs(10), jobsPerRun: [[timed(240), ...legs], [timed(200), ...legs], [timed(220), ...legs]], file }] }));
  assert.deepEqual(all.fixes.find((f) => f.what === 'jobs without a working timeout').jobs.map((j) => j.job), ['test', 'deploy']);
});
