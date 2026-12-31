# How a review is produced

This page follows one review from the trigger to the posted comment. The running
example is a PR against civicrm-core that adds a column and an admin form field to the
bundled extension `ext/oauth-client`; the profile is `core-extension`
(see [profiles.md](profiles.md)).

```text
trigger ─► evidence (no model) ─► review (models, no PR code) ─► publish (no model)
            evidence.json           review.json                    GitHub review
```

The three layers exchange files only. That is what allows the GitHub workflow to give
each layer a job of its own with different permissions ([security.md](security.md)).

## 1. Trigger

A review starts from `civireview pr`, from an `@civireview` comment handled by the
reusable workflow, or from the mention watcher ([running.md](running.md)). The comment is
parsed into flags; anything after the flags is treated as a question to the reviewer.

A PR that civireview has reviewed before carries a hidden marker with the reviewed head
commit. Without `--full`, only the changes since that commit are reviewed.

## 2. Evidence

`civireview evidence` collects everything that can be established without a model and
writes it to `evidence.json`. Nothing in this layer is an opinion.

### 2.1 PR context

- PR metadata, the unified diff, all comments, review comments and reviews.
- Issues the PR links to, plus open PRs and issues that touch the same files or topic
  (candidates only; the review stage decides whether they are related).
- Commit statuses. For civicrm-core the Jenkins result is read down to the names of the
  failed tests.
- GitHub's merge of the PR into its base branch (`refs/pull/N/merge`). The review reads
  the code as it will be after merging, including base-branch changes newer than the PR's
  own base, and A/B runs on that merge (2.4). For a PR with conflicts, or a merge GitHub
  has not recomputed for the current head, the review reads the head and *Not verified*
  says why. The diff, the findings and the inline comments stay on the PR's own changes.

The diff is filtered before anything else looks at it: generated and vendored files are
dropped and listed as noise, `review.paths` globs are applied, and a diff larger than
`review.maxDiffBytes` is truncated with a "Diff truncated" entry under *Not verified*.

### 2.2 Profile

The checkout decides the repository kind (`xml/version.xml` plus `CRM/` is core,
`info.xml` or `civikitchen.yaml` is an extension). For core, every changed path under
`ext/` is mapped to the nearest directory that has an `info.xml`; if there is one, the
profile becomes `core-extension`. In the example all changed files sit under
`ext/oauth-client`, so the extension gates below apply to it.

### 2.3 Static surface diff

From the diff alone civireview derives which parts of the CiviCRM surface the PR
touches: APIv4 entities and actions, permissions, menu routes, Afform files, managed
entities, schema definitions, upgrade steps, settings. This list drives which checks
run and which instance routes are probed, and it is handed to the models.

### 2.4 The A/B instances

civireview creates two detached git worktrees, `A` at the base commit and `B` at the
head commit, and starts a CiviCRM Standalone instance for each from the same CiviKitchen
image. The image is chosen from the base branch (core) or the extension's CiviCRM floor
(extension). A core PR whose branch image is not published gets no A/B run, and the
review says so under *Not verified*. An extension may run on the newest stable image
instead of its floor; the review names the substitution.

How the code gets into the instance depends on the profile: for core, the changed files
are bind-mounted over the image's core tree, one by one for a small PR and as whole
directories otherwise; for an extension repository the whole worktree is mounted as an
extension. Files of a bundled extension with build output (composer downloads, compiled
assets) are always mounted one by one, so the image's output stays visible; a file the PR
deletes or renames there stays on B, and the review names it. The image's core commit, read from its
source log, rarely is the PR's base, so every top-level directory in which the two differ
is mounted from the base into both sides (single files under `tests/` and in those
extensions). A therefore runs on the base itself.
Each side also gets its own `composer.json`, `composer.lock` and `tools/scripts/composer`
when they differ from the image's, and the image runs `composer install` for them on boot. An image built
before that boot step keeps its own `vendor/`; the review names the difference. A side
without one of the two files (core has always shipped both) sees the image's copy.
With GitHub's merge of the PR (2.1), `A` is the merge's first parent, the base branch as
GitHub last merged it, and `B` the merge; the proof row names that base. Without one, `A`
is the PR's own base and `B` its head. A base whose `composer.json` or `composer.lock`
differs from the image's may not install there at all (an old lock pins plugins today's
Composer rejects); *Not verified* then names that base.

