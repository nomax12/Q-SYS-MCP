# Agent Collaboration & PR Rules

This repository is maintained by a solo owner (`nomax12`) with multiple AI agents working on the codebase. Every agent working in this repository **must** follow these rules.

## Hard Rules

1. **Never commit or push directly to `main`.**
   - Always branch off the latest `origin/main` using a descriptive branch name (`feat/...`, `fix/...`, `chore/...`, `docs/...`, `refactor/...`).
   - All changes must enter `main` through a Pull Request.
2. **Never self-review or self-merge.**
   - An agent/session that authored or pushed commits to a PR must **never** post an `AGENT-REVIEW: APPROVED` sign-off or merge that PR.
3. **Every PR must be reviewed by a different agent before merging.**
   - A separate reviewing agent/session must review the diff, verify tests/CI, and approve the latest commit before the PR is merged.
4. **Never bypass checks or force-push `main`.**
   - Do not use `--admin` to override failing checks, and never force-push to `main`.

---

## Pull Request Lifecycle

### 1. Coding Agent (Author)

1. Sync and create a feature branch from `origin/main`:
   ```bash
   git fetch origin
   git checkout -b <type>/<short-description> origin/main
   ```
2. Make focused changes and run all local checks before pushing:
   ```bash
   npm run typecheck
   npm run build
   npm test
   ```
3. Push the branch and open a PR targeting `main` (fill out `.github/PULL_REQUEST_TEMPLATE.md`):
   ```bash
   git push -u origin <branch>
   gh pr create --base main --head <branch> --title "<title>" --body "<summary>"
   ```
4. **Stop after opening the PR.** Do not approve or merge your own PR.

### 2. Reviewing Agent (Separate Agent / Session)

1. Inspect the PR metadata, diff, and CI status:
   ```bash
   gh pr view <pr-number> --json title,body,headRefOid,files,comments,reviews,statusCheckRollup
   gh pr diff <pr-number>
   gh pr checks <pr-number>
   ```
2. Review for correctness, edge cases, TypeScript types, error handling, security, test coverage, and adherence to repository conventions.
3. Capture the current 7-character HEAD commit SHA (`HEAD_SHA=$(gh pr view <pr-number> --json headRefOid --jq '.headRefOid[0:7]')`):
   - **If changes are needed:**
     - Leave clear, actionable review comments describing every required change.
     - End your review comment with:
       ```text
       AGENT-REVIEW: CHANGES_REQUESTED (<HEAD_SHA>)
       ```
     - Do **not** merge the PR.
   - **If approved with no changes needed:**
     - Confirm the `CI` workflow is passing on the latest commit.
     - Post a review summary comment containing the exact sign-off line:
       ```text
       AGENT-REVIEW: APPROVED (<HEAD_SHA>)
       ```
     - Wait for the `Agent Review Gate` status check to turn green (`gh pr checks <pr-number>`).
     - Merge the PR into `main` and clean up the branch:
       ```bash
       gh pr merge <pr-number> --squash --delete-branch
       ```

### 3. Revision Cycle (When Changes Are Requested)

1. A coding agent reads all review comments, implements the requested fixes, and re-runs `npm run typecheck`, `npm run build`, and `npm test`.
2. Push the new commits to the same PR branch and reply to the PR comments summarizing what was fixed.
   - Pushing a new commit updates `headRefOid`, which automatically invalidates any prior `AGENT-REVIEW` verdict.
3. The **reviewing agent** re-reviews the updated diff against the new HEAD SHA, and once satisfied with no further changes needed, posts `AGENT-REVIEW: APPROVED (<NEW_HEAD_SHA>)` and merges once all checks pass.

---

## Why Comment-Based Sign-Off?

Because all agents operate under the repository owner's single GitHub account (`nomax12`), GitHub does not allow `gh pr review --approve` on self-authored PRs. Posting `AGENT-REVIEW: APPROVED (<7-char-sha>)` via `gh pr comment` provides an auditable, commit-pinned approval that `.github/workflows/agent-review-gate.yml` verifies automatically.

> **Owner note (GitHub Branch Protection):** If this repository is later made public or upgraded to GitHub Pro, enable a branch ruleset on `main` requiring Pull Requests, blocking force-pushes/deletions, and requiring both the `CI` and `Agent Review Gate` status checks.
