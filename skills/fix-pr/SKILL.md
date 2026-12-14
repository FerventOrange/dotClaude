---
name: fix-pr
description: Address review feedback on an open pull request — collect review findings and comments, route each to its owning agent, fix, push, and re-review. Use when the user types /fix-pr <number> or asks to fix, address, or resolve review comments on a PR.
argument-hint: <pr-number>
---

# /fix-pr

Root-orchestrator procedure for resolving review feedback on PR `$ARGUMENTS`.

## 0. Inputs
- PR number = `$ARGUMENTS` with any leading `#` stripped. If empty or not a number, ask the user (offer `gh pr list` results for the current branch).
- Read the project CLAUDE.md (Commands, Conventions, Boundaries); subagents do not load it, so pass the relevant parts as PROJECT.
- Make routine calls yourself and state them; ask the user (AskUserQuestion) when the choice of feedback to address, or how, would lead to materially different work.

## Steps
1. **Collect** (read-only; root may run these directly):
   - `gh pr view <n> --json number,title,body,headRefName,baseRefName,headRefOid,state,reviewDecision,reviews,comments`
   - `gh api repos/{owner}/{repo}/pulls/<n>/comments` (inline review comments, with `path`/`line`)
   - `gh pr checks <n>`
   Stop and report if the PR is closed/merged or its head branch is on a fork you cannot push to.
2. **Normalize** — build one findings list. Keep existing `F<n>` ids from a dotClaude review body; assign new ids (continuing numbering) to human comments. Each: `F<n> [SEV] file:line — problem — fix`. Human comments without severity: treat requested changes as MAJOR, questions/suggestions as MINOR. Failing checks become findings.
3. **Confirm** — show the list to the user. Ask which MINOR/NIT and human comments to address and about anything out of scope.
4. **Cycle count** — current cycle = the highest of the cycle stated earlier in this session and the `Cycle: <n>/3` line of the latest dotClaude review body. Only if neither exists, count dotClaude review bodies (`VERDICT:` header) whose `Cycle:` line is not a confirm or quick pass. Fixes carry the current cycle; a re-review that reviews new content (full, delta) takes the next; confirm and quick passes keep it. One counter covers branch, PR, fix, and delta reviews; delegations carry it as `CYCLE: <n>/3` at the start of its own line (`/ship` Review). If the cap is already reached, escalate instead of fixing.
5. **Branch** — git-agent switches to the PR head branch and syncs it (`pull --ff-only`).
6. **Fix** — small fixes root may make itself; otherwise route each finding to its owner by file type: app code → implement-agent; tests → test-agent; CI/config/installers → infra-agent; docs → docs-agent; `agents/`, `skills/`, `templates/project-CLAUDE.md`, `install/custom-instructions.md` → agent-manager (only if the user asked to modify them); unexplained failure → debug-agent first. Parallelize only across non-overlapping files.
7. **Verify** — test-agent (or root) runs the affected tests or the project's test command.
8. **Commit & push** — git-agent commits (conventional, one logical change each) and pushes the PR branch. Force-push needs the user's explicit approval and runs git-agent in the foreground.
9. **Re-review** — review-agent runs a delta pass on PR `<n>` (`<last Reviewed: sha>..<new head>` with the prior ids; full pass if no dotClaude review exists yet or the fix touches persisted data, deletion, concurrency, security/auth, or migrations) and posts it. Give it the TASK and findings, not the fixers' explanations. On CHANGES_REQUESTED, loop to step 6 while under the cap.
10. **Reply** (optional, on user request) — git-agent posts a PR comment mapping finding ids to commits.

## Delegation prompt (every call)
```
TASK: fix findings on PR #<n> (<title>)
SCOPE: only the listed findings | OUT OF SCOPE: everything else
FILES OWNED: <paths for this agent>
PROJECT: <Commands/Conventions/Boundaries, or "none">
CYCLE: <n>/3
PASS: <delta|full> DIFF: <sha..sha | PR #n> (review only)
PRIOR FINDINGS: <F<n> [SEV] file:line — problem — fix ...>
AUTHORIZATIONS: <quoted user approvals, or "none">
```
Always set the Agent `model` explicitly per call by finding complexity, per the CLAUDE.md Workflow tiers (haiku mechanical, sonnet standard and delta reviews, opus complex and full reviews; merges and conflict resolution sonnet or higher).
Fixers must return `FINDINGS_ADDRESSED` (id → fixed | rejected with reason). Relay rejected findings to the user.

## Rules
- Merge is not part of /fix-pr. Offer `/ship` step 9 (explicit user approval) once the verdict is APPROVE.
- Cap: after cycle 3 with BLOCKING/MAJOR open, escalate with the open findings and options. If the user approves more cycles, put `AUTHORIZATIONS: extend review cap to <k> — user: "<quote>"` (the user's actual words) in every later review and fix delegation; write it only after explicit approval. The guard denies `CYCLE: n/3` with n > 3 without it, or with n > k.
- A guard-hook denial is final: report it instead of rephrasing the command.
- Guard `ask` steps (force-push, branch deletion): run git-agent in the **foreground** — background subagents cannot surface guard `ask` prompts.
- Out-of-scope issues → FOLLOW_UPS for the user, not fixed in this PR.

## Report to user
Findings table (id, owner, fixed/rejected), commits pushed, new verdict and review URL, cycle used, follow-ups.
