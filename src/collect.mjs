import { GitHubError, NotFoundError, RateLimitError } from './github.mjs';
import { allJobTimeouts, assignJobRuns, parseWorkflow } from './workflow.mjs';
import { duplicateUploads, repeatedTests } from './trim.mjs';
import { zipEntries } from './zip.mjs';
import { MAX_CALL_DEPTH, callsOf, isRemoteKey, remoteParts } from './reusable.mjs';
import { pinTargets } from './fix.mjs';

// Reads what an audit needs from GitHub, read-only: up to maxPages pages of 100 workflow runs from the
// window (5 by default; GitHub serves 10 at most for a list filtered by date), the
// jobs (with their steps) of the newest successful runs of the busiest workflows, those
// workflows' files, and the repository's root listing (to see which lockfiles it commits). Where
// a sampled workflow's file raises a candidate for a rule that would remove a step (trim.mjs), the
// newest successful run's record of it too: the matched jobs' logs, and the run's artifacts. With
// `pins` (the CLI's --fix), the commit each unpinned action's tag names, for the pin patch.

// Each segment of a file path percent-encoded: a name with ? or # would otherwise change which
// file, or which ref, the contents API reads.
const encodePath = (path) => String(path).split('/').map(encodeURIComponent).join('/');
// At most this many reusable workflows of other repositories are read for one audit.
const MAX_REUSABLE_READS = 12;
// At most this many distinct action references have their tag resolved for the pin patch.
export const MAX_PIN_READS = 60;
// For the duplicate-commit rule: successful runs of each kind (push, pull request) of a commit that
// ran on both, timed per sampled workflow, counting those the newest successes already hold.
const DUP_RUNS_PER_KIND = 2;
// For the reruns rule: re-attempted runs per sampled workflow whose jobs of every attempt are read.
const RERUNS_PER_WORKFLOW = 3;
// A run's kind as the duplicate-commit rule reads it (analyse.mjs): a merge-queue run is neither.
const PULL_REQUEST_EVENTS = new Set(['pull_request', 'pull_request_target']);
const kindOf = (r) => (r.event === 'push' ? 'push' : PULL_REQUEST_EVENTS.has(r.event) ? 'pull_request' : null);

const LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock', 'poetry.lock', 'uv.lock', 'Pipfile.lock', 'go.sum', 'Cargo.lock', 'Gemfile.lock'];

/**
 * Runs grouped by workflow, labelled by name. A run's `name` is not a stable key: a workflow with
 * `run-name:` names each run after its pull request or commit, and the runs a pull request makes for
 * a workflow it adds (or changes so it fails to load) carry the pull request's title. So runs group
 * by workflow_id (then the file path, then the name), and each group is labelled with the
 * workflow's own name from the workflows API where it is known (`names`, workflow_id -> name), else
 * the name most of its runs carry, ties going to the newest run's. Two workflows that share a name
 * get their path appended.
 * @param {object[]} runs
 * @param {Map<number, string>} [names] each workflow's name, by id, from GET /actions/workflows
 * @returns {Map<string, object[]>} label -> runs, newest first as the API lists them
 */
