# Changelog

## 0.6.0

`--fix` writes a patch for three findings instead of one. Each patch is checked to parse back to
the same workflow with exactly its change; the patches to one file are checked again together and
written as one diff, so `git apply` takes the whole file at once.

- **actions not pinned to a commit:** each tag moved to the commit it names today, with the tag
  kept after it as a comment (`uses: owner/action@<sha> # v4`) so Dependabot and Renovate go on
  proposing new pins, in every scanned workflow file. Only `--fix` (`audit({ fix: true })` in the
  library) resolves the tags: one new request form, `GET /repos/{owner}/{repo}/commits/refs/tags/{tag}`,
  once for each distinct repository and tag, up to 60, answered as the commit's SHA alone. The tag
  is read as a tag, so a branch of the same name is never pinned in its place. A reference the
  patch cannot pin safely is left and named with the reason: a branch, a repository the token
  cannot read, a reference inside a flow mapping (`- { uses: ... }`) where no comment can follow
  it, this repository's own reusable workflow, a reference whose YAML anchor another value in the
  file repeats (the pin would change that value too). The tags are the audit's last reads, so a
  stop at the rate-limit reserve leaves the rest unresolved and costs the report nothing.
- **jobs without a working timeout:** `timeout-minutes` at the limit the finding suggests, on a
  line before the job's `steps`, for each job that has none. A job with a loose limit keeps it for
  a hand edit. A workflow timed from fewer than 3 successful runs gets no patch, and a job that
  ran in fewer than 3 of the sampled runs (a deploy behind an `if:`, however many matrix legs it
  has) is left: one run is no measure of a job's slowest. A job written with a YAML anchor is left too, since a limit set on it would
  reach every job that repeats it.
- **outdated runs keep going:** the concurrency group, as in 0.5.0.
- The JSON report has `fix_patch`, the diff `--fix` writes. `fixes` still lists each finding's
  patch for each file, standing on its own, now with what it pinned or set (`pinned`, `references`,
  `jobs`) and what it left for a hand edit (`left`). The markdown report's **Patch** line under
  each of the three findings says the same, and under unpinned actions in an audit run without
  `--fix` it says what `--fix` would add.
- A workflow file whose name has a character a diff header cannot carry as it is (a space, a
  quote, a line break) gets no patch. Before, such a name went into the header as it was, and a
  line break in one would have started a second header.
- `--fix` prints `no patch for <file> (<finding>): <reason>`: with three kinds of patch the finding
  says which one, where the line named the workflow. A reference or a job a patch leaves is named
  on a line of its own, `left for a hand edit in <file>: <reference or job> (<reason>)`.
- A workflow file can no longer print to the terminal through the YAML parser. An unknown tag
  (`!x`) made the parser warn with the file's own line, and node wrote that to stderr as it was,
  escape sequences included; the audit and the patches now read the file with those warnings off.
- Planning a patch takes time that grows with the file's length, whatever the file holds. In
  0.5.0 the patch path read a workflow file with the YAML parser's check for a repeated key, which
  compares each key of a mapping with all before it: a file of 20,000 keys could hold an audit for
  twenty seconds, and a larger one for minutes (patches are planned in every audit, with `--fix` or
  without). The file is now read without that check and a repeated key is found in one pass. A
  file longer than 512 KB, or with more than 1,000 YAML aliases, gets no patch: the parser's work
  on aliases grows with the square of their number. Nor does a file whose aliases repeat one value
  at more places than a file of that length can write out: a patch is checked against a copy of
  the workflow that shares nothing, and forty lines of nested aliases would fill memory with it.
- A fourth fuzz target, `fix_patch`: the three patches planned for a hostile workflow file, each
  diff applied by a unified-diff reader written apart from the code that makes it, and each patched
  file compared with the original outside what the patches set.

## 0.5.1

- The README on npm catches up with 0.5.0: the `npx` examples name the current version, the action
  examples pin v0.5.0's commit, and the quick start shows `--fix`. No code changed.

## 0.5.0