Every check below runs the same command on A and on B and compares the outcome.

### 2.5 Checks

| Check | What runs | Result |
| --- | --- | --- |
| Proof of fix | PHPUnit files the PR adds or changes (up to ten, the most changed first; further ones are named under *Not verified*), limited to the changed test methods. In core, browser tests under `tests/phpunit/E2E/` run too, with a headless Chrome on each side. Files of a development-only extension, such as afform's mock forms, are test fixtures and come from the head on both sides, like the tests; when that is impossible, the proof of fix is not run | A test that fails on A and passes on B proves the fix. Added tests that pass on both sides guard existing behaviour. Only a PR whose intent is `bugfix` is expected to have a test that fails on A: without one the row warns and the tests lens asks the author one question. For every other intent the row passes. |
| Base-test regression | Existing tests next to the changed code | A test that passes on A and fails on B is a regression. |
| Live surface diff | APIv4 entities, actions and fields, APIv3, routes and Afforms as each instance reports them | What really changed at runtime, with risk flags for permission and route changes. |
| Browser A/B | A headless browser loads routes on both sides | New console errors, page errors, failed requests, accessibility violations and render differences; before/after screenshots. |
| Taint delta | Static taint analysis of the extension on A and B | Findings that exist only on B. |
| Lifecycle | Disable, enable, uninstall and reinstall of the extension on B | Whether the extension survives its own lifecycle. |
| Upgrade parity | Install the base version, switch to the head, run the extension upgrade; compare the schema with a fresh install of the head | Whether an upgraded site ends up with the schema a new site gets. |

The last three are the extension gates. They run for the `extension` and
`core-extension` profiles only, from the extension's own directory inside the instance.
Lifecycle and upgrade parity run only when the PR touches schema, upgrader or managed
entity files.

In the example, upgrade parity is the check that actually executes the new upgrade
step. It reports a schema difference: after the upgrade the new column sits before an
existing one, after a fresh install behind it. That is harmless, and the finding says
so, but it is measured rather than read from the upgrader code.

### 2.6 Which routes the browser probes

Routes are collected in this order. Named routes are always probed; discovered routes
are cut off at `browser.maxAutoPages`, separately for logged-in and anonymous probes:

1. routes named with `--page` or in `browser.pages`,
2. routes and Afforms that the live surface diff reports as changed,
3. routes defined in menu XML or Afform files that the diff touches,
4. routes mentioned in the diff or the PR description; a route named only on unchanged
   lines is loaded, but a clean result then counts as a smoke test,
5. for an extension whose UI files changed (templates, Angular, JS, CSS): the routes
   that extension defines in `xml/Menu/*.xml` and `ang/*.aff.json` or `ang/*.aff.php`.

If frontend files changed and none of this yields a route, civireview loads the pages
that include the changed Angular modules (`basePages` in `*.ang.php`, or those of the
nearest module that requires them), otherwise the dashboard, as a smoke test. A clean
smoke test is reported as `NOT_VERIFIED`: the page and its scripts load, which says
nothing about the changed screen. In the example the admin
screen `civicrm/admin/oauth` comes from step 5; the extension is enabled on both sides
before the probe so the route exists.

The browser loads pages. It does not fill in forms or click through a workflow; a
defect that needs interaction is found by reading the code, or with the opt-in
interactive browser ([configuration.md](configuration.md)).

### 2.7 A check that did not run

Every check distinguishes three outcomes: it ran and passed, it ran and found
something, or it did not run. "Did not run" covers a missing Docker daemon, a timeout,
a tool that refused its input, a disabled check, a change no existing test matches. It
never produces a finding and never counts as passed; it produces a line under *Not verified*.

## 3. Review

`civireview review` reads `evidence.json` and the checkout. It executes no code from
the PR. Models can read files, search the repository and query the CiviCRM knowledge
server; they cannot write.

