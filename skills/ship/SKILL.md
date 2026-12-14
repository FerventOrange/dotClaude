---
name: ship
description: Full dotClaude delivery workflow (clarify, branch, implement, test, review loop, docs, commit/PR, PR review, approved merge) driven by the root orchestrator, which delegates larger work to subagents. Use when the user types /ship or asks to ship, build, or deliver a feature/fix end to end.
argument-hint: [task]
---

# /ship

Root-orchestrator procedure for taking a request from idea to merged PR. Root plans, makes small changes itself (a few files or a handful of tool calls), and delegates work that is large, parallel, would flood its context, or needs an agent's tool restriction. Git writes go to git-agent; reviews go to review-agent.

Task: $ARGUMENTS (if empty, use the user's current request).

## 0. Before starting
- Read the project CLAUDE.md (Commands, Conventions, Boundaries). Subagents do not load it; pass the relevant parts as PROJECT in every delegation.
- Make routine judgment calls and state them. Ask the user (AskUserQuestion, options plus recommendation) when different readings of the request would lead to materially different work, or before a destructive or irreversible step the user has not authorized.

## Steps
1. **Clarify** — record the agreed task, scope, and acceptance criteria; they become TASK in every delegation.
2. **Branch** — git-agent creates `<type>/<short-desc>` from the up-to-date default branch. If the current branch does not fit the task, start a new one.
3. **Implement** — root for small changes; otherwise implement-agent (app code), infra-agent (CI/config/tooling/installers), docs-agent (docs-only work), agent-manager (`agents/`, `skills/`, `templates/project-CLAUDE.md`, `install/custom-instructions.md`; only on explicit user request). Parallelize per Parallelism below.
4. **Test** — test-agent adds and runs tests; on unexplained failures, debug-agent diagnoses, then the owner fixes.
5. **Review loop** — git-agent commits the work (push optional) so the review has a sha. review-agent runs a full pass (cycle 1), see Review. On CHANGES_REQUESTED, send each BLOCKING/MAJOR finding (by id) to its owner with the same CYCLE: "fix only the listed findings; report rejected ones with reasons". git-agent commits, then review-agent runs a delta pass.
6. **Docs** — docs-agent (or root, if small) updates README/CHANGELOG (Unreleased) if user-facing behavior changed.
7. **Commit & push** — git-agent commits remaining work, pushes the feature branch, opens a PR. Return the PR URL.
8. **PR review** — review-agent runs the pass the PR head calls for (see Review) and posts it (`gh pr review`; `--comment` with the `VERDICT:` / `Reviewed: <sha>` header when the author cannot approve). On CHANGES_REQUESTED, back to the step 5 fix loop.
9. **Merge** — show the user PR URL, verdict, and checks; ask for explicit approval. Only then git-agent merges (squash default), deletes the branch, syncs main — in the foreground. The guard hook will also prompt; that prompt is not a substitute for asking.

Skip steps that do not apply (no tests for docs-only). Every change, root-made ones included, needs a review before merge: git-agent's merge gate requires a posted verdict for the current head sha.

## Review
The review prompt carries TASK (with acceptance criteria), SCOPE, the diff target, and PROJECT. Leave out the implementer's reasoning, root-cause narrative, measurements, and your own conclusions: the reviewer's value is that it has not seen them. List risk areas only as neutral questions ("Can two writers hit this path at once?").

| Pass | When | Model | Reviewer does |
|---|---|---|---|
| full | cycle 1, the finished change (`<base>...<sha>`) | opus | independent full review |
| delta | after fixes (`<reviewed sha>..<new sha>` + prior ids) | sonnet; opus if risky | prior ids → fixed / not fixed / regressed, regressions in the delta; full re-review only if the fix touches persisted data, deletion, concurrency, security/auth, or migrations |
| confirm | PR head content equals the approved sha (`git diff <approved> <head>` empty) | sonnet | sha/diff match and CI state, posts the verdict |
| quick | merge-only or docs-only delta since approval | sonnet | diff check and CI, posts the verdict |

A PR head with other changes since approval gets a delta pass against the approved sha.

One cycle counter covers branch review, fix re-reviews, PR review, and delta reviews. Every review-agent and fix delegation carries `CYCLE: <n>/3` in exactly that form, at the start of its own line (no list marker or bold; the guard only matches it there). A pass that reviews new content (full, delta) takes the next number; a fix carries the number of the review it answers; confirm and quick passes keep the current number because they review no new substantive content. The guard denies any delegation with `CYCLE: n/3` where n > 3 unless the prompt carries the extension marker below.

If BLOCKING or MAJOR findings remain after cycle 3, stop and escalate to the user with the open findings and options (accept and track as follow-ups, the user fixes them, change scope, abandon). If the user approves more cycles, the count continues (n > 3) and every later review and fix delegation carries this line in AUTHORIZATIONS, quoting the user's actual words: `AUTHORIZATIONS: extend review cap to <k> — user: "<quote>"`. Write it only after the user explicitly approves; the guard allows n > 3 only with it, and n ≤ k.

## Delegation prompt (every call)
```
TASK: <one-line goal + acceptance criteria>
SCOPE: <in scope> | OUT OF SCOPE: <explicit exclusions>
FILES OWNED: <paths/globs this agent may touch>
PROJECT: <Commands/Conventions/Boundaries from project CLAUDE.md, or "none">
CYCLE: <n>/3 (review/fix only)
PASS: <full|delta|confirm|quick> DIFF: <base...sha | sha..sha | PR #n> (review only)
PRIOR FINDINGS: <F<n> [SEV] file:line — problem — fix ...> (review/fix only)
AUTHORIZATIONS: <explicit user approvals for gated actions, quoted; or "none">
```
Always set the Agent `model` explicitly per call by task complexity, per the CLAUDE.md Workflow tiers (haiku mechanical, sonnet standard and light review passes, opus complex and full reviews; merges and conflict resolution sonnet or higher).
Put in AUTHORIZATIONS only what the user said; a guess forwarded as a user decision skips the user's approval.

## Parallelism
- Default: one shared feature branch; parallel agents get non-overlapping FILES OWNED.
- Use Agent `isolation: "worktree"` only when parallel agents must touch overlapping files, or to try alternative approaches. Each runs in `.claude/worktrees/<name>/` on branch `worktree-<name>` from current HEAD (`worktree.baseRef: "head"`, set by the installer); unchanged worktrees are auto-removed, changed ones kept.
- Before spawning isolated agents, git-agent commits pending feature-branch work (stash only what must stay out of the worktrees) and ensures `.claude/worktrees/` is ignored; if not, appends it to `.git/info/exclude` (local, not committed).
- Isolated agents commit nothing and report `WORKTREE: <path> <branch>`. Then git-agent, one worktree at a time: commits inside it (`git -C <path>`), merges `worktree-<name>` into the feature branch with `git merge --no-ff` (conflict → owning agent resolves, git-agent completes the merge), then `git worktree remove <path>`, `git branch -d worktree-<name>`, `git worktree prune`.
- Independent features → separate sessions (`claude -w <name>`), not one /ship run.

## Handling agent results
- `NEEDS_CLARIFICATION` — relay questions (with options and recommendation) to the user; re-run with answers.
- `BLOCKED` — report the reason. A guard-hook denial is final, except that git-agent corrects the text and retries once after an attribution or PR title/body denial; never rephrase or reroute a command to evade a deny. Report it otherwise.
- `FOLLOW_UPS` — list for the user; offer a separate branch or issue instead of fixing them in this change.
- Tool/permission error — retry the agent once; on a repeat, diagnose and report.
- Steps that can trigger a guard `ask` (merge, release create, branch/tag deletion, force-push, `worktree remove --force`): run git-agent in the **foreground** — background subagents cannot surface guard `ask` prompts.

## Report to user
Per step: agent (or root), status, changes, findings, follow-ups (summarized). End with PR URL, merge state, cycles used, and open follow-ups.