- `--fix FILE` (CLI) and `fixes` (JSON report, `audit()`): a patch for each "outdated runs keep
  going" finding, against the workflow file the audit read, as one file for `git apply`. It adds a
  top-level concurrency group with `cancel-in-progress` and is checked to parse back to the same
  workflow plus the group. A file it cannot patch safely (one with a concurrency setting already, a
  reusable workflow, no pull request trigger, YAML that does not parse) gets the reason instead.
  The markdown report says under the finding whether a patch is there.
- The concurrency group in that finding's example is keyed on the pull request's number, not its
  branch name (`github.head_ref`): pull requests from forks often share a branch name, and the old
  group could cancel another contributor's run. Runs with no pull request keep a group of their own.

## 0.4.4

- The README, rewritten: the one-line `npx` and a picture of the HTML report from a real audit up
  front, every CLI option in a table, a "Rate limits" section (the one the CLI's rate-limit hint
  names), and one section for requirements and limits. The picture's address is absolute, so it
  shows on npm too. No code changed.

## 0.4.3

- `--max-runs N` (CLI) and `maxRuns` (`audit()`): the most workflow runs read from the window, a
  multiple of 100 up to 1000, the most GitHub serves for a runs list filtered by date. The default
  stays 500. A busy repository fills 500 runs in a day or two, so its weekly figures rest on a short
  window; 1000 covers about twice as much. Each 100 more runs is one more page of the runs list;
  the audit's other calls (jobs, files, logs of the sampled workflows) can rise too when the longer
  window changes which workflows are the busiest. The GitHub Action still reads 500.

## 0.4.2

- The JSON report gives each workflow's outdated pull request runs per event:
  `superseded_week_by_event` (`pull_request`, `pull_request_target`), beside the total
  `superseded_week` the **outdated runs keep going** rule reads. Each event counts its runs made
  outdated by a newer run of the same event, what a concurrency group keyed to that event cancels,
  so a fix for one event's runs can be priced on its own. The rule, its evidence and its saving
  are unchanged.

## 0.4.1

Two savings that 0.4.0 overstated, found by auditing large public repositories with it:

- **reruns** priced each re-attempted run at a whole run. Re-running only the failed jobs lists
  every job again under the new attempt, the ones that passed with their first times, so on a
  35-job matrix where one job failed and was re-run, the rule counted 35 jobs for the work of
  one. Now the jobs of every attempt of up to 3 re-attempted runs per sampled workflow are read
  (one new request form, `jobs?filter=all`), and a rerun costs the jobs its later attempts ran.
  A workflow none of whose reruns was read is still priced at a whole run, and the evidence
  names it; the finding is then inferred rather than measured.
- **the same commit runs twice** fell back to the workflow's mean run whenever the newest
  successful runs held no run of a duplicated commit, which on a busy repository is a matter of
  timing. Now older successful runs of such commits are timed for the rule until there are two
  of each kind, so the cheaper of the two runs prices the duplicate whenever the window holds a
  successful run of each kind from such a commit.

Setups a self-hosted host already carries, and logs nobody reads. Found by hand on a self-hosted
repository on 2026-11-08 (an 80 s job with a 471 KB log, cut to 17 s and 41 KB), now rules:

- **toolchain setup** on self-hosted runners fires at 2 s a step when the file has a runtime-only
  setup action there (no cache, registry or signing input; `setup-go` only with `cache: false`):
  the host can carry the runtime, and the whole step is the saving, priced from its own job's
  sampled runs.
- **test output floods the log:** a passing job's log of 100 KB or more, in megabytes a week.
  Read from one new endpoint, the job-logs redirect, followed by a HEAD for the size; the log is
  not downloaded for this rule. `collect` takes `logs: false` to skip it.

