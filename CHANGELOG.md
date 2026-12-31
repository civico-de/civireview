# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- **A missing test target is named as such**: when no unmodified existing test matches a core change, *Not verified* says so, and the matrix rows no longer read as if the A/B run had broken.
- **No review without Docker**: `docker info` is tried three times. If the daemon still does not answer, the watcher withholds the review of a core or extension PR and retries the mention, like any broken A/B harness.
- **Browser tests get up to 25 minutes in the proof of fix**: on the base each of them waits out its own timeout, so a file with many tests ran into the 10-minute limit. The PR worker's limit is 60 minutes.
- **A changed Angular module is loaded in the smoke test**: when a change names no route, the browser opens the pages that include the module, such as `civicrm/admin/search`, before it falls back to the dashboard. The row names the loaded pages and stays *Not verified*.

### Fixed

- **Base-test regression covers API files**: a change under `api/v3/` runs the entity's test in `tests/phpunit/api/v3/`, and an APIv4 entity or its actions run the test in `tests/phpunit/api/v4/Entity/`. Both found no test before, so the check was skipped.
- The browser no longer probes routes from a diff that hold a code placeholder in their query, or AJAX endpoints.

## [0.9.1] - 2026-12-30

### Added

- **Lost reviews are reported on one issue**: with the repository variable `CIVIREVIEW_ALERT_ISSUE` the poll comments on that issue when a mention is given up or a worker ends without a receipt, and mentions `CIVIREVIEW_ALERT_MENTION`. The poll job needs `issues: write` for it.
- **A failed attempt names its stage and reason**: the watcher's warning starts with the stage that failed, and the worker run shows both as an error annotation.

### Changed

- **A declined stage no longer discards the review**: when OpenAI's content filter declines a specialist, the review is posted without that part. The same goes for a declined follow-up check or final audit. The matrix row *Code review* names what is missing, the score is at most 3/5 and a review without findings reads *Not verified*. The review still fails when triage, every specialist or the verifier of open candidates is declined.
- **Every given-up mention gets a comment**: the bot says once on the PR that the request was not completed, whatever the error. Only a broken A/B harness used to be reported. A failed CI triage stays silent, because its review is still queued.
- **Outdated threads on civicrm-core are resolved through `/resolve-outdated`**: when the posting account may not resolve its earlier review threads, it comments `/resolve-outdated` on the PR once, and civicrm-core's PR commands resolve the account's own outdated threads. Other repositories, or a failed comment, keep the fallback of folding the threads' first comments.

### Fixed

- Related pull requests refresh after a force push. GitLab searches use the same request headers as issue lookups and exclude issues already linked by another URL.
- Long prompts travel on standard input, and long-context pricing applies separately to each request. Repository search also handles a single file when ripgrep is unavailable.
- A stale worker cache can no longer lower the failure count reported by the coordinator.
- **`rerender` handles findings on the same lines**: two inline comments at one position stopped the update, so the link to the browser evidence was missing and the PR worker failed after it had posted the review. Comments on a file renamed after the review are found again too.

## [0.9.0] - 2026-12-12

### Changed

- **`--retry` reruns an already reviewed mention**: a retried mention runs as with `--full`, so the review it already triggered, or one of the same head, no longer makes it a skipped duplicate.
- **The review reads the PR merged into its base branch**: file reads, searches and A/B run on GitHub's merge of the PR (`refs/pull/N/merge`), so code that landed on the base branch after the PR branched off is visible. A conflicting PR, or one whose merge GitHub has not recomputed for the current head, is reviewed at its head, and *Not verified* says so. The details line names the base the PR was merged onto; diff and inline comments stay on the PR's own changes.
- **The `deep` profile allows 600 s per stage instead of 360 s**: a specialist on a slower fallback model reached the limit before its 35-step cap, and the review timed out.
- **CI triage reads the console of a job without a test report**: with Jenkins credentials, up to eight distinct error lines of that build's console (fatal errors, a lost database server, a full disk) go into the triage evidence instead of "see console". Retry decisions are unchanged: such a job still counts as incomplete evidence.
- **Anthropic stages get their schema in the prompt, not as an output format**: the output format is part of the prompt-cache key, so triage, specialists and verifier each wrote the shared PR evidence again. The JSON Schema is now appended to the user prompt and the reply is checked locally; a reply that misses the schema is asked for once more, that time with the native output format, before the stage fails. Stages on the same model then read the prefix the first one cached.
- **Triage has the tool list of the specialists**: with `live-prove` triage is given the live tool too, without instructions for it, so that the first specialist reads the prompt prefix triage cached instead of writing it again.
- **Without candidates the verifier of `sonnet-opus` and `subscription` runs on Sonnet**: when the specialists report nothing, the verifier has no finding to judge and uses the specialists' model. Candidates, also those of a follow-up round, are judged by Opus as before. `models.verifierNoCandidates` sets the model; naming `models.verifier` or `--verifier` alone uses that model in both cases.
- **The verifier runs at medium effort unless the PR calls for more**: at the default depth `deep` and effort `auto` the verifier ran at `high` for every review. It now runs at `medium` and at `high` when the PR is high-risk or security-sensitive, a check failed, a candidate is rated high or critical, or there are four or more candidates. `review.stageEffort.verifier: high` restores the old behaviour.
- **No browser A/B when both sides serve the same site**: a PR that changes no file the site serves (tests only, for example) gives both sides the same image and mounts. The browser row then reads *Skipped* with that reason; it used to start `ck ab`, which refuses identical sides, and show its error as *Not verified*.
- **Proof of fix runs up to ten changed test files, the most changed first** (was the first five in diff order), and its time limit grows with the number of files.
- **A broken A/B harness withholds the review**: when the proof of fix or the base-test regression gets no test result from either side, the review stops before any model runs and nothing is posted; the mention fails, is retried up to three times, and the watch run turns red. After the last attempt the bot comments once on the PR that no review follows. Such runs used to post a review marked *Not verified* with the A/B checks as "no usable result".

### Added

- Reviews include copyable CiviKitchen commands for A/B tests, browser checks and supported live findings. Each script checks out the tested commits in temporary worktrees, runs the comparison and leaves the reports on disk. Live shell proofs and browser steps run on both Standalone sites.

