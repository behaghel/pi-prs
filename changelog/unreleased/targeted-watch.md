---
title: Targeted watch
type: feature
authors:
  - behaghel
created: 2026-12-20T22:29:42.232854Z
---

Pass a pull request commit URL after `/pr watch` or `/pr watch --babysit` to check the pull request and initial head before starting. Later commits on that pull request remain eligible for feedback.

Babysitting now follows the session across branches. Existing additional babysat watches can start review and CI turns on reload. Plain additional watches remain notification-only.
