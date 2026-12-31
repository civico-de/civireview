# Running civireview

Three ways to start a review, plus the stage subcommands for custom pipelines.

## GitHub workflow

For a repository you control, call the reusable workflow
[`.github/workflows/pr-review.yml`](../.github/workflows/pr-review.yml):

```yaml
name: CiviReview
on:
  issue_comment:
    types: [created]
  pull_request_review_comment:
    types: [created]

permissions: {}

jobs:
  civireview:
    if: >
      github.event.issue.pull_request != null ||
      github.event_name == 'pull_request_review_comment'
    uses: civico-de/civireview/.github/workflows/pr-review.yml@main
    with:
      preset: sonnet
      civireview_repository: civico-de/civireview
    secrets:
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

The workflow runs four jobs with separate permissions (authorize, evidence, review,
publish); [security.md](security.md) explains the split. Who may trigger a review:
users with write access to the repository, plus `allowed_users` and members of
`allowed_orgs`. The workflow file documents all inputs.

A private repository may add `runs_on` (a self-hosted runner label) and `mcp_team_url`
with the secret `CIVICRM_KNOWLEDGE_MCP_TOKEN`; both are ignored for public
repositories. A public repository may set the secret `CIVICRM_MCP_GUEST_TOKEN`, a guest
token of the knowledge server: it reads only the public index, as anonymous access does,
but the server's call log then counts the reviews as their own caller.

## Comment flags

A comment on a PR that starts a review may carry flags. Open, closed and merged PRs
all work.

| Comment | Effect |
| --- | --- |
| `@civireview` | review the changes since the last civireview review of this PR |
| `@civireview full` | review the whole PR (`--full` also works) |
| `@civireview <instructions>` | review the whole PR with custom focus instructions (also `--prompt` on the CLI) |
| `@civireview --page civicrm/admin/extensions` | probe this route in the browser A/B; repeatable |
| `@civireview --include browser,ui` | run only these checks and lenses |
| `@civireview --exclude tests,lifecycle` | skip these checks and lenses |
| `@civireview --no-browser`, `--no-ab` | skip the browser A/B, or all instance checks |
| `@civireview --demo` | also record a demo run |
| `@civireview --preset cross-model` | use another model preset |
| `@civireview --model <provider:model>`, `--verifier <provider:model>` | override the specialist or verifier model |
| `@civireview --effort high` | fix the reasoning effort; from a comment only `auto`, `low`, `medium`, `high` are accepted |

Check keys and lens names are listed in [configuration.md](configuration.md).

Inside the thread of an inline review comment, `@civireview <question>` produces an
answer in that thread instead of a new review.

## Local CLI

```bash
# Whole pipeline; --dry-run prints the review instead of posting it
bun run bin/civireview.ts pr 12345 --repo civicrm/civicrm-core --dry-run

# Models through a local CLI subscription instead of an API key
bun run bin/civireview.ts pr 12345 --repo civicrm/civicrm-core --preset subscription

# Additionally give the models a browser on the kept A/B instances
bun run bin/civireview.ts pr 12345 --repo civicrm/civicrm-core --interactive-browser