- **`--retry owner/repo#commentId`**: an operator can process a given-up mention again without a new PR comment, also through the `retry` input of the core watch workflow. A given-up review returns to the queue and the PR worker drops its own record of it; a mention waiting for green CI gets its recorded CI triage once more.

- Public PR reviews link to a GitHub Actions artifact containing the captured
  browser screenshots and recordings. Files identify the check and the base
  or PR side. Local runs can save them with `--browser-media-dir`.

- **`watch --check-only` shows what the notifications poll returned**: `notifications.byReason` lists the pull requests of the watched repositories that the bot was notified about, per reason, and `notModified` tells a 304, so a mention that was not picked up can be traced.
- **Effort per stage in a saved review**: `tokenUsage.byStage[].effort` in `review.json` names the reasoning effort each stage ran at.
- **Token use per request in a saved review**: each stage in `review.json` lists the cache reads, cache writes and output tokens of every request (`stepUsage`), the size of its prompt parts (`promptChars`) and the full size of each tool result (`toolUses[].outputChars`). The `[stage]` log line shows the first request's cache use as `first_step=read …/write …`.

### Fixed

- **The review footer names only the models that ran**: it showed the configured preset next to the models, so a review that fell back to another provider read as `sonnet` (`gpt-6.1-terra`). The preset stays in the hidden marker.
- **A final rate limit says which limit and how many attempts**: the error carries the provider's message (organization ID removed) and the attempt count, so a request too large for the per-minute window is told apart from a busy one.
- **The external cron trigger picks up work left by an operator dispatch**: once idle, it checks every five minutes whether a newer watcher run reports waiting work and resumes polling; mentions that a `retry` dispatch left with attempts to spare had waited for the next mention.
- **A rate limit in the middle of a stage no longer ends the review**: API requests are retried five times instead of the SDK's two, so a per-minute token window can reset; several reviews running at once on one OpenAI key had failed with HTTP 429 after a model response.
- **CI triage and a reached Anthropic usage limit use the model fallbacks**: CI triage ran its own model call and never reached `CIVIREVIEW_MODEL_FALLBACKS`; it now runs as a tool-free stage through the same runner. Anthropic's "You have reached your specified API usage limits" (HTTP 400) counts as a spend limit and advances the list.
- **The external cron trigger reads the repository's comments, not the bot's notifications**: GitHub did not notify the bot account of every mention, so `scripts/external-cron-trigger.sh` dispatched nothing for them and the review waited for the next scheduled run. The script now reads the newest conversation and inline comments of `WATCH_REPO` and dispatches when one on a pull request carries the trigger. `GH_NOTIFY_TOKEN` is no longer read; after an outage of more than ten minutes the script dispatches once.
- **The `search` watcher mode finds a first mention on a pull request**: GitHub's search did not return a pull request more than six hours after its first `@civireview` comment, so four mentions on civicrm-core stayed unanswered. With `--max-age-minutes` the mode also reads the repository's comment lists of that period.

## [0.8.0] - 2026-11-27

### Changed

- **Added tests never lower a review**: triage names the intent of a PR (`bugfix`, `feature`, `refactor`, `tests-only`, `docs`) beside its kind, and only a bugfix is expected to bring a test that fails without the change. A bugfix whose added tests all pass on the base gets a warning on *Proof of fix*, a score of at most 4 (was 3, lower than a PR without any test) and one question to the author under *Questions*; it used to get a confirmed medium finding and `r-maint` and `r-run` set to ISSUE. For every other intent such tests pass the check, which used to hold only for a core REF/NFC PR that added no test. Reviews no longer call these tests tautological. `tautologicalTests` in the evidence is now `basePassingTests`. Evidence collected by an earlier version is collected again before it is reviewed.
- **The verdict names the strongest thing found (format 4)**: a `PROVEN` or `CONFIRMED` finding of any severity is *Issues found* (was: critical or high only, so a confirmed medium bug read *Questions only*). *Questions only* is left for unconfirmed findings and unanswered reviewer threads, and a code PR with nothing found and no runtime result is the new *Not verified* (`NOT_VERIFIED`). The header shows the confirmed findings by severity and the failed checks instead of the score, which stays under *Verification*. Unconfirmed findings and open threads are listed under *Questions*, apart from *To address*. The reaction on the triggering comment is 👍 for no issues and 😕 otherwise; 👀 was also the mark of a running review, so a *Questions only* result left no second reaction. `reviewEvent: REQUEST_CHANGES` still requests changes only for a failed check or a confirmed critical or high finding. A saved review's verdict is computed again when it is rendered.
- **Verdict and score no longer speak of merging (format 3)**: the verdicts are *No issues found*, *Questions only* and *Issues found* (`NO_ISSUES_FOUND`, `QUESTIONS_ONLY`, `ISSUES_FOUND`; were Ready, Questions only, Needs Changes), the score is named *Score* instead of *Merge confidence* and shows without stars. *Outside this review* says that both prepare a human review and do not replace it. Reviews saved under the earlier verdict names still render.
- **Compact review layout (format 2)**: the unfolded part of a review is the verdict and score, a one- or two-sentence summary, the action items and one line of check icons. Findings outside the diff, the verification matrix with *Not verified* and the browser A/B, reviewer threads and everything else (walkthrough, standards, blast radius, related items, lower-confidence and rejected notes) are folded. Inline comments fold failure scenario and evidence. Earlier reviews in the first layout still collapse.

### Added

