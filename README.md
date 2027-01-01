# 🐙 pi-prs

A [Pi](https://pi.dev) extension that owns GitHub pull request state for your
session: footer widgets, review feedback, CI failures, and watching.

## 🚀 Installation

```sh
pi install git:github.com/behaghel/pi-prs
```

Install [GitHub CLI](https://cli.github.com/) and authenticate it before using
the extension. This fork needs no other Pi extension, local clone or background
service to babysit GitHub.com PRs by URL. In a trusted Pi session, try:

```text
/pr watch --babysit https://github.com/acme/backend/pull/42
/pr watch --babysit https://github.com/acme/frontend/pull/42
/pr list
/pr unwatch https://github.com/acme/frontend/pull/42
```

Use PRs whose contents may enter this conversation and its model provider.
Babysitting can start tool-capable turns, including edits, pushes and replies.
Pi monitors while running and catches up on resume. It does not need to be
running in either project. Reopening a stopped Pi process requires external
automation; the extension does not install a daemon.

### Optional background resumption

An external launcher can import `src/attention.ts` with Node 24, without
loading Pi, a model, or a terminal UI. This is a read-only interface, not a
scheduler. With `attentionProtocol === 1`:

1. On a trusted normal quit, check holds and capture the active session branch
   with `captureAttention(entries, checkout)`. The optional checkout supplies
   `repository` (lowercase `owner/repo`), `branch`, `head` and the URL of the
   active checkout watch (`url`). Without it only independently verified
   GitHub.com watches qualify. Store the returned opaque JSON privately with
   the session identity. `undefined` means no PR wake is needed.
2. Call `await checkAttention(ticket, cwd)` once per scheduled check with
   authenticated `gh`. `ready` means at least one babysat PR has unseen
   unresolved external feedback, failed CI, a new conflict or a merge.
   `waiting` and `retry` retain the ticket; `closed` retires only its PR part.
3. Before resuming once, recheck session identity, checkout, occupancy and
   cancellation. The launcher owns these guards and any separate deployment
   waits. Never pass review text to a shell. The resumed extension checks
   GitHub again; checking a ticket does not consume any delivery.

### When Pi creates a PR

By default, a trusted interactive session asks **Babysit OWNER/REPO#NUMBER?**
after a verified creation. **Yes** and **No** apply once. Escape skips this PR.
Babysitting permits automatic model turns, edits, pushes and replies. It does
not merge or deploy.

`/pr auto` shows the effective setting and its source. In descending priority:

1. `/pr auto on` (babysit), `/pr auto offer` (ask) or `/pr auto off` (skip)
   explicitly sets this session, including after resume.
2. **Never** blocks automatic defaults across sessions sharing the Pi agent directory.
3. A launcher can pass `pi --pr-auto on`, `--pr-auto offer` or `--pr-auto off`.
   The default applies only to verified PRs targeting the GitHub.com repository
   identified at startup. It is not saved: supply it again on resume.
4. **Always** enables babysitting by default, including in other repositories
   unless overridden there. Without a choice, Pi asks.

Always and Never replace this session's override and save a global choice in
`pi-prs-auto.json`. An unreadable preference prompts rather than automatically
enrolling. `/pr auto reset` clears the global choice and this session's override,
revealing any launcher default. Other sessions' explicit overrides remain intact.
No setting changes existing watches; use `/pr list` and `/pr unwatch URL`.

With `--pr-auto`, Pi uses the current branch's upstream remote, or the only
remote when no upstream is configured. It does not guess between a fork and
`origin`. An invalid mode or ambiguous checkout produces a warning and leaves
normal session and global preferences in effect. Switching branches does not
move the default. If a new branch has no upstream in a multi-remote checkout,
set its upstream and relaunch to pick up the default.

Use a standalone `gh pr create` (optionally under `devenv -q shell --`)
with a single GitHub.com PR URL on its own output line. For another repo use
`gh pr create --repo OWNER/REPO --head BRANCH ...` with these literal flags
first. That form checks GitHub, not the current checkout. The local form
requires an unchanged repository, branch and commit. Without a resolved
launcher default, local detection still requires a single `origin`. Both require no
prior open PR for the branch, one matching new PR by the authenticated user,
no fork, and a fresh matching open head. Verification failures never start a
bare watch. A hold or ambiguous creation may require manual enrollment.

## ✨ Usage

pi-prs resolves the pull request for the current branch on its own and keeps it
fresh in the background. Fork and upstream remotes both work, and switching
branches re-resolves immediately.

Start watching that pull request for review feedback and CI failures:

```text
/pr watch
```

The extension sends unresolved review feedback and current CI failures to pi,
then checks GitHub every 30 seconds for new comments, reviews, and failed checks.
New feedback starts an agent turn when pi is idle or queues a follow-up when
it's busy, without interrupting its current work.

Watching is saved with the session. Resuming or reloading automatically
reattaches to the same open pull request without repeating babysitting
instructions or feedback already recorded on the active session branch. New
unresolved review feedback and current CI failures can still start a turn. The
initial catch-up covers unresolved review threads, just like `/pr watch`; it
doesn't replay historical conversation comments or review summaries.

### Monitor several pull requests

```text
/pr watch 42
/pr watch --babysit https://github.com/acme/repo/pull/43
/pr list
/pr unwatch 42
```

A number selects a PR on the sole GitHub repository remote. A full GitHub.com
PR URL selects the exact open PR independently of Git remotes. Other hosts
still require a configured remote. Adding a PR keeps
the others. `/pr list` shows review and CI status. With several watches,
`/pr unwatch` requires a number or URL. Stopping one survives a restart;
closed or merged PRs stop automatically.

For a **babysat** PR, a verified merge triggers one final turn when the
session is available, including on resume. The agent reassesses existing
commitments: proceed with independent agreed work, wait for deployment
where required, or wait for operator instructions. A merge is neither
deployment nor permission for new work. `/pr list` shows pending
reassessments; `/pr unwatch URL` cancels one before delivery. Plain watches
and unmerged closures never start this turn. No background launcher is required
for catch-up, and a stopped Pi process cannot itself wake on merge.

Only the checkout watch drives the footer. A babysitting delegation belongs
to the session: changing branches or explicitly babysitting another PR keeps
review and CI turns enabled for that PR. URL babysitting also reports confirmed
merge conflicts once per head. Plain additional watches only notify.

A babysat checkout watch also handles conflicts without any companion. Before
starting a turn, Pi confirms the open PR is still conflicting and verifies the
local origin, branch and HEAD against that watch. A hold, user interruption,
changed checkout or unwatch prevents delivery. The watch retains the previous
host's conflict receipts on upgrade. Hosts should skip their own conflict
handler when a `pi-prs:state` event advertises `checkoutConflicts: true`.
Existing saved `--babysit` watches can start turns when you reload. Stop any
unwanted delegations with `/pr unwatch NUMBER` before upgrading.

For another branch, Pi verifies the watched URL and open GitHub head before
sending a scoped follow-up. The agent should preserve the current task, use
the appropriate worktree or safely switch branches, verify the target before
editing and return to the interrupted task afterwards. The watcher itself
does not run checkout commands. Additional watches send failed check names
and links, without fetching job logs.

CI messages include the commit, failed check names, and links. GitHub Actions
failures also include short diagnostic excerpts as soon as the failed job
finishes, even while the rest of the run continues; expand the message to see
them. Other CI providers and unavailable logs fall back to check names and
links. Diagnostics cover at most three jobs per batch, with up to 80 lines or
4,000 characters per excerpt.

Each failed execution is delivered once while you stay on the same pull request
in the session, including across `/pr unwatch` and `/pr watch`. Failed reruns and
failures on new commits are delivered again. Only the latest execution of each
named check within a workflow contributes to CI status and feedback. Successful
reruns clear superseded failures from the footer. Canceled checks and checks
awaiting approval show as failed in the footer but don't start agent turns;
neither do skipped or passing checks. Large sets of failures arrive in batches of up to 20
checks, and failures from superseded commits are discarded. Checks with
incomplete or unfamiliar statuses stay pending without hiding other failures.
GitHub read errors retain the last known CI status and slow polling until reads
succeed again, whether or not you're watching.

Stop watching:

```text
/pr unwatch
```

This stops both review and CI feedback; footer updates continue. Watching also
stops automatically when the pull request closes or merges.

### Optional availability check

A companion extension can listen on `pi:availability:v1` and synchronously
set `request.allowed = false` to defer an automatic review or CI batch.
The request contains `kind`, `subject`, `key`, `head`, a short untrusted
`summary` and the checkout `branch` when applicable. Recheck on each offer:
`pi-prs` retains the watch and fetches fresh findings on later polls instead
of sending captured messages. `sessionWatch: true` identifies a babysat PR
whose head is verified against GitHub rather than the current checkout.
Without a listener, additional babysat watches still wait for a trusted, idle
session without queued messages or a dialog. After an aborted turn they wait
for your next interactive prompt.
Explicit watch startup (including the initial batch) is not an automatic poll.

### Babysit review feedback

Start watching with a prompt that asks pi to assess and handle review feedback:

```text
/pr watch --babysit
```

To start only if the checkout resolves to a specific pull request at a specific
revision, append its full GitHub PR commit URL to either watch command:

```text
/pr watch --babysit https://github.com/acme/repo/pull/42/commits/0123456789abcdef0123456789abcdef01234567
```

This checks the discovered PR, not an arbitrary URL or your local commit. If the
PR differs, the checked-out branch changes during startup, or GitHub cannot
confirm the open PR at that head, the new watch does not start. No new
babysitting instructions or initial feedback are sent. Inspect the current PR
before retrying; omitting the URL removes the check. Once watching, later
commits on the same PR are followed normally, including after a restart.

Once watching starts, `--babysit` sends a visible instruction message ahead of
the initial review feedback and CI failures. The instructions and feedback use
the same ordered delivery path: they start an agent turn when idle or queue as
follow-ups when busy, without interrupting current work. Plain `/pr watch`
delivers feedback without adding the prompt; the extension doesn't perform
GitHub actions itself.

The prompt instructs the agent to:

- Critically verify each finding against the current code and intended behavior.
- Fix valid findings, add a focused regression test only when it fills a meaningful
  coverage gap, run relevant checks, and commit and push according to the
  repository's workflow.
- Reply on GitHub with the addressing commit SHA or an evidence-based rejection
  reason, then resolve the review thread after the reply succeeds.
- Report blockers and leave unfinished threads unresolved. Comments without
  review threads receive replies but cannot be resolved.

These are instructions for the agent, not an enforced automation policy. They
apply to feedback already in context and future feedback in this session until
you tell the agent to stop. `/pr unwatch` stops new deliveries; it doesn't retract
the prompt or cancel work already underway. Automatic session reattachment
reuses those instructions; explicitly running `/pr watch --babysit` again still
adds a fresh prompt.

## 🧩 Footer widgets

When [pi-fancy-footer](https://github.com/mavam/pi-fancy-footer) is installed,
pi-prs publishes the pull request number, unresolved review threads, failed CI
checks, and a watching indicator. You can change their placement, visibility, and colors
with `/fancy-footer`.

The pull request icon tells you whether the PR can merge:

| Color     | Meaning                                                          |
| --------- | ---------------------------------------------------------------- |
| `success` | Mergeable                                                        |
| `warning` | Checks are pending                                               |
| `error`   | Blocked by merge conflicts, failed checks, or unmet requirements |
| `accent`  | Merged                                                           |
| `dim`     | Draft                                                            |

Auto-merge doesn't change the color. Unmet requirements include missing
approvals, unresolved conversations that branch protection requires you to
resolve, and an outdated branch. All icons dim when GitHub state is degraded.

The other icons each have their own shape:

- The ✕ and its count show failed CI checks and link to the first failure. It
  appears only while checks fail, since the pull request icon already shows
  pending checks. It uses the footer's default icon color, because the red
  pull request icon already signals the failure.
- The comment icon and its count show unresolved review threads.
- The eye appears alone while `/pr watch` is active. Like the comment icon, it
  uses the footer's default icon color, which you can change in `/fancy-footer`.

## 🔌 Extension API

pi-prs is the only extension that should poll GitHub in a session. Other
extensions consume its state from the event bus instead of shelling out to
`gh`:

```ts
import { createPiPrClient } from "pi-prs/api";

export default function (pi) {
  const client = createPiPrClient(pi);
  client.onState((state) => {
    // state.pullRequest?.ci, .mergeState, .unresolvedThreadCount, .isDraft, …
  });
  client.onFeedback((event) => {
    // event.feedback: new review findings
  });
  client.onCiFailure((event) => {
    // event.headRefOid, event.failures: new failed CI executions
  });
}
```

Publishing a `pi-prs:feedback` or `pi-prs:ci-failure` event yourself sends that
feedback to pi as a follow-up when it's busy or starts a turn when it's idle.

## 🧰 Requirements

- [GitHub CLI](https://cli.github.com/), authenticated with `gh auth login`

## 📄 License

[MIT](LICENSE)