All stages share one prompt prefix (PR context, diff, evidence). Stages run one after
another so that the first one writes the provider's prompt cache and the later ones
read from it. A cache entry is only reused with the same model, the same tool list and
the same output settings, so the stages on Anthropic models get their JSON Schema at
the end of the user prompt and not as an output format; a reply that misses the schema
is asked for once more, that time with the output format. One output format
holding all three stage schemas is not an option: the API rejects it ("The compiled
grammar is too large", 18 optional fields and one union, 2026-12-02). A verifier on another model than the specialists writes the
prefix again.

### 3.1 Triage

One call classifies the PR (`core-bugfix`, `core-feature`, `core-ref-nfc`,
`extension-pr`, `security-sensitive`, `ui-change`, `docs-only`), sets a risk level,
picks the lenses worth running and writes the summary. It also names the intent
(`bugfix`, `feature`, `refactor`, `tests-only`, `docs`): what the change is for, whatever
its place or area. A bugfix in an extension is `extension-pr` with the intent `bugfix`.
The kind describes the change, the intent decides what its tests have to show, and
the profile describes where it could be verified. A PR in a bundled core extension has a
`core-*` kind and the `core-extension` profile.

Triage can skip the specialists with a reason (a docs-only PR). Browser findings from
layer 1 force the `ui` lens regardless.

### 3.2 Specialists

Each active lens gets its own call with a lens-specific instruction:

| Lens | Looks for |
| --- | --- |
| `correctness` | logic errors, broken contracts, upgrade and data problems |
| `security` | permission gaps, injection, exposure of data |
| `tests` | missing or meaningless tests, what the A/B run does and does not prove |
| `ui` | defects in templates and forms; receives the before/after screenshots |

A specialist returns candidate findings with path, lines, severity, a failure scenario
and a suggested fix, plus its verdicts on the CiviCRM review standards and a list of
other code the change affects.

### 3.3 Verifier

A different call in a fresh context receives the candidates and is instructed to
disprove them. Depending on the preset it runs on a stronger model or on one from
another provider. For each candidate it returns:

| Verdict | Meaning |
| --- | --- |
| `PROVEN` | reproduced: the A/B evidence or a live probe shows the defect |
| `CONFIRMED` | established by reading the code; not reproduced in a run |
| `NEEDS_QUESTION` | plausible, depends on an intent only the author knows |
| `REJECTED` | disproved; dropped |

It also reassesses the severity, sets a confidence from 0 to 100 that the finding is
true, merges duplicates and reconciles the summary and the standards table with what
survived.

At depth `deep` the verifier runs even if the specialists found nothing (not when triage
skipped them, e.g. for a docs-only PR), and it may hand
back leads ("check whether X also happens in Y"). Each lead goes to the matching
specialist for another round and the results come back to the verifier, for at most
`review.maxFollowUpRounds` rounds.

### 3.4 Gate, verdict and score

- Findings with a confidence of at least `review.confidenceThreshold` are posted.
- Findings between 50 and the threshold go into a collapsed *Lower-confidence notes*
  section.
- Everything else is dropped; the review states how many.

The verdict and the 1–5 score are then computed from the posted findings and the
verification matrix by fixed rules ([reading-a-review.md](reading-a-review.md)). No
model chooses them.

## 4. Publish

`civireview publish` turns `review.json` into one GitHub review:

- A finding whose lines are part of the diff becomes an inline comment; one outside the
  diff is listed in the summary instead of being dropped. At most
  `review.maxInlineComments` are posted inline, the rest move to the summary.
- A `suggestion` block is added only when the finding's lines map exactly to the diff,
  since applying it would otherwise replace the wrong lines.
- The review is posted as a comment by default (`review.reviewEvent`). If GitHub refuses
  a requested "request changes" or "approve", it is retried as a comment.
- The summary ends with a hidden marker holding base and head commit, which the next
  incremental review reads. That review reads only the new commits, but its A/B run
  still mounts the whole PR, since it compares the PR's base with its head. A PR whose
  full diff GitHub can no longer produce therefore gets no review at all.
- After posting, civireview's own earlier reviews on the PR are rewritten to one line
  that links the new review, with the old body folded below and its marker kept. A
  dry run changes nothing, and a failed rewrite is logged without failing the run.
  Their unresolved inline threads whose code has changed since are resolved. An
  account without write access may not resolve them; on `civicrm/civicrm-core` it then
  comments `/resolve-outdated`, which the repository's PR commands run for it.
  Elsewhere, or when that comment fails, the threads' first comments are folded under
  a link to the new review instead.

A reply to `@civireview <question>` inside a review thread takes a shorter path: one
model call with the thread, the PR and its diff, posted into that thread. No instance
is started.