- **Stages click through the change**: `live_probe_ab` has a `browser` mode. A stage passes a Playwright steps module, and civikitchen's `ck steps` runs it on A and B in a browser logged in as admin; the stage gets back whether the steps finished, their error or return value, the page they ended on as text and the script errors. The `ui` lens and the verifier use it for changed forms, dialogs and lists. It comes with `live-prove` and needs a civikitchen that has `ck steps`. A CMS site that the CMS Browser A/B booted stays up for the review with the change applied, and the stages can click through it too.
- **CMS Browser A/B**: a core PR that changes files of one CMS integration (`CRM/Utils/System/Joomla.php`, `css/wordpress.css`) is recorded on that CMS with `ck demo --cms`: login and page loads without and with the change. `browser.cms` names CMS to record for every core PR; a review boots two at most. `checks.cmsBrowser: false` switches it off.
- **Merge conditions**: a condition the PR description states for merging (a release, a date, another PR) is the first item under *To address*. Verdict and confidence stay as they are.
- **Outside this review**: *Verification* ends with what no check looks at: other CMS, other viewports, the approach, and when to merge.
- **Core browser tests run in the proof of fix**: a PR's tests under `tests/phpunit/E2E/` run on both sides with `ck ab --browser`, so a new browser test can prove its fix. Files of a development-only extension (its `info.xml` description starts with "(DEVELOPMENT ONLY)", like afform's mock forms) count as test fixtures and come from the head on both sides. Where A's copy of an extension comes from the base through a directory mount, the head's development-only extension or `tests/` directory is laid over it; a test file or fixture that cannot be given to both sides stops the proof of fix with a note under *Not verified*. A civikitchen without `ck ab --browser` runs the other tests and names the browser tests under *Not verified*.
- **Earlier reviews collapse**: after posting, civireview rewrites its own earlier reviews on the PR to a one-line summary (link to the new review, old verdict and confidence) with the full old body folded below. Other users' reviews and inline comments stay as they are, and a failed rewrite is only logged, with the token's scopes and the ones GitHub accepts for the endpoint. The rewrite uses the GraphQL mutation `updatePullRequestReview`: the REST update answers 404 to the `@civireview` token in `civicrm/civicrm-core`.

- **`civireview rerender`**: renders a review saved by the watcher in the current layout and, with `--apply`, updates the posted review and its inline comments; a mismatch between the saved review and the posted one stops it before any write. The workflow `rerender.yml` runs it with the watcher's token.
- **Saved reviews keep their evidence**: the watcher writes `evidence.json` and the render options (`render.json`) beside each saved `review.json`, and the review's marker carries `format=<n>`, the version of its layout. With these a review can be rendered again in a newer layout.

### Fixed

