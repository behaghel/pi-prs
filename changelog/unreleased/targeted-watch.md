---
title: Targeted watch
type: feature
authors:
  - behaghel
created: 2026-12-20T22:29:42.232854Z
---

Pass a pull request commit URL after `/pr watch` or `/pr watch --babysit` to check the pull request and initial head before starting. Later commits on that pull request remain eligible for feedback.

Babysitting now follows the session across branches. Existing additional babysat watches can start review and CI turns on reload. Plain additional watches remain notification-only.

Watch a full GitHub.com PR URL from any directory without a companion extension or checkout. Session watches detect confirmed conflicts and wait through dialogs and user aborts. Use the full URL to stop a watch when numbers overlap.

After a verified `gh pr create`, including explicit `--repo OWNER/REPO --head BRANCH` targets, Pi asks whether to babysit. Choose Yes or No for this PR, Always or Never across Pi sessions, or Escape to skip. `/pr auto reset` restores the prompt. Explicit session settings still take precedence.

Babysat checkout watches now handle confirmed merge conflicts without a companion extension. Pi verifies the current PR, origin, branch and head and respects holds and existing conflict receipts.

A verified merge of a babysat PR now triggers one final turn to reassess existing commitments. Pending reassessments survive resume and can be cancelled with `/pr unwatch URL`. Plain watches and unmerged closures do not trigger this turn.

An optional launcher can now use `src/attention.ts` to capture a session's babysat watches and decide whether to resume it, including for cross-repository feedback, conflicts and merges. No daemon is installed.