Two rules that would remove a step, built from every case the review of the first attempt raised
(ci-wizard#34). A workflow file cannot establish that a second copy is the first, so the file
picks the candidates and the newest sampled run's own record confirms them; without it the rules
are silent:

- **tests run twice:** the same one-command test step twice, in one job or in two jobs alike in
  every way the file shows (command, condition, directory, environment, shell, runner, container,
  services, every step before), and the two steps' sections of the run's job log list the same
  tests, by name where the runner prints them (TAP, `go test -v`, `pytest -v`, a jest or vitest
  listing), else by count. The shorter run is the saving. The logs of the jobs a candidate names
  are now downloaded (from the redirect's address, no token, up to 8 MB).
- **an artifact that duplicates another upload:** an `upload-artifact` step whose one literal
  file another step of the job sends to code scanning or the release, and the run's artifact of
  that name holds exactly that one file. Two new endpoints, the run's artifact listing and the
  artifact's zip redirect, read only where the file raises a candidate; the zip is read for the
  names in its directory and never opened. `collect` takes `artifacts: false` to skip it.

Fixed:

- **the same commit runs twice** prices a duplicate at the cheaper of its two runs, measured on
  the commits that ran on both events, instead of at the workflow's mean run. A pull request run
  that skips the tests for a branch of the repository (a job-level `if:`) costs a fraction of the
  mean, and a pull request from a fork, which has no push run, no longer prices it. On a large
  public repository audited on 2026-11-20 the figure fell from about 466 job-minutes a week to the
  103 its one duplicated job really costs.
- **job token wider than the job** reads the reusable workflow a job calls: a call whose file
  gives every job narrowed permissions (the job's own block, or else the file's default, never
  `write-all`) is no longer called unscoped, and the evidence names
  the jobs rather than the whole file. Before, a local call to a file that sets `contents: read`
  was reported as handing out the default token.
- **no code scanning** reads the reusable workflows a job calls, in this repository or another
  (at the called ref, up to 12 files): CodeQL run through a shared workflow of another repository
  now counts, and a called file that could not be read, or a call that cannot be resolved, leaves
  the finding out instead of claiming there is no scanner.
- **required checks no pull request reports** reads the newest successful pull request run. The
  newest completed one could be cancelled, waiting for a maintainer's approval or failed, and stop
  before a matrix whose names the required checks match: such a run is no longer taken as the
  checks pull requests get.

## 0.3.0

Merge gates: what stands between a pull request and the default branch.

- **merges do not wait for any check:** pull requests get checks, but no ruleset or branch
  protection requires one, so a red pull request can merge.
- **required checks no pull request reports:** a required check name that no recent pull request
  produced, such as a renamed job or a path-filtered workflow. GitHub waits for it forever.
- **pull request checks merges do not wait for:** a test, build, analysis or fuzzing check that pull
  requests get but the branch doesn't require. This is a guard, judged from the check's name.
- **no workflow checks pull requests**, **no code scanning**, **no dependency updates:** the
  workflows a supply-chain review expects, when the listings show they are missing.

Checked against 1,224 workflow files from 40 popular repositories (no crash, no parse failure,
and every untrusted expression found in a script was one the scan reports):

- **Unpinned references by owner:** the evidence says who can move each reference: a third
  party, the repository's owner, GitHub, or the repository itself. The repository's own reusable
  workflow at a branch gets a local `./` call as its example, which runs from the caller's commit
  and needs no pin. Its own step actions are pinned like the owner's others.
- **More code scanners:** Semgrep, Snyk, SonarSource's scan actions, Bearer (by action, container
  image or command) and code-scanner SARIF uploads now count as code scanning. Scorecard and
  workflow-linter uploads don't, and neither does SonarSource's quality-gate action.
- **One parse per file:** within an audit, each distinct workflow file is parsed once and shared
  by the measurements, the scans and the gate checks. The parses are dropped when the audit ends.
- **Each guard says what it guards against:** the required-checks guard read "a guard against
  hung jobs", the timeout finding's wording, and the summary counted it among them. Each guard
  now names its own purpose, and one unrequired check reads in the singular.
- **Grouped findings show each workflow's figure:** a self-hosted tail, toolchain setup, queue
  wait or short-hosted-jobs finding found in several workflows gave the largest workflow's figure
  and "the same holds in the others". The evidence now gives each workflow's own figure and
  saving, largest first, and marks a workflow timed from only a few successful runs.
- **No billing claim on a free runner:** the timeout finding said a hung run bills every minute
  on a public repository too, whose standard hosted runners are free; it now says so only where
  the minutes are billed.
- **One timeout finding:** jobs without a working timeout in several workflows are one finding,
  naming each job with its workflow, with an example block for each workflow file, instead of one
  finding per workflow.

Required checks come from the default branch's rulesets and protection summary, which every
token can read. A pull request's checks are the jobs of each workflow's newest pull request run,
already read for timing when sampled. When something can't be read, nothing is claimed.

## 0.2.0

Faster audits:

- Requests now run up to six at a time, and the work that doesn't depend on order is overlapped:
  - the remaining run pages, once the first page gives the count;
  - every sampled run's jobs;
  - the workflow files;
  - the repository's metadata and listings.

  Measured on three real repositories, an audit went from 33 s to 9.5 s and from 21 s to 7 s, with
  the same API calls.
- The 25-call reserve holds with requests in flight: each one counts as spent until it is answered,
  and an answer that arrives late with an older, higher count doesn't raise it.
- A run that moves between pages while they are read is counted once.

Security review (hostile input from the audited repository):

- No more slow matching. A long unterminated `${{` in a workflow value took minutes to hours to
  match, and a long job name took seconds. Both checks are now linear (prefix and suffix tests,
  and in-order literal search).
- Report text stays text. Every workflow, job, step and file name in the markdown report and in
  `compare` displays as written: no new heading, no HTML or hidden comment, no link or tracking
  image, no terminal control codes. A bare URL or email address, which GitHub would link by itself,
  is shown as code. Example blocks can't close their own fence.
- The token goes to `GITHUB_API_URL` (https only). On GitHub Enterprise Server or GHE.com it no
  longer goes to api.github.com.
- Requests are bounded. File paths are percent-encoded, `.` and `..` aren't accepted as an owner
  or repository name, each request has a 30 s deadline, and an answer over 20 MB is an error (an
  error answer is read only up to 64 KB).
- The injection scan reads more fields: a `workflow_run`'s display title and its pull requests'
  head refs, committer names and emails, and head repository descriptions. It also follows
  untrusted text through `env:`, so `${{ env.TITLE }}` counts when `TITLE` holds one of these.
  The report says what the scans don't check.
- The HTML report loads no web fonts, so opening it contacts no one.
- The README notes that the GitHub CLI's token usually has write scope, and that a fine-grained
  read-only token is enough.

Found by auditing real repositories:

- A workflow is labelled with its own name from the workflows API. The list is read page by page
  until every workflow the runs name is found; that is usually one call. A workflow with
  `run-name:` names each run after its pull request, so the most common run name could be a pull
  request's title. If the workflows answer can't be read, the run names still label it.
- The repository root is listed as `contents`, not `contents/`. The trailing slash is not the
  documented form, and a proxy in front of the API refused it.
- Behind a proxy, the CLI and the action now use it. Node's fetch ignores `HTTPS_PROXY` unless
  `NODE_USE_ENV_PROXY=1` is set at start-up, so every call went direct and failed (a 401, or no
  connection). When a proxy is set, they run themselves again with the switch on (Node 22.21 and
  later). On an older Node they warn that the proxy is ignored.

Security scans of every workflow file (up to 30, not only the sampled workflows'):

- **actions not pinned to a commit**: a step or reusable-workflow `uses:` on a tag or branch, which
  can be moved to other code, with third-party and GitHub's own actions told apart. The fix pins
  the full SHA with the tag in a comment.
- **untrusted input in a script**: a `run:` script or github-script `script` that interpolates a
  title, body, comment, commit message or author, or a head branch name, per GitHub's hardening
  guide. The expression is parsed, so only one whose value carries that text counts: a
  `contains(...)` test, a comparison, a field that only picks a branch (`title && 'yes' || 'no'`) or a
  quoted field name does not, and property names match in any case. The example is the
  pattern on the step it names (the expression in `env:`, the variable read in the step's language),
  and the fix names what a variable does not fix: a second parser, an option that runs a program,
  an env file, a dash-led argument.
- **job token wider than the job**: `permissions: write-all` (confirmed), or no permissions block,
  leaving the repository's default token (inferred), including a reusable-workflow call that hands
  the caller's token on. The fix is a read-only default, widened per job.
- All three are risks, ranked first. The report says how many workflow files the scans read, of how
  many listed, and names any that could not be read; when the directory cannot be listed it says the
  total is unknown.

Measurement precision:

- A weekly total is now a count times a mean, never a median: run times are skewed by a few long
  runs, and the median understated the week. The table's per-run figure stays the median, labelled
  typical; the savings that multiply a per-run cost (duplicates, outdated runs, reruns) use the mean.
- Every outcome is costed at its own measured cost: up to two failed, cancelled and timed-out runs
  per sampled workflow are timed beside the successes (`cost_by_outcome` in the JSON), since a
  failure often stops early and a timeout runs to its limit. An outcome with no sampled run is
  costed like a success and named in the report. Runs that ran no job (skipped, waiting for
  approval, failed to start, stale) cost nothing.

Recommendations:

- New rule **jobs without a working timeout**: a job with no `timeout-minutes` (GitHub's default is
  360 minutes), or one more than 10 times its longest sampled run, gets a limit from its own runs:
  3 times the longest, rounded up to 5 minutes, at least 10. Matrix legs are matched to their job.
  Reported as a guard against hung jobs (`guard` unit), not a saving.

Self-hosted runners (the askalf/pitlane method, measured):

- New rule **fork pull requests run on self-hosted runners**: each job's `if` and `runs-on` are
  evaluated as GitHub would for a pull request from a fork (a small evaluator for the expression
  language, `src/expr.mjs`), so a guard counts by what it does: a job that picks a self-hosted
  runner for a fork is a risk, one whose `if` is false for it or whose `runs-on` sends it to a
  GitHub-hosted runner is not. A value the audit cannot resolve (`vars`, `matrix`) makes it
  possible, not confirmed. The example wraps the job's own runner selection unchanged.
- New rule **self-hosted runners reused across jobs**: a runner id that took two or more sampled
  jobs is a persistent runner, whose workspace and state carry between jobs. An ephemeral row that
  keeps its name but registers anew each job is not reuse.
- Both carry a `risk` unit: they rank before every saving, lead the report under "Start with", and
  the summary counts them as risks to fix before any saving.

API budget:

- When GitHub sends its `x-ratelimit-limit` header, the report states the budget the audit drew on: the calls
  made and what the token had left of its hourly limit ("41 API calls, 959 of 1000 left this
  hour"), in the CLI's summary line, the action's log, the report's "How it was measured" and the
  JSON (`rate_limit`). On a budget of 1,000 or less it names the larger one: a GitHub App's
  installation token, 5,000 or more an hour.
- A stop near the rate limit says the hourly limit it hit and how to get a larger budget.
- The README's "Rate limits" section sets up a GitHub App token for the action, with the pinned
  `actions/create-github-app-token` step and the two read permissions an audit needs.

Expert guidance:

- Every finding now carries its trade-off in the report, as docs/rules.md always described, and,
  where the fix is a change to the workflow file, the YAML for it: the setup action's cache input
  for the package manager the workflow installs with (npm, pnpm, yarn, pip, poetry, pipenv, uv,
  go, bundler) or an actions/cache step keyed on the lockfile (cargo, bun, npm with no lockfile),
  the concurrency block, the push trigger, or the checkout inputs.
- slow checkout reads the checkout step: `fetch-depth: 0`, a `fetch-depth` above 1, `lfs`,
  `submodules` or `fetch-tags` are named as the cause (confirmed); a default checkout, which
  already fetches one commit, is no longer told to set `fetch-depth: 1`, and gets sparse-checkout
  instead (inferred); with no checkout step to read, or a depth set by an expression, the cause is
  reported as unknown.
- The same-commit-twice rule reads the repository's default branch (one more API call): the push
  trigger example names it, and when it cannot be read says to fill it in, instead of assuming
  `main`, which would switch off push CI on a repository whose default branch is develop.
- `compare` reports a finding that is gone in its own unit (job-minutes, billed minutes or
  developer wait), not always as job-minutes.
- The outdated-runs fix no longer suggests an inline `{ group: ${{ ... }} }` concurrency mapping,
  which is not valid YAML; the example is a block.

Measurement:

- Runs are grouped by workflow id, not by run name. A pull request that adds a workflow gives its
  runs the pull request's title, which split one workflow into two rows (this repository's Fuzz
  appeared twice, once as "[hold] Fuzz the workflow, …"). Each workflow is labelled with the name
  most of its runs carry; two workflows sharing a name get their path appended.
- A finding that saves under 1 minute a week is left out. Queue wait and matrix size carry a
  `wait` unit and stay, reported as developer wait; before, any saving that rounded below 1 was
  mislabelled as developer wait.
- **Billed minutes**: GitHub bills each hosted job rounded up to a whole minute. Each workflow
  gets `billed_minutes_week` (self-hosted jobs count 0), the table a Billed min/week column, and
  `compare` a billed row and total.
- New rule **short hosted jobs bill a whole minute**: hosted workflows whose billed minutes are at
  least twice their job-minutes, by 30 minutes a week or more. Its saving is in billed minutes,
  and the report says so. It does not fire on a public repository, whose standard hosted runners
  are free; the report says so beside the billed figure (`visibility` in the JSON, read from the
  repository's metadata).
- Developer wait is shown only for workflows somebody waits on (mostly push, pull request or merge
  group runs); a scheduled or chained workflow shows none (`waited_on` in the JSON).
- The queue-wait evidence says how many sampled jobs its p90 is over.

Ease of use and understanding:

- The report opens with **Start with** (the first finding and its saving), then what the findings
  add up to. A finding that saves developer wait is no longer summed as "0 job-minutes".
- Each finding is its own section: where, saves, confidence, why, fix, trade-off, YAML.
- A legend explains the table: job-minutes against billed minutes, developer wait, queue, and each
  share (work, deps, overhead, head, tail and the rest).
- Step names drop their action ref (`Run actions/checkout@3d3c42e…` reads `Run actions/checkout`),
  and steps under a second are left out of the longest steps.
- `--only NAME` (CLI, repeatable or comma-separated) and the action's `only` input time just the
  named workflows, for measuring one workflow before and after a change. Names match what GitHub
  shows, so two workflows that share a name are both selected; a name with no runs is reported.
- The HTML page carries the same: billed minutes, trade-offs, examples, the legend, and a
  developer-wait tile taken from a workflow somebody waits on.

- Fuzzing: three Jazzer.js targets run weekly and on every pull request that touches them
  (`.github/workflows/fuzz.yml`), over workflow files, API run history and saved report files, with
  a persistent corpus. Jazzer is installed from `.clusterfuzzlite/`, so the package keeps no
  dependencies. `.clusterfuzzlite/` also builds the targets for a weekly ClusterFuzzLite coverage
  report.
- `ci-wizard compare` no longer crashes on two kinds of hand-edited report: a measurement that is not
  a number shows as `-`, and a report whose workflows or findings are not objects, or whose
  printed fields (the repository, a workflow name, a finding's text) are objects, is rejected with
  the usual "is not a ci-wizard --json report" message. Found by the new fuzzing.
- A workflow file whose job lists `steps` as something other than a list, or whose top level is a
  list, no longer stops the audit: it yields no steps or facts, as an unparseable file does.
- Releases are automatic, as in askalf/dario: the version bump on `main` is the release.
  `publish.yml` tags the merge commit, cuts the GitHub release with that version's CHANGELOG
  section, attaches the attested tarball (`.sigstore.json` and `.intoto.jsonl` beside it), and
  publishes to npm (still gated on `NPM_PUBLISH`). It fills only what is missing, and an hourly
  run finishes a release that failed part-way.
- `npm test` fails a version with no CHANGELOG section; CI fails an outside contributor's pull
  request that changes the version (`scripts/check-release-authority.mjs`).

## 0.1.2

Precision:

- Weekly figures no longer read high for a quiet repository: when the window holds every run, it
  covers the days asked for, not the span from the oldest run to now (which turned 10 runs on the
  last of seven days into 70 a week). Only a window cut short by the 500-run cap scales from its
  oldest run, and the report says when that happened (`window_truncated` in the JSON). `compare`
  warns when one side is a report from 0.1.1 or earlier.
- `yarn test`, `yarn lint` and other yarn scripts are work, not dependency installs; only `yarn`,
  `yarn install` and `yarn --frozen-lockfile`-style lines count as installs.
- A step that only mentions checkout (`Run checkout e2e tests`) is work; checkout means
  `actions/checkout` or a step named "Checkout" / "Check out".
- Step names with expressions (`Test on ${{ matrix.node }}`) are matched to their command, so a
  matrix job's install steps are classified by what they run.
- Runs whose jobs were all skipped no longer count toward job-minutes (`skipped_week` in the JSON).
- GitHub-hosted is read from the job's runner group; a self-hosted runner with an `ubuntu-*` label
  no longer counts as hosted (which hid its wrap-up tail).
- A workflow timed from fewer than 3 successful runs is marked † in the table and its findings say
  so (`thin_sample` in the JSON).

Ease of use and process:

- The repository can be a GitHub URL or an SSH remote, or left out inside a checkout whose origin
  is on GitHub.
- `--save file.json` keeps the JSON report while printing the markdown, as the baseline for
  `compare`; the CLI then says the command to run after the change.
- The report opens with a one-line summary (findings, their estimated total against the measured
  job-minutes) and ends with the next step: how to prove a fix with `compare`.
- With no token, the CLI warns about GitHub's anonymous limit, and a not-found repository says
  that only public ones can be read without one.
- Progress on a terminal while runs and jobs are read; the usage lists every option.

## 0.1.1

- **compare**, the method's fourth step: `ci-wizard compare before.json after.json` (and `compare`
  in the library) shows, per workflow, runs a week, job-minutes per run and per week, developer
  wait p50 and p90, queue wait p50 and p90 and the wrap-up tail, before, after and the change,
  with the findings that disappeared and the ones that appeared.
- Cache, concurrency and cancel-in-progress are read from the parsed workflow file, not from its
  raw text: `cancel-in-progress: ${{ false }}` no longer counts as cancelling, a commented-out
  `actions/cache` step no longer counts as a cache, and setup actions' cache inputs (and
  setup-go's default cache from v4) still count.
- A repository that does not exist, or that the token cannot read, now says so ("was not found,
  or the token cannot read it", exit 1) instead of reporting no runs.
- Fixed: a workflow name with a backslash before a pipe broke the report's table; backslashes
  are escaped before pipes.
- `--version`; the usage lists it and `compare`.
- README leads with the one-line install and a dated sample; issue and pull request templates,
  CODEOWNERS, and an npm publish workflow (trusted publishing, provenance, a build attestation of
  the tarball) that runs on a published release.

## 0.1.0

First release.

- Read-only audit of a repository's GitHub Actions: up to 500 runs from a window, step timings of
  the newest successful runs of the busiest workflows, the workflow files and the committed
  lockfiles.
- Time split into runner overhead, checkout, toolchain, dependencies, cache, artifacts, docker and
  work, by the command each step runs, with the time before the first step and after the last
  measured separately.
- Rules: cache dependencies, dependency installs dominate (with the no-lockfile `npm install`
  case explained), slow checkout, toolchain setup, the same commit runs twice (with the cause
  read from the push trigger and the concurrency group), outdated runs keep going, matrix size,
  self-hosted wrap-up tail, queue wait, many short jobs, runs far more often than code changes,
  many small scheduled jobs, reruns. Each finding has evidence, a confidence (confirmed,
  measured, inferred) and an estimated weekly saving; repeated kinds are grouped.
- A GitHub Action (report in the job summary, `report-path` and `findings` outputs) and a CLI
  (`ci-wizard owner/repo`, with `--json` and `--html`), bundled with no runtime dependencies.