- **CMS code that ran nowhere leaves questions open**: a PR that changes nothing but one CMS integration (#38297, Joomla only) was rated 5/5 without issues on Standalone runs that cannot execute it. Without a result from that CMS it is now Not verified with a score of at most 3 and the Standalone browser row is left out; a PR that also changes shared code is capped at 4, as is one whose CMS run passed, since page loads do not reach every changed path.
- **A timed-out command is stopped with its children**: only the launcher was killed, and a child that kept its output open (docker) held the review until it ended by itself. Commands run in their own process group, which is ended as a whole; an interrupt of civireview is passed on to it.
- **The demo patch starts at the merge base**: `git diff base head` also reverted what only the base branch had gained since the PR branched off.
- **A route on an unchanged line is no browser pass**: a route named only on a context line of the diff (`civicrm/payment/ipn` in #38297) was loaded and counted as a browser pass for the change. It is still loaded and a regression there fails, but a clean result is `NOT_VERIFIED`, like the dashboard fallback.
- **No clean verdict without a runtime check**: a code PR whose proof of fix, base-test regression, version matrix and browser A/B should have run but gave no result is Not verified with a score of at most 3, and the rationale names the checks. A run that broke counts like A/B or its tests switched off by the configuration; a check that does not apply, as A/B in a repository that is neither core nor an extension, leaves the verdict as it was.
- **A public PR's review reads only public issues**: a linked GitHub issue of a private repository is skipped, and lab.civicrm.org issues are read without a token, so a confidential issue's text never reaches the model or the saved evidence.
- **A/B on an old base**: a core PR whose base has other composer files than the image (#32384, based on a commit from March 2025) failed to boot: the old lock installs a `civicrm/composer-compile-plugin` that Composer 2.10 rejects, and the review showed no runtime check at all. Such a PR now runs A/B on GitHub's merge into its base branch (A on the merge's first parent, B on the merge); the proof row names that base. Without a merge of the current head, A/B stays on the old base and *Not verified* says why.
- **An incremental review runs A/B on the whole PR**: a review of the commits since the last civireview review mounted only the files those commits changed, so B ran the head's version of them next to the image's copy of files the PR changed earlier, and the earlier tests that prove the fix were not run. The proof then counted a new guard test as tautological and capped the score. The A/B run now always mounts the whole PR; the review itself still reads only the new commits.

## [0.7.0] - 2026-11-24

### Changed

- **Each A/B side gets its own composer dependencies**: when the base or the PR has a `composer.json`/`composer.lock` other than the image's, both files are mounted per side and the CiviKitchen image syncs `vendor/` on boot. Only an image without that boot step still gets the *Not verified* note.

### Fixed

- **Bundled extensions with build output keep it in large PRs**: in directory-mount mode, a PR touching `ext/greenwich`, `ext/chart_kit` or another extension with composer downloads or compiled assets mounted the whole extension directory and hid that output on both sides. Its changed files and tests are now mounted one by one; a file the PR deletes or renames there is named under *Not verified*.
- **A PHP change in the afform extension no longer triggers the Standalone browser A/B on every FormBuilder form**: only `*.aff.html`, `*.aff.json`, `*.aff.php` and files under `ang/` count as Afform UI, not every path containing `/afform/`. Forms such as the mock search pages, which render only with their E2E fixtures, are no longer probed for a backend fix.

## [0.6.0] - 2026-11-24

### Changed

- **Core A/B runs on the base itself**: civireview reads the core commit of the CiviKitchen image and mounts every top-level directory in which it differs from the PR's base into both instances. This replaces the time-window overlay of up to 50 recently merged files. Changed composer dependencies in between are listed under *Not verified*.
- **No substitute image for core PRs**: a core PR whose branch image is not published skips A/B and says so under *Not verified*; the fallback to `standalone-beta` or `standalone-master` is gone. An extension that runs on the newest stable instead of its floor image has that named in the review.
- **Deleted base files that stay in the image are named**: a file the base deleted from a core extension with composer downloads (e.g. `greenwich`) cannot be unmounted; the review lists it under *Not verified*. Other drifted extensions are mounted as whole directories.

## [0.5.1] - 2026-11-24

### Added
- **Eval**: `bun run eval` checks the live instances on two real kept stacks; `--with-model` also replays a reminder PR and checks that a stage reproduced it live.
- **Telemetry**: each stage records its tool calls with shortened inputs and results in `review.json`, and the `[stage]` log line counts them per tool.

### Changed
- **Presets**: `subscription` runs the models of `sonnet-opus` (Sonnet triage and specialists, Opus verifier) through the `claude` CLI.
- **claude CLI runner**: models get the live tool and the interactive browser from local MCP servers, started from civireview's directory so a `bunfig.toml`, `.env` or `.npmrc` in the PR is never read; the run fails when the live tool's server does not start. MCP tools are loaded with their schema up front (no deferred tool search), as on the API path. Each stage records its turns and tool calls, and a failed run reports the CLI's error.

### Fixed
- **Live instances**: the tool description named a job that does not exist (`Job.process_action_schedule`); it now names `Job.send_reminder`.

## [0.5.0] - 2026-11-24

### Changed
- **Live instances**: `live-prove` is on by default. The specialists, follow-up rounds and verifier can run any command in the kept A/B containers, including `cv api4` writes and scheduled jobs, to reproduce a scenario on both sides; the verifier tries open *Not verified* points there before keeping them. The split `evidence` job switches it off.

### Removed
- **Config**: `ab.liveProve`; `checks.liveProve` is the only switch. A config that still sets `ab.liveProve` is refused.

## [0.4.1] - 2026-11-24

### Added
- **CLI**: `--bot-login` sets `botLogin` without a config file; the watch workflow passes the repository variable `CIVIREVIEW_BOT_LOGIN`, since the watched repository carries no `civireview.yaml`.

## [0.4.0] - 2026-11-24

### Added
- **Profiles**: a review states where its change could be verified: `core`, `core-extension` (a core PR inside a bundled extension, `ext/<name>`), `extension` or `generic`. The profile is in the review header and in the model context.
- **Bundled core extensions**: a core PR that touches `ext/<name>` gets the extension gates (taint delta, lifecycle, upgrade parity) for that extension, and the extension is enabled before the browser probe.
- **Upgrade parity**: when schema or upgrader files change, the base version of the extension is installed, switched to the head and upgraded; its schema is compared with a fresh install of the head. A difference is a warning with the schema diff.
- **Browser routes**: when UI files of an extension change, the routes it defines in `xml/Menu/*.xml` and `ang/*.aff.json` / `ang/*.aff.php` are probed.
- **Documentation**: `docs/` with how a review is produced, the profiles, how to read a review, running, configuration and the security model.
- **Review**: findings the verifier rejects or rates below 50% are listed in a collapsed "Rejected or below 50% confidence" section with the verifier's verdict and reason.
- **Logs**: every verifier verdict is logged as a `[finding]` line with its reason; retries and ignored unknown ids are logged as warnings.
- **Config**: `botLogin` names the login the reviews are posted as; only its comments then count as the marker of an earlier review. Without it a marker in any comment is accepted, so a commenter could make a mention skip or move the start of an incremental review.
- **Watcher**: `watch --out <dir>` saves each finished review of a public repository as `review.json`, and the watch workflow uploads them as an artifact kept for 90 days, so rejected candidates can be read later without running the review again.

### Changed
- **Config**: `browser.viewport` is removed; it was never passed to the browser probe. A config that still sets it is rejected.
- **Browser A/B**: a clean probe that loaded only the dashboard, because no route of the changed UI was found, is `NOT_VERIFIED` with a hint to pass `--page`, no longer `PASS`.
- **Merge confidence**: the rationale says when the deciding finding was read in the code and not reproduced in a run.
- **Not verified**: the notes about `xml/schema` and `CRM/Upgrade/*` are left out for a bundled extension that gets the extension gates.
- **Verifier**: confidence is the probability that a finding is true, independent of its severity; a defect is described once.

### Fixed
- **Verification matrix**: Live Surface Diff is `NOT_VERIFIED` when no live capture exists; it passed on the diff alone. A browser report that compared no route is `NOT_VERIFIED`.
- **Verdicts**: `PROVEN` is lowered to `CONFIRMED` when no run produced a result and the finding carries no live proof.
- **Upgrade parity**: a run counts only when the script reports the comparison itself; exit code 0 alone is not enough. An extension the PR adds is named as skipped.
- **Extension gates**: a detected extension without a usable `info.xml` in the head, or without mountable head files, is named under *Not verified*.
- **Taint delta**: an issue that turns from `INFO` into `ERROR` is new, the other direction is not; paths with spaces and issues written to stderr are read.
- **Browser A/B**: a run that leaves no report cannot show that the extension was enabled and is reported as failed setup. Public forms of an extension are probed anonymously too.
- **Proof of fix**: changed test files beyond the first five are named under *Not verified*.
- **Verification matrix**: an extension's version matrix is its own row, `Version Matrix`; it was reported as Base-Test Regression. Exit codes of a proof run that errored no longer count as proof. A tautological test stays an issue in the standards table of a review that is otherwise ready.
- **Triage**: a skip reason is honoured for a docs-only PR only; on a code PR the specialists run. A review whose lenses are all disabled says under *Not verified* that the code was not reviewed.
- **Findings**: two findings of the same specialist on overlapping lines are both kept; they were merged as duplicates.
- **Watcher**: thread replies count against `maxDailyUsd`. In `notifications` mode a failed mention with attempts left is fetched again; the cursor used to move past it.
- **GitHub limits**: a review with several oversized sections and a long thread reply are cut to fit.
- **Workflows**: unchecking `ab_enabled` on a manual watcher run disables A/B; an inline comment with review flags starts a review in the reusable workflow, as it does in the watcher.
- **Watcher**: a review that fails midway counts the cost of its finished stages against `maxDailyUsd`.
- **Merge confidence**: capped at 4 whenever neither proof of fix nor base-test regression ran a test; a skipped or missing row escaped the cap.
- **A/B results**: a report that lists no test is no result. A run where only the PR side wrote results is not a proof of fix; it was reported as passed.
- **Proof of fix**: a test file with a new and a changed existing test runs both; a change in a helper runs the whole file.
- **Taint delta**: an unchanged blocking issue that moved is not paired with an advisory one of the base.
- **Triage**: a docs-only skip also requires that every changed file is documentation.
- **Findings**: a finding repeated by the same specialist under the same title is one finding.
- **Demo**: script errors of the recording are read; the row passed without looking. Errors the base recording shows too do not count.
- **Budget**: `review.maxBudgetUsd` together with a `codex-cli` or `opencode-cli` model is rejected, since those runs report no usage and were silently uncapped.
- **Live probe**: two responses differ when their bodies differ anywhere, not only in the first 1500 characters.
- **A/B clean-up**: worktrees and the work directory are removed when the run fails midway or only one worktree could be created.
- **CI status**: up to 100 commit statuses are read; the default page held 30.
- **Verifier**: a candidate is rejected as disproved only on a fact read or run in the review; recalled knowledge about unreadable code yields a question.
- **Example config**: `civireview.example.yaml` loads as it is; the empty `models:` block was rejected.
- **Extension gates**: taint and lifecycle run from the extension's directory. Started from the web root, lifecycle stopped at its precondition and was reported as a failed lifecycle, and taint scanned the whole instance until it timed out. A gate that does not reach its check is now listed as not verified and never becomes a finding.
- **Taint delta**: only issue lines of the analysis are read. Timing and type-coverage lines, which differ between any two runs, and the trace lines of an issue were reported as new findings; an existing issue moved to another line was reported as new. A run that fails without an issue is listed as not verified.
- **Extension gates**: each gate runs in an instance of its own name, and an instance left behind by a gate that timed out is removed. Before, one timeout made every later gate refuse to start. A failed analysis on the base, more bundled extensions than the gates cover, an extension that cannot be enabled for the browser probe and a PR mounted as whole directories are reported under *Not verified*.
- **Schema gate**: the former call of a non-existent `ck schema` command, whose usage error was reported as a schema failure, is replaced by upgrade parity.
- **Surface diff**: a diff that touches `setCheckPermissions(...)` is flagged as a permission-check change; the marker only matched the lower-case array key before.
- **Budget**: `review.maxBudgetUsd` is enforced. The review stops before the next specialist or verifier call once its estimated cost reaches the cap; before, the key was accepted and ignored.
- **Verifier coverage**: every candidate finding gets a verdict. The verifier is asked again, up to 3 times, for candidates it returned no verdict for; a verdict for an unknown id does not count. If one is still missing, the review fails instead of dropping the candidate silently.

## [0.3.3] - 2026-11-23

### Fixed
- **Watcher**: a mention whose processing fails (e.g. publishing returns 403 after the models ran) counts against `maxReviewsPerHour`/`maxDailyUsd`, no longer aborts the pass, and is given up after 3 attempts. `watch --once` exits non-zero when a mention failed.
- **Watcher state**: `seen.json` is written atomically, and an unreadable file is an error instead of an empty state that re-processes every old mention.
- **`@civireview` parser**: apostrophes in the question (`doesn't`) no longer swallow the flags that follow.
- **Suggestions**: no `suggestion` block when the finding's lines were snapped, shortened or collapsed, since applying it would replace the wrong lines.
- **Evidence**: all PR comments, review comments and reviews are fetched (previously only the first 100, dropping the newest). The "already reviewed" marker is only read from the last line of a comment, so a quote-reply or marker text in prose no longer suppresses a review, and Windows line endings are accepted.
- **Dirty checkout**: when the checked-out HEAD equals the PR head but has uncommitted changes to tracked files, the review reads a clean detached worktree instead of those edits.
- **Model CLIs**: `claude`, `codex` and `opencode` runs are killed after `review.stageTimeoutMs` instead of hanging the pass; `OPENCODE_BIN` overrides the binary like `CLAUDE_BIN`/`CODEX_BIN`.
- **MCP**: an unreachable `civicrm-knowledge` or stdio MCP server logs a warning before the stage continues without its tools.
- **API runner**: a model answer wrapped in prose or a code fence is recovered instead of failing the stage, and unparseable answers report stage, model and finish reason.
- **Merge confidence**: the rationale names the strictest cap first, so a red CI is no longer hidden behind weaker findings when it decides the score.
- **Image selection**: an unquoted `policy.civicrm: 6.10` in `civikitchen.yaml` is read as `6.10`, not `6.1`.
- **CI**: inline thread replies run in their own concurrency group per comment, so a reply no longer cancels a running full review of the same PR, nor another reply.
- **Inline cap**: findings beyond `maxInlineComments` are moved to the summary instead of being dropped.
- **Repo tools**: `read_file` can no longer read `.git/` (remote URLs may carry credentials); `grep_repo` reports an invalid pattern instead of an empty result.
- **Publishing**: a refused `REQUEST_CHANGES`/`APPROVE` is retried as `COMMENT` before inline comments are folded into the summary; review and comment bodies are kept below GitHub's size limit; proof output with backticks no longer breaks the markdown.
- **Triage**: no active lens without a skip reason is an error, and a PR whose selected lenses are all disabled by config says so instead of reporting a plain READY.

## [0.3.2] - 2026-11-23

### Changed
- **`review.mentionUsers` option (default `false`) — never ping PR commenters by default**: Reviewer usernames in `Reviewer Thread`, `Action Items`, `Reviewer Questions & Thread Resolution`, and any LLM prose (`summaryBody` and `inlineComments`) now render in backticks (`` `username` ``) by default via `sanitizeGitHubMentions` (while preserving `@param`/`@return`/`@todo` code annotations) so posted reviews never send unsolicited GitHub mention notifications unless `review.mentionUsers: true` is explicitly configured.

## [0.3.1] - 2026-11-23

### Fixed
- **Deduplicated `Action Items` between inline findings and `[OPEN REVIEWER FEEDBACK]`**: When an open `threadResolutions` entry refers to the same file already covered by a surviving `CONFIRMED`/`PROVEN` finding in `Action Items`, the redundant `[OPEN REVIEWER FEEDBACK]` checklist item is omitted (while preserving the full entry in the `Reviewer Questions & Thread Resolution` table).

## [0.3.0] - 2026-11-23

### Added
- **First-class `Reviewer Thread` check & `threadResolutions` tracking**: Stage 2 Verifier now audits every substantive question or change request raised by human reviewers in `pr_comments` (`addressed`, `answered`, or `open`):
  - Adds a **`Reviewer Thread`** row to the `Empirical Verification Matrix` (`✅ PASS | All N reviewer question/request(s) addressed or answered.` or `⚠️ WARN | M open question/request(s) (@reviewer) · K addressed/answered`).
  - Emits a top-level **`[OPEN REVIEWER FEEDBACK]`** Action Item for each unaddressed human reviewer question/request.
  - Deterministically upgrades the verdict from `READY` to **`QUESTIONS_ONLY`** and caps merge confidence at **`4/5`** whenever any human reviewer question/request is still open.
  - Renders a `<details><summary>Reviewer Questions & Thread Resolution (...)</summary>` breakdown table in Zone 2.

## [0.2.9] - 2026-11-23

### Changed
- **Consistent 2-zone review layout**:
  - **Zone 1 (Top — always visible, actionable)**: Header + alpha notice + Summary + Merge Confidence, `Action Items` (with 220-char word-boundary hints), full `Findings (Out-of-Diff / Summary)` rendered right below Action Items (no longer buried at the bottom below reference tables), `Empirical Verification Matrix`, and `Related Open PRs & Issues`.
  - **Zone 2 (Bottom — all reference details consistently in collapsed `<details>` blocks)**: `Detailed Walkthrough (N notes)`, `CiviCRM Core Standards (N checks — M ISSUE | all PASS/N/A)`, `Ecosystem Blast Radius (N items)`, `Standalone Browser A/B (N route(s), 0 regressions)`, and `Lower-Confidence Notes`.
- **Unaddressed human reviewer requests preserved as active findings**: Updated `EVIDENCE_DISCIPLINE_RULES` and the Stage 2 Verifier prompt so concrete code/design change requests from human reviewers in `pr_comments` that are still unaddressed in `headSha` (even when the author replied *"I will look into it"*) are preserved as `CONFIRMED` (`confidence >= threshold`) rather than rejected as "already acknowledged".
- **Stage 2 `reconciledBlastRadius`**: Stage 2 Verifier now reconciles Stage 1 `blastRadius` rows so disproved Stage 1 claims cannot leak into `Ecosystem Blast Radius`.
- **Suppressed duplicate `No added/modified PHPUnit tests` note on E2E-only PRs**: When `skippedE2eTests.length > 0`, `notVerified` no longer appends a redundant `No added/modified PHPUnit tests in PR` bullet.

## [0.2.8] - 2026-11-23

### Fixed
- **`git merge-tree` conflict filtering against older PRs**: Removed forced `--merge-base=<baseSha>` and filtered `git merge-tree` conflicts to `overlappingFiles` (files modified by *both* PRs) so base-branch history drift against an older open PR no longer triggers false merge conflicts in files the other PR never touched.
- **`Base-Test Regression` summary when pre-existing failures occur on both A and B**: Reported `${passedBoth.length} test(s) passed on A and B (${bothFail.length} pre-existing failure(s) on both)` instead of falling back to `ck ab (junit) exited with 0`.

## [0.2.7] - 2026-11-23

### Changed
- **Upfront AI-assisted alpha disclosure & feedback link**: Added a clear alpha notice right below the review title explaining that `civireview` is an experimental AI-assisted tool under active development, with a direct link to open an issue for feedback or false positives, plus an alpha feedback link in the footer.
- **Documentation**: Documented the 1–5 Merge Confidence Scale in `README.md`.

## [0.2.6] - 2026-11-23

### Added
- **Deterministic `git merge-tree` conflict check for related open PRs**: When overlapping open PRs share the same `baseBranch`, `collectRelatedOpenPrs` now fetches their head refs and runs read-only `git merge-tree --write-tree --merge-base=<baseSha> <headSha> <otherRef>` to distinguish real textual merge conflicts (`CONFLICTS` + exact conflicting filenames) from same-file PRs that merge cleanly (`CLEAN`, automatically downgraded from `conflicts` to `related` so no bogus `[CONFLICTS]` Action Item is emitted).

### Fixed
- **Exact filtered-findings count & word-boundary Action Item truncation**: Subtracted `uncertainFindings.length` (already shown in the collapsed `Lower-Confidence Notes` `<details>` block) from the `_Note: N ... filtered out_` footer count, and updated `truncateOneLine` to break on word boundaries instead of cutting mid-word.

## [0.2.5] - 2026-11-23

### Added
- **Fast git-delta staleness overlay for `civicrm-core` A/B runs**: Before running `ck ab` on `civicrm-core`, `civireview` now inspects the Docker image's `.Created` timestamp (or uses a 36-hour fallback window on fresh CI runners), queries `git log --since=... --name-only <baseSha>`, and bind-mounts up to 50 recently-merged base files from `worktreeA` into both A and B (skipping `DAO/` and PR-modified paths). PRs depending on classes/methods merged after the last nightly image build now run cleanly without waiting for a full Docker image rebuild.

## [0.2.4] - 2026-11-23

### Fixed
- **Pre-flight CiviKitchen Docker image tag resolution & fallback**: Before launching `ck ab`, `civireview` now probes `docker image inspect` / `docker manifest inspect` for the preferred tag and falls back cleanly (`standalone-X.Y` → `standalone-beta` → `standalone-master` → `standalone-latest` → `standalone`) when a newly-cut release branch (e.g. `6.21`) does not yet have a published GHCR image. Deterministic missing-image errors (`failed to resolve reference`, `manifest unknown`, `: not found`, `No such image`) are no longer retried.
- **Verifier–Gate confidence alignment & verdict telemetry**: Passed `confidenceThreshold` into the Verifier prompt, aligned `CONFIRMED` calibration to `${threshold}-95` so verified defects are not silently dropped at 75–79 while cited as `CONFIRMED:` in `reconciledWalkthrough`, added `[stage] verifier verdicts:` breakdown logging in `pipeline.ts`, and displayed the filtered-candidates note in `formatter.ts` even when 0 findings survive.
- **External cron `pipefail` + `grep -q` guard (`scripts/external-cron-trigger.sh`)**: Replaced `curl ... | grep -qE` under `set -euo pipefail` (which caused `SIGPIPE` on `curl` and dispatched duplicate cancelled runs on bash 4.2) with file-backed Python JSON inspection of active workflow runs.
- **Collapsed `Lower-Confidence Notes` `<details>` section**: Non-`REJECTED` findings scoring 50%–79% (below the 80% inline posting gate) are now preserved in a collapsed-by-default `<details>` block so reviewers can optionally inspect borderline observations without adding inline noise or affecting the verdict/score (`REJECTED` false positives remain fully hidden).
- **Deduplicated `Ecosystem Blast Radius` rows**: Merged blast-radius entries per normalized `(repo, path)`, keeping the richest impact description.

## [0.2.3] - 2026-11-23

### Added
- **Mandatory Stage 2 Verifier audit & walkthrough reconciliation in `deep` mode**: Even when Stage 1 specialists report 0 candidate findings, `deep` mode now runs Stage 2 (Opus Verifier) to perform an independent adversarial audit, emit `followUpLeads` if Stage 1 missed a concrete defect, and return `reconciledWalkthrough` bullets resolving early Stage 0 `NEEDS_QUESTION` guesses against verified code.
- **Step and tool-call count telemetry (`steps=X/Y tools=Z`)**: `[stage]` telemetry logs and `tokenUsage.byStage` now record exact AI SDK step count and tool-call count per stage.
- **External 1-minute cron poller script (`scripts/external-cron-trigger.sh`)**: Lightweight external cron trigger that polls `@civireview` notifications or public PR comments every minute with zero idle GitHub Actions runs.

### Changed
- **Expanded `deep` mode stage budgets and efforts**:
  - `deep`: `maxSteps: 35`, `triageMaxSteps: 10`, `maxOutputTokens: 16,384`, `stageTimeoutMs: 360s`, with Triage, **all** active Specialists (`correctness`, `security`, `tests`, `ui`), and Verifier running at `effort: high`.
  - `balanced`: `maxSteps: 18`, `triageMaxSteps: 6`, `maxOutputTokens: 12,288`, `stageTimeoutMs: 240s`.
  - `fast`: `maxSteps: 12`, `triageMaxSteps: 4`, `maxOutputTokens: 8,192`, `stageTimeoutMs: 180s`.
- **Hardened `ck ab` multi-target execution, retry, and diagnostic tail logging**:
  - Wrapped multi-target container test runs with a 120s per-target `timeout` so a table-lock hang on unfixed Base A fails cleanly in 120s instead of killing the outer `ck ab` runner at 600s (`exit 143`).
  - Added automatic 1-time retry on transient non-timeout `ck ab` runner failures and replaced first-line Docker Compose progress logging (`Network ... Creating`) with a stripped 10-line diagnostic tail + duration and timeout flag.

## [0.2.2] - 2026-11-23

### Added
- **Single-switch review depth profile (`--depth fast|balanced|deep`, `review.depth`, `vars.CIVIREVIEW_DEPTH`, default `deep`)**:
  - `deep` (new default): `maxSteps: 25`, `maxFollowUpRounds: 2`, `stageTimeoutMs: 300s`, Triage `medium`, `correctness`/`security` specialists `high`, Verifier `high`.
  - `balanced`: `maxSteps: 15`, `maxFollowUpRounds: 1`, `stageTimeoutMs: 240s`, Triage `low`, specialists `medium`, Verifier scales `medium` → `high`.
  - `fast`: `maxSteps: 12`, `maxFollowUpRounds: 0`, `stageTimeoutMs: 180s`, Triage `low`, specialists `low`, Verifier `medium`.

## [0.2.1] - 2026-11-23

### Fixed
- **Ignored same-author multi-branch backport PRs in Related PR discovery**: Open PRs targeting a different base branch (e.g. `6.20` vs `6.21` vs `master` release-branch backports by the same author) are no longer flagged as `duplicate` or `conflicts` or turned into bogus `[DUPLICATE]` Action Items.
- **Fixed both-non-zero `exit-status` A/B runs (`A=2, B=2`)**: Marked non-zero exit-status runs on both sides as `ERROR` → `NOT_VERIFIED` instead of `PASS`, and removed internal `ck ab mount` wording from `Not Verified` notes.

## [0.2.0] - 2026-11-23

### Added
- **Wait-for-CI gate (`--wait-for-ci` / `watch.waitForCi`, enabled by default in `watch-core.yml`)**: Zero-Docker pre-flight check defers full PR reviews while Jenkins/CI commit statuses on the head SHA are still `pending` (up to `--wait-for-ci-max-minutes`, default `90`, bypassed by `--full`), preserving notification cursors so the next poll reviews the PR once CI finishes.
- **Native Duderino → Jenkins `/testReport/api/json` + `CiviCRM-Style` CI evidence & flaky-CI assessment**: Parses failing jobs from `test.civicrm.org/duderino/batch/.../tasks?filter=failed`, reads public `CiviCRM-Style` bad-style files, fetches exact failed test names + stack traces when `CIVICRM_JENKINS_USER` + `CIVICRM_JENKINS_TOKEN` are configured (wired in `watch-core.yml`), and lets Stage 0 Triage distinguish PR-related CI failures from unrelated flaky CI runs.
- **Interactive Action Items (`- [ ] ...`) checklist in PR reviews**: Replaces static bullet lists with checkable GitHub task items for verified findings (with concise fix hints), failing empirical checks, and conflicting/duplicate open PRs (omitted on clean PRs).
- **Related Open PRs & Possible GitLab Issues discovery (fixes #1)**: Deterministically pre-filters open PRs (by overlapping files, shared issue refs, and component/title keywords) and searches open `lab.civicrm.org` `dev/*` issues in parallel with Layer 1 A/B runs; Stage 0 Triage classifies grounded candidates as `duplicate`, `conflicts`, or `related` with calibrated confidence (`>= 60%`) and renders a compact `### Related Open PRs & Issues` table when matches are found.
- **Bounded Verifier follow-up loop (`review.maxFollowUpRounds`, `0`–`2`, default `1`)**: The Stage 2 Verifier can now emit up to 2 targeted `followUpLeads` when it uncovers an uninvestigated adjacent defect, broken caller/hook contract, or edge case; each lead runs a focused follow-up specialist against the warm shared KV cache and is verified by a follow-up Verifier pass.
- **Per-stage and total telemetry logging**: Logs `[stage]` and `[telemetry]` lines with model, reasoning effort, duration, uncached input, `cache_write`, `cache_read` (with hit %), output tokens, and estimated USD cost for every pipeline stage.
- **Code quality tooling (`oxlint` + `oxfmt`)**: Added `.oxlintrc.json` (enforcing `max-lines: 1000` across all `bin/`, `src/`, and `test/` files), `.oxfmtrc.json`, `lint` / `format` / `format:check` scripts, and CI gates in `.github/workflows/ci.yml`.
- **Dynamic per-stage reasoning effort (`auto`, `low`, `medium`, `high`, `xhigh`, `max`)**: Automatically scales effort by stage and PR risk (Triage `low`, Specialists `medium`, Verifier `medium`/`high`), with PR comment `--effort` capped at `high` and `--lock-models` to prevent model overrides from comments.
- **Claude 5.5 presets and pricing**: Added `claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5`, and `claude-fable-5-2` pricing and defaulted `watch-core.yml` to `sonnet-opus`.
- **CiviReview branding**: Added `assets/logo.png` and updated `README.md`.

### Changed
- **Switched Stage 0 Triage to `claude-sonnet-5-5` in `sonnet` and `sonnet-opus` presets**: Warms the Sonnet KV cache before Stage 1 specialists start, improves TL;DR summaries and related PR/issue classification, and avoids `security-sensitive` over-classification.
- **Improved prompt caching across Stage 1 specialists**: Placed `sharedPrefix` ahead of lens-specific `systemPrompt` in Anthropic `instructions` and switched Stage 1 specialists to sequential execution so specialist #1 writes the KV cache once and specialists #2..N reuse it via warm `cache_read` hits.
- **Enabled top-level Anthropic automatic prompt caching**: Added top-level `providerOptions.anthropic.cacheControl: { type: 'ephemeral' }` so multi-turn tool-call loops reuse cached history on every step.
- **Cleaner `civicrm-core` review formatting**: Replaced verbose `CiviKitchen A/B Proof-of-Fix` / `standalone-master vs standalone-master` jargon with plain `A/B Proof-of-Fix` and `failed on base, passed on PR`, deduplicated `Summary` vs. `Merge Confidence`, and compacted the footer to a single line.
- **Modularized codebase under 1,000 LOC per file**: Split `civikitchen-ab.ts`, `pipeline.ts`, `watcher.ts`, `pipeline.test.ts`, and `watcher.test.ts` into cohesive modules under `src/evidence/ab/`, `src/engine/`, `src/github/`, and `test/`.
- **Tuned review prompts**: Tightened `prKind: security-sensitive` in triage and added DDL/schema atomicity, hook/JS data-shape contract checks, and unresolved maintainer comment checks to the correctness specialist.

### Fixed
- **Eliminated remaining internal A/B test runner errors (`exit 2`)**: Handled `AbCommand` `only B wrote JUnit` (new class/method proof-of-fix) as `PASS`, `holds no test case` / `same mounts` as `SKIPPED`, bounded broad directory regression targets to up to 3 headless `*Test.php` files, mapped `Base-Test Regression` runner `ERROR`s to `NOT_VERIFIED` instead of `WARN`, and logged exact `ck ab` stderr lines on runner errors.
- **Fixed `ck ab` exit 2 on test-only `civicrm-core` PRs and replaced opaque error text**: Test-only PRs (0 production files changed, e.g. `#38219`) now mount base A's test with `--mount-a` and PR B's test with `--mount-b` instead of identical `--mount` arguments (which triggered `same mounts; nothing to compare`), and any internal A/B runner error is reported in plain English as `Internal A/B test runner error — not a PR failure`.
- **Prevented false `NEEDS_CHANGES` on `ck ab` runner errors and NFC/refactor PRs**: Marks `proof-of-fix` runner `ERROR`s as `NOT_VERIFIED` instead of `FAIL`, upgrades passed-both `A/B Proof-of-Fix` checks to `PASS` on `core-ref-nfc` PRs, and clarifies that `ext/*` inside `civicrm/civicrm-core` is not a standalone `extension-pr`.
- **Never report `READY` when empirical checks fail**: `computeFinalVerdict` now upgrades `READY` to `NEEDS_CHANGES` whenever `CI / Jenkins`, `A/B Proof-of-Fix`, `Base-Test Regression`, `Browser A/B (Standalone)`, or `Static / Taint Delta` fails.
- **Eliminated false `Base-Test Regression` failures on PR-modified tests**: `deriveRegressionTargets` excludes test files modified in the PR diff and runs unmodified sibling tests instead.
- **Excluded `tests/phpunit/E2E/` Mink tests from headless PHPUnit proof-of-fix**: Prevents Selenium-dependent E2E tests from failing on both base and PR in headless PHPUnit runs.
- **Prevented dropped mentions when notifications were viewed in browser**: Notification polling now queries `all: true` with a `since` window and relies on review markers + seen-state for deduplication.
- **Prevented `NoOutputGeneratedError` on max-step tool loops**: Forces `toolChoice: 'none'` on the final AI SDK step so structured output is always emitted.
- **Authorized private `civicrm` org members and core contributors**: Added `--allow-associations OWNER,MEMBER,COLLABORATOR,CONTRIBUTOR` to `watch-core.yml`.

### Removed
- **Removed `AGENTS.md` disclosure boilerplate and extension-only clutter on `civicrm-core` PRs**: Omitted `Demo | SKIPPED`, unexecuted `Static / Taint Delta`, skipped `Browser A/B` / `Base-Test Regression` rows, redundant `Images:` metadata, and verbose per-stage model lists from posted core PR reviews.

## [0.1.0] - 2026-11-22

### Added
- Initial release of `civireview`: CiviCRM-native multi-model AI pull request reviewer with Layer 1 CiviKitchen A/B Proof-of-Fix, live surface diffing, Standalone Browser A/B screenshots & a11y checks, `civicrm-knowledge` MCP integration, GitHub Actions watcher (`watch-core.yml`), and inline thread replies.

[Unreleased]: https://github.com/civico-de/civireview/compare/v0.2.2...HEAD
[0.2.2]: https://github.com/civico-de/civireview/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/civico-de/civireview/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/civico-de/civireview/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/civico-de/civireview/releases/tag/v0.1.0