# Review a local branch against its base without GitHub
bun run bin/civireview.ts local --base master --preset local-gpu
```

Run it from a checkout of the repository under review or pass `--cwd`. The A/B checks
need Docker and CiviKitchen (`CIVIKITCHEN_PATH`). civireview creates its worktrees
under the home directory so that container runtimes that share only the home directory
can mount them.

## Stage subcommands

Each layer runs on its own and exchanges files with the next:

```bash
civireview evidence --repo owner/name --pr 123 --out ./evidence
civireview review   --evidence ./evidence --out ./review.json --preset cross-model
civireview publish  --review ./review.json --evidence ./evidence
civireview reply    --repo owner/name --pr 123 --comment-id 456 --evidence ./evidence --question "Why?"
```

Flags of the single stages:

| Flag | Stage | Effect |
| --- | --- | --- |
| `--head-sha <sha>`, `--base-sha <sha>` | `evidence` | fail when the PR's head or base is no longer this commit, so a job reviews the commit it was authorised for |
| `--out <file>` | `reply` | also write the answer as JSON |
| `--reply <file>` with `--comment-id <id>` | `publish` | post that saved answer into the thread; credentials for the models are not needed |
| `--dry-run` | `publish`, `reply` | print what would be posted |
| `--body-env <VAR>`, `--trigger <text>` | `parse-command` | read a comment body from the environment variable (default `COMMENT_BODY`) and print the mention and its flags as JSON, without passing the body through a shell |
| `--base <ref>` | `local` | the branch to compare against |

`evidence` needs no model credentials and is the way to see what civireview would
measure for a PR: the profile, the probed routes, the gate results and the *Not
verified* list are all in `evidence.json`.

## Live-instance eval

`bun run eval` checks that the review stages can use the kept A/B instances
(`live-prove`). It needs `CIVIKITCHEN_PATH` and Docker, and works under
`~/.cache/civireview-eval` (`--work <dir>`).

- Without flags it starts two kept Standalone stacks (`--image-a`, `--image-b`; two
  different images, since `ck ab` refuses identical sides) and calls the live tool
  directly: a `cv api4` write, `Job.send_reminder`, a command past its timeout, and an
  HTTP GET on both sides. No model, no cost.
- `--with-model` also replays civicrm/civicrm-core#38258 as a `--dry-run` review
  with `--preset` (default `sonnet-opus`, `ANTHROPIC_API_KEY`, about $1;
  `subscription` runs the same models through a logged-in `claude` CLI). It reads the
  PR from GitHub and posts nothing. The PR fixes scheduled reminders. The
  run passes when a stage, through `live_probe_ab` and with exit 0 on both stacks,
  created a reminder (`ActionSchedule.create` or `.save`) and then, in the same stage,
  made a further successful call on both stacks: the reminder job or a direct call of the
  changed code. How often `Job.send_reminder` ran is printed, not required. The
  review's worktrees and stacks live under the work directory and are removed even when
  the review is killed. The points
  still marked *Not verified* are printed for reading.

The script exits non-zero when a check fails and stops the stacks it started.
Each stage's tool calls, with input and result shortened to 300 characters, are in
`review.json` under `tokenUsage.byStage[].toolUses` and counted per tool in the
`[stage]` log line. Beside them, `stepUsage` lists the cache and output tokens of each
request, `promptChars` the size of the three prompt parts and `toolUses[].outputChars` the
full size of each tool result. `first_step=read …/write …` in the log line is the first
request: a read there means the stage reused the cached prefix of the stage before it.

## Mention watcher

The core watcher waits for the `CiviCRM-PR` status and completed GitHub checks.
For a failed run it compares the failing checks and available test reports with the PR diff.
For a likely intermittent core failure with complete evidence, the watcher uses
the signed Retry action on each failed Duderino task, once per PR head.
Otherwise it posts a short assessment. The full review waits for green CI.
Set the Actions secrets `CIVICRM_JENKINS_USER` and `CIVICRM_JENKINS_TOKEN` to a
Jenkins username and personal API token with read access to the test jobs and reports.

For a repository where you cannot install a workflow (an upstream project), `civireview
watch` polls for `@civireview` mentions and runs the pipeline for each.

```bash
bun run bin/civireview.ts watch \
  --mode search \
  --repos civicrm/civicrm-core \
  --allow-orgs civicrm \
  --max-per-hour 10 \
  --max-daily-usd 15 \
  --max-age-minutes 1440
```

| Option | Purpose |
| --- | --- |
| `--mode search` | find mentions through the search API and, with `--max-age-minutes`, the repository's comment lists; works with any token |
| `--mode notifications` | read the notifications of a dedicated bot account; an idle poll costs no rate limit |
| `--allow`, `--allow-orgs`, `--allow-associations` | who may trigger; at least one is required |
| `--max-per-hour`, `--max-daily-usd` | budget; mentions beyond it are deferred, not dropped |
| `--max-age-minutes` | ignore older mentions, so a first start does not replay history |
| `--lock-models` | ignore model and preset flags from comments |
| `--wait-for-ci` | require green CI on the PR head, including for `--full` |
| `--open-only` | in `search` mode leave out closed and merged PRs; they are included by default |
| `--trigger` | the mention to react to (default `@civireview`) |
| `--bot-login` | the login the reviews are posted as; only its comments count as review markers |
| `--interval` | seconds between two polls (default 60) |
| `--check-only` | print pending mentions as JSON without reviewing; in `notifications` mode with `notifications`, the pull requests notified per reason and whether the poll came back unchanged (304) |
| `--once` | one poll pass instead of a loop |

The watcher keeps processed comment ids and the budget records in a state file
(`--state`, default `.civireview-state/seen.json`). A PR head that already carries a
review is skipped unless the mention says `--full`. A mention whose processing fails
counts against the budget and is given up after three attempts, or at once when it
reached its cost limit. The bot then comments once on the PR that the request was not
completed. A failed CI triage gets no comment, because its review stays queued.

To process a mention again without a new comment, run the poll once with
`--retry owner/repo#commentId`; on GitHub Actions, dispatch *Watch CiviCRM Core PRs*
with `retry` set and `dry_run` off. A given-up or already reviewed mention returns to
the queue and runs as with `--full`, so a posted review of the same head does not stop
it; a mention waiting for green CI gets its recorded CI triage once more, and a queued
mention without one is simply tried again. Either way it has three new attempts. A CI
assessment the bot already posted is not repeated: that takes `@civireview retriage`.

When the proof of fix or the base-test regression gets no test result from either side
(no JUnit report and a non-zero exit on both, or a report without a single test case),
the harness broke, not the PR: side A runs the unchanged base.
The same holds in the watcher when no Docker daemon answers after three tries.
The review then stops before any model runs, nothing is posted, and the mention counts
as a failed attempt, so the watch run turns red. When the third attempt gives up, the
bot leaves one short comment on the PR saying that no review follows and why. A PR
whose own test file stops PHPUnit on base and head alike is caught by the same rule;
look at the run and mention civireview again once the harness or the PR is fixed.

