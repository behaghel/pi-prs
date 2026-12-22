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

After `gh pr create`, Pi suggests a watch. Use `/pr auto on` to babysit verified creations in this session, including explicit `--repo OWNER/REPO --head BRANCH` targets. `/pr auto off` silences offers without cancelling watches.

A verified merge of a babysat PR now triggers one final turn to reassess existing commitments. Pending reassessments survive resume and can be cancelled with `/pr unwatch URL`. Plain watches and unmerged closures do not trigger this turn.