export function groupRuns(runs, names = new Map()) {
  const groups = new Map();
  for (const r of runs) {
    const key = r.workflow_id != null ? `id:${r.workflow_id}` : r.path ? `path:${String(r.path).split('@')[0]}` : `name:${r.name}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const labelled = [...groups.values()].map((rs) => {
    const counts = new Map();
    for (const r of rs) counts.set(r.name, (counts.get(r.name) || 0) + 1);
    const best = Math.max(...counts.values());
    // rs is newest first, so the first run with the top count names the group on a tie.
    const known = rs[0].workflow_id != null ? names.get(rs[0].workflow_id) : undefined;
    const name = typeof known === 'string' && known ? known : String(rs.find((r) => counts.get(r.name) === best).name);
    return { name, path: String(rs[0].path || '').split('@')[0], rs };
  });
  const taken = new Map();
  for (const g of labelled) taken.set(g.name, (taken.get(g.name) || 0) + 1);
  const out = new Map();
  for (const g of labelled) out.set(taken.get(g.name) > 1 && g.path ? `${g.name} (${g.path})` : g.name, g.rs);
  return out;
}

/**
 * @param {ReturnType<import('./github.mjs').createClient>} client
 * @param {string} repo owner/name
 * @param {{ days?: number, perWorkflow?: number, perOutcome?: number, workflows?: number, only?: string[], now?: Date, maxPages?: number, onProgress?: (msg: string) => void }} [o]
 */
export async function collect(client, repo, { days = 7, perWorkflow = 5, perOutcome = 2, workflows = 8, only = [], now = new Date(), maxPages: askedPages = 5, maxScanFiles = 30, logs = true, artifacts = true, pins: resolvePins = false, maxLogBytes = 8 * 1048576, maxArtifactBytes = 8 * 1048576, onProgress = () => {} } = {}) {
  // GitHub serves the first 1000 results of a runs list filtered by date, 10 pages of 100: a page past
  // them holds none of the window's runs, so no more are asked for. A limit that is not a finite
  // number reads one page, so the window's coverage is still computed from what was read.
  const asked = Math.floor(Number(askedPages));
  const maxPages = Number.isFinite(asked) ? Math.max(1, Math.min(10, asked)) : 1;
  const since = new Date(now.getTime() - days * 86400e3).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const runs = [];
  let truncated = false;
  onProgress('reading workflow runs');
  const runsPage = (page) => client.get(`repos/${repo}/actions/runs?per_page=100&page=${page}&created=${encodeURIComponent('>=' + since)}`);
  const first = await runsPage(1);
  // GitHub answers 404 for a repository that does not exist and for one the token cannot see.
  if (!first) throw new NotFoundError(repo);
  runs.push(...(first.workflow_runs || []));
  // No run in the window: nothing to measure, and nothing more is read.
  if (!runs.length) return null;
  const total = Number.isFinite(first.total_count) ? first.total_count : null;
  // The repository exists and can be read: the requests that depend on nothing else start now,
  // beside the remaining run pages. A failed one is settled here and read later, so its rejection
  // waits for its turn (and a rate-limit stop there still stops the audit then).
  const settle = (p) => p.then((value) => ({ value }), (error) => ({ error }));
  const settled = async (p) => { const r = await p; if (r.error) throw r.error; return r.value; };
  const early = {
    listing: settle(client.get(`repos/${repo}/contents/.github/workflows`)),
    meta: settle(client.get(`repos/${repo}`)),
    root: settle(client.get(`repos/${repo}/contents`)),
    workflows: settle(client.get(`repos/${repo}/actions/workflows?per_page=100&page=1`)),
  };
  if ((first.workflow_runs || []).length === 100 && maxPages > 1) {
    if (total !== null) {
      // The first page says how many runs the window holds: the rest of the pages, up to the cap,
      // are read together.
      const pages = Math.min(maxPages, Math.ceil(total / 100));
      const rest = await Promise.all(Array.from({ length: pages - 1 }, (_, i) => runsPage(i + 2)));
      for (const d of rest) if (d) runs.push(...(d.workflow_runs || []));
      truncated = total > maxPages * 100;
    } else {
      // No count: page by page until a short page or the cap, as before.
      for (let page = 2; page <= maxPages; page++) {
        const d = await runsPage(page);
        if (!d) break;
        const batch = d.workflow_runs || [];
        runs.push(...batch);
        if (batch.length < 100) break;
        if (page === maxPages) truncated = true;
      }
    }
  } else if ((first.workflow_runs || []).length === 100 && maxPages === 1) {
    truncated = total === null || total > 100;
  }
  // A run that moved between pages while they were read (a newer one pushed it down) is counted once.
  const seenRuns = new Set();
  for (let i = runs.length - 1; i >= 0; i--) {
    const id = runs[i] && runs[i].id;
    if (id == null) continue;
    if (seenRuns.has(id)) runs.splice(i, 1);
    else seenRuns.add(id);
  }
  if (!runs.length) return null;
  // When every run of the window was read, the window is the one asked for: a repository that ran
  // nothing for the first five days of seven still ran that much in a week. Only a window cut short
  // by the run cap covers less, from its oldest run to now.
  const oldest = Math.min(...runs.map((r) => Date.parse(r.created_at)));
  const coveredDays = truncated ? Math.max(0.25, (now.getTime() - oldest) / 86400e3) : days;

  // Each workflow's own name (one call): a run's name can be its pull request's title. Only labels
  // depend on it, so an answer that cannot be read leaves the run names to label the workflows;
  // the rate-limit reserve still stops the audit.
  // The list is paginated: pages are read until every workflow the runs name has its name, or the
  // list ends (a short page, or as many records as its total_count). Usually that is one call; the
  // rate-limit reserve bounds the rest.
  const workflowNames = new Map();
  const wantedIds = new Set(runs.map((r) => r.workflow_id).filter((id) => id != null));
  try {
    for (let page = 1, seen = 0; ; page++) {
      const listed = page === 1 ? await settled(early.workflows) : await client.get(`repos/${repo}/actions/workflows?per_page=100&page=${page}`);
      const batch = listed && Array.isArray(listed.workflows) ? listed.workflows : [];
      seen += batch.length;
      for (const w of batch) if (w && w.id != null && typeof w.name === 'string') workflowNames.set(w.id, w.name);
      const total = listed && Number.isFinite(listed.total_count) ? listed.total_count : Infinity;
      if (batch.length < 100 || seen >= total || [...wantedIds].every((id) => workflowNames.has(id))) break;
    }
  } catch (e) {
    if (e instanceof RateLimitError) throw e;
  }
  const byWf = groupRuns(runs, workflowNames);
  // The busiest workflows, sampled from their newest successful completed runs.
  // With `only`, the named workflows (matched by name, ignoring case) instead of the busiest.
  const wanted = only.map((n) => String(n).trim().toLowerCase()).filter(Boolean);
  const ranked = [...byWf.entries()].sort((a, b) => b[1].length - a[1].length);
  // A name matches a workflow by the name its runs carry, which is what GitHub shows, not by the
  // report's label: two workflows both named Build are labelled with their paths, and --only Build
  // selects both of them.
  const namesOf = (label, rs) => new Set([String(label).toLowerCase(), ...rs.map((r) => String(r.name).toLowerCase())]);
  const matches = (label, rs, n) => namesOf(label, rs).has(String(n).trim().toLowerCase());
  const top = wanted.length ? ranked.filter(([label, rs]) => wanted.some((n) => matches(label, rs, n))) : ranked.slice(0, workflows);
  const onlyMissing = wanted.length ? only.filter((n) => String(n).trim() && !ranked.some(([label, rs]) => matches(label, rs, n))) : [];
  const samples = new Map();
  // The run id of each sampled run, beside its jobs in the same order: a run whose jobs were all
  // skipped is an empty list, and only this says which run (and so which event) it was.
  const sampleRunIds = new Map();
  // Runs that did not succeed cost job time too, and not the same as a success: a failure often
  // stops early, a timeout runs to its limit. A few of each are timed apart, so the weekly cost
  // counts every outcome at its own measured cost (OUTCOMES in analyse.mjs).
  const outcomeSamples = new Map();
  // Each run's jobs are read once: the timing samples and the merge-gate check share them.
  // A run with more than 100 jobs (a large matrix) is read page by page, up to 10 pages; `complete`
  // says whether every job was read, so an absent name is only a conclusion when it was.
  const rawJobs = new Map();
  const pagedJobs = async (r, query = '') => {
    const url = (page) => `repos/${repo}/actions/runs/${r.id}/jobs?${query}per_page=100&page=${page}`;
    const first = await client.get(url(1));
    if (!first) return null;
    const jobs = [...(first.jobs || [])];
    const total = Number.isFinite(first.total_count) ? first.total_count : jobs.length;
    const pages = Math.min(10, Math.ceil(total / 100));
    if (pages > 1) {
      const rest = await Promise.all(Array.from({ length: pages - 1 }, (_, i) => client.get(url(i + 2))));
      for (const d of rest) if (d) jobs.push(...(d.jobs || []));
    }
    return { ...first, jobs, complete: jobs.length >= total };
  };
  const jobsRaw = (r) => {
    if (!rawJobs.has(r.id)) rawJobs.set(r.id, pagedJobs(r));
    return rawJobs.get(r.id);
  };
  // A re-attempted run's jobs of every attempt (filter=all): re-running only the failed jobs lists
  // every job again under the new attempt, so what the attempts re-ran is read from all of them
  // (rerunSeconds in analyse.mjs). Null when the list cannot be read whole; the reruns rule prices
  // the reruns of a workflow none of whose reruns was read at a whole run.
  const attemptsOf = async (r) => {
    try {
      const j = await pagedJobs(r, 'filter=all&');
      return j && j.complete ? j.jobs : null;
    } catch (e) {
      if (e instanceof RateLimitError) throw e;
      return null;
    }
  };
  const jobsOf = async (r) => {
    const j = await jobsRaw(r);
    return j ? (j.jobs || []).filter((x) => x.started_at && x.completed_at && x.conclusion !== 'skipped') : null;
  };
  // The sampled workflows' files are read beside their jobs.
  const samplePaths = [...new Set(top.map(([, rs]) => String(rs[0].path || '').split('@')[0]).filter((p) => p.startsWith('.github/workflows/')))];
  const sampleTextsP = Promise.all(samplePaths.map((path) => settle(client.getRaw(`repos/${repo}/contents/${encodePath(path)}`))));
  // Every sampled run's jobs are read together (the client keeps a few in flight at once), and
  // put back in the order they were asked for, so the result does not depend on which came first.
  const timed = await Promise.all(top.map(async ([wf, rs], n) => {
    onProgress(`timing ${wf} (${n + 1}/${top.length})`);
    const ok = rs.filter((r) => r.status === 'completed' && r.conclusion === 'success').slice(0, perWorkflow);
    const outcomes = ['failure', 'cancelled', 'timed_out'].map((outcome) => [outcome, rs.filter((r) => r.status === 'completed' && r.conclusion === outcome).slice(0, perOutcome)]);
    // The newest successes may hold no run of a commit that ran on both a push and a pull request,
    // or none of one kind; the duplicate-commit rule prices a duplicate at the cheaper of the two
    // runs, so successful runs of such commits are timed too, up to DUP_RUNS_PER_KIND of each kind.
    const kindsOfCommit = new Map();
    for (const r of rs) {
      const kind = kindOf(r);
      if (!kind) continue;
      if (!kindsOfCommit.has(r.head_sha)) kindsOfCommit.set(r.head_sha, new Set());
      kindsOfCommit.get(r.head_sha).add(kind);
    }
    const ofDupCommit = (r) => kindOf(r) && (kindsOfCommit.get(r.head_sha) || new Set()).size === 2;
    const okIds = new Set(ok.map((r) => r.id));
    const dupPicked = ['push', 'pull_request'].flatMap((kind) => {
      const held = ok.filter((r) => ofDupCommit(r) && kindOf(r) === kind).length;
      return rs.filter((r) => !okIds.has(r.id) && r.status === 'completed' && r.conclusion === 'success' && kindOf(r) === kind && ofDupCommit(r))
        .slice(0, Math.max(0, DUP_RUNS_PER_KIND - held));
    });
    const rerunPicked = rs.filter((r) => r.status === 'completed' && (r.run_attempt || 1) > 1).slice(0, RERUNS_PER_WORKFLOW);
    const [okJobs, dupJobs, rerunJobs, ...outcomeJobs] = await Promise.all([
      Promise.all(ok.map(jobsOf)),
      Promise.all(dupPicked.map(jobsOf)),
      Promise.all(rerunPicked.map(attemptsOf)),
      ...outcomes.map(([, picked]) => Promise.all(picked.map(jobsOf))),
    ]);
    const byOutcome = {};
    outcomes.forEach(([outcome], i) => {
      const got = outcomeJobs[i].filter(Boolean);
      if (got.length) byOutcome[outcome] = got;
    });
    const okRuns = ok.map((r, i) => [r.id, okJobs[i]]).filter(([, jobs]) => jobs);
    const dupRuns = dupPicked.map((r, i) => ({ id: r.id, jobs: dupJobs[i] })).filter((d) => d.jobs);
    return [wf, okRuns.map(([, jobs]) => jobs), byOutcome, okRuns.map(([id]) => id), dupRuns, rerunJobs.filter(Boolean)];
  }));
  // Per sampled workflow: the extra duplicate-commit runs ({ id, jobs }), and the jobs of every
  // attempt of each re-attempted run read.
  const dupSamples = new Map();
  const rerunSamples = new Map();
  for (const [wf, jobsPerRun, byOutcome, runIds, dupRuns, rerunJobs] of timed) {
    samples.set(wf, jobsPerRun);
    sampleRunIds.set(wf, runIds);
    outcomeSamples.set(wf, byOutcome);
    dupSamples.set(wf, dupRuns);
    rerunSamples.set(wf, rerunJobs);
  }
  // How much log a passing job writes: the size of each job's log in the newest sampled successful
  // run of each workflow (one API call per job for the redirect; the size comes from the file's
  // host). A size that cannot be read is left off, and the rule counts the jobs it read.
  if (logs && typeof client.sizeOf === 'function') {
    onProgress('reading log sizes');
    const newest = [...samples.values()].flatMap((jobsPerRun) => jobsPerRun[0] || []).filter((j) => j && j.id != null);
    const sizes = await Promise.all(newest.map((j) => settle(client.sizeOf(`repos/${repo}/actions/jobs/${j.id}/logs`))));
    newest.forEach((j, i) => {
      const s = sizes[i];
      if (s && Number.isFinite(s.value)) j.log_bytes = s.value;
    });
  }
  onProgress('reading workflow files');
  const files = new Map();
  // What each read returned (null for a file that could not be read), so the scans count a failed
  // read as unread rather than as an empty file.
  const fileReads = new Map();
  const sampleTexts = await Promise.all((await sampleTextsP).map((r) => settled(Promise.resolve(r))));
  samplePaths.forEach((path, i) => {
    const text = sampleTexts[i];
    fileReads.set(path, typeof text === 'string' ? text : null);
    files.set(path, text || '');
  });
  // The two rules that would remove a step (trim.mjs: the same one-command test step twice, an
  // artifact of a file another step already published) are not judged from the file alone. Where a
  // sampled workflow's file raises a candidate, the newest successful run's own record is read:
  // the matched jobs' whole logs (one API call each for the redirect, the file from its host), and
  // the run's artifact listing with each candidate artifact's zip (read for the names it holds,
  // never opened). One API job per file job, else no log is read for it; a record that cannot be
  // read, or is larger than the cap, is left off, and the rule stays silent.
  if ((logs || artifacts) && typeof client.fileOf === 'function') {
    const rethrow = (r) => {
      if (r.error instanceof RateLimitError) throw r.error;
      return r.value;
    };
    for (const [wf, rs] of top) {
      const text = files.get(String(rs[0].path || '').split('@')[0]);
      const newest = (samples.get(wf) || [])[0] || [];
      if (!text || !newest.length) continue;
      const doc = parseWorkflow(text);
      if (logs) {
        const assigned = assignJobRuns(allJobTimeouts(doc).map((t) => ({ id: t.id, name: t.name, reusable: Boolean(t.reusable) })), [...new Set(newest.map((j) => String(j.name || '')))]);
        const wanted = new Set();
        for (const r of repeatedTests(doc)) {
          for (const id of r.jobs) {
            const names = assigned.get(id) || [];
            if (names.length !== 1) continue;
            const js = newest.filter((j) => String(j.name || '') === names[0] && j.id != null);
            if (js.length === 1) wanted.add(js[0]);
          }
        }
        if (wanted.size) {
          onProgress(`reading step logs of ${wf}`);
          const jobs = [...wanted];
          const texts = await Promise.all(jobs.map((j) => settle(client.fileOf(`repos/${repo}/actions/jobs/${j.id}/logs`, { max: maxLogBytes }))));
          jobs.forEach((j, i) => {
            const t = rethrow(texts[i]);
            if (typeof t === 'string') j.log_text = t;
          });
        }
      }
      if (artifacts) {
        const names = new Set(duplicateUploads(doc).map((u) => u.name).filter((n) => n !== null));
        const runId = (newest.find((j) => j.run_id != null) || {}).run_id;
        if (names.size && runId != null) {
          onProgress(`reading artifacts of ${wf}`);
          const listing = rethrow(await settle(client.get(`repos/${repo}/actions/runs/${runId}/artifacts?per_page=100`)));
          // One page of the listing; a run with more artifacts than the page holds may carry a
          // second artifact of a candidate's name on a page not read, so the record is left unknown.
          const complete = listing && Array.isArray(listing.artifacts) && !(Number.isFinite(listing.total_count) && listing.total_count > listing.artifacts.length);
          const listed = complete ? listing.artifacts : null;
          if (listed) {
            const picked = listed.filter((a) => a && a.id != null && !a.expired && names.has(String(a.name)));
            const zips = await Promise.all(picked.map((a) => settle(client.fileOf(`repos/${repo}/actions/artifacts/${a.id}/zip`, { bytes: true, max: maxArtifactBytes }))));
            const record = picked.map((a, i) => {
              const zip = rethrow(zips[i]);
              return { name: String(a.name), bytes: Number(a.size_in_bytes) || 0, entries: Buffer.isBuffer(zip) ? zipEntries(zip) : null };
            });
            for (const j of newest) j.run_artifacts = record;
          }
        }
      }
    }
  }
  // The workflow scans read every workflow file, not only the sampled workflows': an attack comes in
  // through whichever workflow lets it, busy or not. One listing, then each file not read yet, up to
  // maxScanFiles; `scanned` says how many of how many were read.
  onProgress('scanning workflow files');
  // The workflow listing, the repository's metadata and its root listing do not depend on each other.
  const [listing, meta, rootListing] = await Promise.all([settled(early.listing), settled(early.meta), settled(early.root)]);
  const workflowPaths = (Array.isArray(listing) ? listing : [])
    .filter((x) => x && x.type === 'file' && /\.ya?ml$/i.test(String(x.name || '')))
    .map((x) => `.github/workflows/${x.name}`)
    .sort();
  // Only a file that was read counts as scanned: one that came back missing (deleted between the
  // listing and the read) is counted apart, and without a listing the total is unknown (null).
  const listed = Array.isArray(listing);
  const scanFiles = new Map();
  const unreadable = [];
  const candidates = listed ? workflowPaths : [...files.keys()];
  const toScan = candidates.slice(0, maxScanFiles);
  const scanTexts = await Promise.all(toScan.map((path) => {
    const known = fileReads.get(path);
    return known !== undefined ? known : client.getRaw(`repos/${repo}/contents/${encodePath(path)}`);
  }));
  toScan.forEach((path, i) => {
    if (typeof scanTexts[i] === 'string') scanFiles.set(path, scanTexts[i]);
    else unreadable.push(path);
  });
  const scanned = { read: scanFiles.size, of: listed ? workflowPaths.length : null, unreadable };
  // The reusable workflows those files call in other repositories, each read once at the called ref,
  // and the ones those call in turn, up to GitHub's own nesting limit and twelve files: what such a
  // call scans and how it scopes the token are in the called file. One that cannot be read (a private
  // repository, a deleted ref) is kept as null, so the rules that read it say they could not.
  const reusableFiles = new Map();
  let calls = [...scanFiles.values()].flatMap((text) => callsOf(text)).map((c) => c.key).filter(isRemoteKey);
  for (let depth = 0; depth < MAX_CALL_DEPTH && calls.length; depth++) {
    const batch = [...new Set(calls)].filter((k) => !reusableFiles.has(k)).slice(0, Math.max(0, MAX_REUSABLE_READS - reusableFiles.size));
    if (!batch.length) break;
    const texts = await Promise.all(batch.map(async (k) => {
      const p = remoteParts(k);
      try {
        return await client.getRaw(`repos/${p.owner}/${p.repo}/contents/${encodePath(p.path)}?ref=${encodeURIComponent(p.ref)}`);
      } catch (e) {
        if (e instanceof RateLimitError) throw e;
        return null;
      }
    }));
    calls = [];
    batch.forEach((k, i) => {
      const text = typeof texts[i] === 'string' ? texts[i] : null;
      reusableFiles.set(k, text);
      if (text) calls.push(...callsOf(text, remoteParts(k)).map((c) => c.key).filter(isRemoteKey));
    });
  }
  // The default branch, for advice that names it (a push trigger limited to it). Unknown when the
  // token cannot read the repository's metadata; the advice then says to fill it in.
  const defaultBranch = meta && typeof meta.default_branch === 'string' ? meta.default_branch : null;
  // Standard GitHub-hosted runners are free for public repositories, so billed minutes only cost
  // money on a private or internal one. Null when the metadata cannot be read.
  const visibility = meta && typeof meta.visibility === 'string' ? meta.visibility : meta && typeof meta.private === 'boolean' ? (meta.private ? 'private' : 'public') : null;
  const root = rootListing || [];
  const names = new Set((Array.isArray(root) ? root : []).map((x) => x && x.name));
  const lockfiles = LOCKFILES.filter((f) => names.has(f)).sort();
  onProgress('reading merge gates');
  const gates = await collectGates(client, repo, { runs, byWf, defaultBranch, rootNames: Array.isArray(rootListing) ? names : null, jobsRaw, settle, settled });
  // For the pin patch, only when asked (`pins`): the commit each unpinned reference's tag names
  // today, one call per distinct owner/repo@ref, up to MAX_PIN_READS. The tag is read as a tag
  // (refs/tags/...), so a branch of the same name is never pinned in its place; a reference that is
  // no tag, or sits in a repository the token cannot read, is kept with the reason. These are the
  // audit's last calls, read after everything the report itself needs: a stop at the rate-limit
  // reserve leaves the rest unresolved, with that as the reason, and costs the audit nothing.
  let pins = null;
  if (resolvePins && typeof client.getSha === 'function') {
    onProgress('resolving action tags');
    pins = new Map();
    const targets = pinTargets(scanFiles, { self: repo });
    for (const t of targets.slice(MAX_PIN_READS)) pins.set(t.key, { reason: `its tag was not resolved (more than ${MAX_PIN_READS} distinct references)` });
    await Promise.all(targets.slice(0, MAX_PIN_READS).map(async (t) => {
      try {
        const sha = await client.getSha(`repos/${t.owner}/${t.repo}/commits/refs/tags/${encodePath(t.ref)}`);
        if (sha === null) pins.set(t.key, { reason: `${t.owner}/${t.repo} was not found, or the token cannot read it` });
        else if (/^[0-9a-f]{40}$/.test(String(sha).trim())) pins.set(t.key, { sha: String(sha).trim() });
        else pins.set(t.key, { reason: 'its tag could not be read' });
      } catch (e) {
        if (e instanceof RateLimitError) pins.set(t.key, { reason: 'its tag was not resolved (the API calls kept in reserve were reached)' });
        // 422: the repository holds no tag of that name.
        else if (e instanceof GitHubError && e.status === 422) pins.set(t.key, { reason: 'not a tag there (a branch, or a tag that is gone): pin the release it means' });
        else pins.set(t.key, { reason: 'its tag could not be read' });
      }
    }));
  }
  return { runs, byWf, samples, sampleRunIds, outcomeSamples, dupSamples, rerunSamples, scanFiles, reusableFiles, pins, scanned, coveredDays, truncated, since, files, lockfiles, defaultBranch, visibility, gates, only: wanted.length ? only : [], onlyMissing };
}

const PR_EVENTS = new Set(['pull_request', 'pull_request_target', 'merge_group']);
const RENOVATE_FILES = ['renovate.json', 'renovate.json5', '.renovaterc', '.renovaterc.json', '.renovaterc.json5'];

/**
 * What guards a merge into the default branch, from what a read-only token can see: the required
 * status checks of the branch's rulesets (GET rules/branches) and of classic branch protection (the
 * branch's protection summary), the checks pull requests actually got (the jobs of each workflow's
 * newest successful pull request run in the window: a job's name is the check Actions reports), whether code
 * scanning runs, and whether dependency updates are configured. Anything that could not be read is
 * null (unknown), never "none".
 */
async function collectGates(client, repo, { runs, byWf, defaultBranch, rootNames, jobsRaw, settle, settled }) {
  const soft = async (p) => {
    try {
      return { ok: true, value: await settled(settle(p)) };
    } catch (e) {
      if (e instanceof RateLimitError) throw e;
      return { ok: false, value: null };
    }
  };
  const branch = defaultBranch ? encodeURIComponent(defaultBranch) : null;
  // The newest successful pull request run of each workflow that ran on one in the window: only a
  // run that succeeded created every job it would. A run still going may not have created them all
  // yet (a matrix computed by a setup job); a cancelled run, one waiting for a maintainer's approval
  // or one that failed stops before its later jobs, and a matrix behind `needs:` is never expanded
  // into the names a required check matches. Where no successful run is there, the newest other
  // run's names still count as seen, but no absence is judged from them.
  const prRuns = [];
  let unfinishedOnly = false;
  for (const rs of byWf.values()) {
    const ok = rs.find((r) => PR_EVENTS.has(r.event) && r.status === 'completed' && r.conclusion === 'success');
    const any = ok || rs.find((r) => PR_EVENTS.has(r.event) && r.status === 'completed') || rs.find((r) => PR_EVENTS.has(r.event));
    if (!any) continue;
    prRuns.push(any);
    if (!ok) unfinishedOnly = true;
  }
  const [rules, branchInfo, githubDir, ...prJobLists] = await Promise.all([
    branch ? soft(client.get(`repos/${repo}/rules/branches/${branch}?per_page=100`)) : { ok: false, value: null },
    branch ? soft(client.get(`repos/${repo}/branches/${branch}`)) : { ok: false, value: null },
    soft(client.get(`repos/${repo}/contents/.github`)),
    ...prRuns.map((r) => soft(jobsRaw(r))),
  ]);
  // Required checks: every enforced ruleset rule, and classic protection when it is on.
  let required = null;
  const rulesRead = rules.ok && Array.isArray(rules.value);
  const protection = branchInfo.ok && branchInfo.value ? branchInfo.value.protection : undefined;
  const classicRead = protection !== undefined && protection !== null;
  if (rulesRead || classicRead) {
    const seen = new Map();
    // Kept per name and app: two rules can require the same name, one from any app and one from
    // GitHub Actions, and the stricter one must not be lost to whichever the API lists first.
    const add = (context, integrationId) => {
      if (typeof context !== 'string' || !context) return;
      const key = `${context}\u0000${integrationId ?? ''}`;
      if (!seen.has(key)) seen.set(key, { context, integrationId: integrationId ?? null });
    };
    if (rulesRead) {
      for (const rule of rules.value) {
        if (rule && rule.type === 'required_status_checks') {
          for (const c of (rule.parameters && rule.parameters.required_status_checks) || []) add(c && c.context, c && c.integration_id);
        }
      }
    }
    if (classicRead && protection.enabled !== false) {
      const rsc = protection.required_status_checks || {};
      if (rsc.enforcement_level !== 'off') {
        for (const c of rsc.contexts || []) add(c, null);
        for (const c of rsc.checks || []) add(c && c.context, c && c.app_id);
      }
    }
    required = [...seen.values()];
  }
  // A claim that a check is not required (or that none is) needs both sources read: a check
  // required by a source that could not be read would otherwise look unrequired.
  const requiredComplete = rulesRead && classicRead;
  const prChecks = new Set();
  let prJobsRead = 0;
  let prJobsComplete = prRuns.length > 0 && !unfinishedOnly;
  prJobLists.forEach((r) => {
    if (r.ok && r.value && Array.isArray(r.value.jobs)) {
      prJobsRead += 1;
      if (r.value.complete === false) prJobsComplete = false;
      for (const j of r.value.jobs) if (j && typeof j.name === 'string') prChecks.add(j.name);
    } else {
      prJobsComplete = false;
    }
  });
  // Code scanning: default setup runs as a dynamic workflow; advanced setup is a workflow file
  // (read by the caller from scanFiles).
  const codeScanningRuns = runs.some((r) => String(r.path || '').startsWith('dynamic/github-code-scanning'));
  const dependabotRuns = runs.some((r) => String(r.path || '').startsWith('dynamic/dependabot'));
  const ghNames = githubDir.ok && Array.isArray(githubDir.value) ? new Set(githubDir.value.map((x) => x && x.name)) : null;
  const dependabotFile = ghNames ? ghNames.has('dependabot.yml') || ghNames.has('dependabot.yaml') : null;
  const renovateFile = ghNames && rootNames ? RENOVATE_FILES.some((f) => rootNames.has(f) || ghNames.has(f)) : null;
  return {
    branch: defaultBranch,
    required,
    required_complete: requiredComplete,
    pr_runs_seen: prRuns.length,
    pr_runs_read: prJobsRead,
    pr_jobs_complete: prJobsComplete,
    pr_checks: [...prChecks].sort(),
    code_scanning_runs: codeScanningRuns,
    dependency_updates: dependabotRuns || dependabotFile || renovateFile ? true : dependabotFile === null || renovateFile === null ? null : false,
  };
}