Limits of a standalone watcher process:

- `--max-daily-usd` is checked before a review starts, so the day can end above it by
  the cost of the last review. `review.maxBudgetUsd` limits that amount to its own
  value plus one model call.
- Use one local watcher per state file. The Actions poll owns the shared queue and
  reservations. Each PR worker has its own state and concurrency group.
- A poll reads the 30 most recently updated PRs that mention the trigger (`search`) or
  50 notifications (`notifications`), and the first 500 comments of each kind per PR.
  A mention beyond these is not seen. GitHub's search index can miss a pull request for
  hours after its first mention, so with `--max-age-minutes` the `search` mode also reads
  the repository's newest comments of that period (up to 500 of each kind) and takes the
  pull requests named there.
- A PR counts as reviewed when a comment on it carries the review marker for the
  current head. Without `botLogin` in the config the author of that comment is not
  checked: anyone who can comment can make a plain mention skip, or move the start of
  an incremental review. Set `botLogin`; `--full` reviews everything regardless.

### Browser evidence

On public PRs, **View browser evidence** in the review links directly to the GitHub
Actions artifact after the upload succeeds. Sign in to GitHub to download it. The archive is retained for 30 days. It contains the PNG screenshots
and WebM recordings captured during that review, labelled by check and side.
UI specialist recordings include the steps leading up to a failure when
Playwright finishes writing the video.

For a local run, pass `--browser-media-dir <empty-directory>` to `civireview
pr`, `local`, or `evidence`. Standalone probe and interactive step videos
require a CiviKitchen version that supports the corresponding `--video` flag.

With `--out <dir>` every finished review is also saved as
`<dir>/<owner>-<repo>-<pr>-<comment id>/review.json`, before it is posted. The file
holds the whole review including the candidates the verifier rejected, which the
posted comment and the log only summarise. Beside it, `evidence.json` holds the
evidence the review was rendered from and `render.json` the options it was rendered
with (preset, inline-comment limit, mentions, trigger comment), so the review can be
rendered again in a newer layout. `civireview publish --review … --evidence …` reads
the first two and takes its options from the configuration and the command line.
For a public PR, linked issues of private repositories and confidential lab.civicrm.org
issues are never read, so none of their text reaches the evidence. The marker at the end of a posted review
carries `format=<n>`, the version of its layout, and `trigger_comment=<id>`, which names
the directory. Reviews of a private repository are not saved, so the directory can be
published.

`civireview rerender <dir>` renders such a directory in the current layout and prints
the result; with `--apply` it replaces the posted review's body and its inline
comments. It finds the posted review by head SHA and trigger comment and the inline
comments by path, line and side (several at one position by equal text, then in posting
order), and stops before writing anything when one of them does not match. A file
renamed since the review is recognised by the lines and heading of its comment. A review
collapsed under a later one is left alone. The update needs
the token of the account that posted the review, so for the watcher's reviews run
[`.github/workflows/rerender.yml`](../.github/workflows/rerender.yml) with the PR worker
run's id and the directory name; it prints the new body unless `apply` is ticked.

The scheduled [poll](../.github/workflows/watch-core.yml) starts when the repository
variable `CIVIREVIEW_WATCH_ENABLED` is `true`. It discovers mentions, checks CI
and reserves an hourly slot and a share of the daily budget before dispatch.
Pending CI stays on the queue until the next poll. Set `CIVIREVIEW_GITHUB_TOKEN`
to the bot account's token. The poll uses the workflow's built-in token to
dispatch workers in the same repository.

A [PR worker](../.github/workflows/watch-pr.yml) handles one mention and rechecks
its CI phase. Workers for different PRs can run concurrently. A full review
uploads `civireview-reviews-<worker run id>-<attempt>` for 90 days. The next
poll reconciles worker receipts with its shared budget. `CIVIREVIEW_REVIEW_BUDGET_USD`
defaults to 2 USD per review. Each triage reserves up to 0.10 USD. A model call
can finish above its estimate. If a completed worker has no receipt, the poll
counts the reservation against the budget. A manual
preview uses the same budget because it runs the models. Trigger previews and live
polls through the poll workflow on the default branch.

Set the repository variable `CIVIREVIEW_ALERT_ISSUE` to the number of an issue in the
workflow's repository to hear about lost reviews. The poll comments there, and reopens
the issue if needed, when a mention is given up or a worker ends without a receipt.
`CIVIREVIEW_ALERT_MENTION` names the login to mention, without `@`. A failed attempt that
is tried again and a provider replaced by its fallback do not alert. Every failed attempt
shows its stage and reason as an annotation on the worker run. In a public repository
the comments are public, like the run logs.

[`scripts/external-cron-trigger.sh`](../scripts/external-cron-trigger.sh)
dispatches the workflow from an external scheduler for faster pickup: every minute it
reads the repository's newest comments and starts the workflow when one on a pull request
carries the trigger. While idle it also resumes when a watcher run started elsewhere,
such as a `retry` dispatch, still reports waiting work. Its configuration is described
at the top of the script.
