'use strict';
// Run: node --test "hooks/*.test.js" "statusline/*.test.js" "install/lib/*.test.js"
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { evaluate, splitSegments } = require('./guard.js');

const GUARD = path.join(__dirname, 'guard.js');
let root, mainRepo, masterRepo, featRepo, developRepo, plainDir;

const sh = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
function initRepo(name, branch) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  sh(dir, 'init', '-q');
  sh(dir, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`);
  return dir;
}

before(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-sandbox-')));
  mainRepo = initRepo('main', 'main');
  masterRepo = initRepo('master', 'master');
  featRepo = initRepo('feat', 'feat/x');
  developRepo = initRepo('develop', 'develop');
  sh(developRepo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init');
  sh(developRepo, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
  sh(developRepo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
  plainDir = path.join(root, 'plain');
  fs.mkdirSync(plainDir);
});
after(() => { if (root && root.startsWith(fs.realpathSync(os.tmpdir()))) fs.rmSync(root, { recursive: true, force: true }); });

function decide(command, cwd = featRepo, tool = 'Bash', env = {}) {
  const out = evaluate({ tool_name: tool, tool_input: { command }, cwd }, env);
  return out ? out.hookSpecificOutput.permissionDecision : null;
}
function cases(title, list) {
  describe(title, () => {
    for (const [cmd, expected, cwdFn, tool] of list) {
      test(`${expected || 'allow'}: ${cmd.replace(/\n/g, '\\n').slice(0, 90)}`, () => {
        assert.equal(decide(cmd, cwdFn ? cwdFn() : featRepo, tool), expected);
      });
    }
  });
}
const M = () => mainRepo;
const PS = 'PowerShell';
const TITLE = 'feat/guard : check pr titles';
const SECTIONS = ['Summary', 'Changes', 'Test plan', 'Follow-ups'];
const bodyWith = (heads, extra = '') => heads.map((h) => `## ${h}\n\ntext\n`).join('\n') + extra;
const BODY = bodyWith(SECTIONS);


cases('commit on default branch', [
  ['git commit -m "x"', 'deny', M],
  ['git commit -m "x"', 'deny', () => masterRepo],
  ['git commit -m "x"', 'deny', () => developRepo],
  ['git commit -m "x"', null],
  ['git commit -m "x"', null, () => plainDir],
  ['git commit --amend --no-edit', 'deny', M],
  ['git add -A && git commit -m x', 'deny', M],
  ['GIT_AUTHOR_NAME=x git commit -m x', 'deny', M],
  ['echo "git commit" ; git status', null, M],
  ['git checkout -b feat/y && git commit -m x', null, M],
  ['git switch main && git commit -m x', 'deny'],
]);

describe('git -C and cd respect the target directory', () => {
  test('git -C main repo from feature cwd denies', () => assert.equal(decide(`git -C "${mainRepo}" commit -m x`), 'deny'));
  test('git -C feature repo from main cwd allows', () => assert.equal(decide(`git -C "${featRepo}" commit -m x`, mainRepo), null));
  test('git -C relative path', () => assert.equal(decide('git -C ../main commit -m x'), 'deny'));
  test('cd into feature repo then commit allows', () => assert.equal(decide(`cd "${featRepo}" && git commit -m x`, mainRepo), null));
  test('cd into main repo then commit denies', () => assert.equal(decide(`cd '${mainRepo}'; git commit -m x`), 'deny'));
  test('PowerShell Set-Location then commit denies', () => assert.equal(decide(`Set-Location -Path '${mainRepo}'; git commit -m "x"`, featRepo, PS), 'deny'));
});

cases('push to default branch', [
  ['git push origin main', 'deny'],
  ['git push origin HEAD:main', 'deny'],
  ['git push origin master', 'deny'],
  ['git push', 'deny', M],
  ['git push origin develop', 'deny', () => developRepo],
  ['git push origin main', 'deny', () => plainDir],
  ['git push -u origin feat/x', null],
  ['git push origin HEAD', null],
  ['git push -u origin HEAD', 'deny', M],
  ['git push --tags', null, M],
]);

cases('force push', [
  ['git push --force origin main', 'deny'],
  ['git push --force-with-lease origin feat/x', 'ask'],
  ['git push origin +feat/x', 'ask'],
  ['git push origin main -f', 'deny'],
  ['git push origin feat/x --force', 'ask'],
  ['git push --follow-tags origin feat/x', null],
]);

cases('--no-verify', [
  ['git commit --no-verify -m x', 'deny'],
  ['git commit -nm x', 'deny'],
  ['git push --no-verify origin feat/x', 'deny'],
  ['git commit -am "x -n --no-verify"', null],
  ['git push -n origin feat/x', null],
]);

describe('attribution', () => {
  const tests = [
    ["git commit -F - <<'EOF'\nfeat: x\n\nCo-Authored-By: Claude Opus <noreply@anthropic.com>\nEOF", 'deny'],
    ["git commit -m \"$(cat <<'EOF'\nfeat: x\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nEOF\n)\"", 'deny'],
    ['git commit -m "feat: x" -m "Co-authored-by: Claude"', 'deny'],
    [`gh pr create --title "${TITLE}" --body "${BODY}\n\u{1F916} Generated with [Claude Code](https://claude.com/claude-code)"`, 'deny'],
    ['git commit -m x --trailer "Co-authored-by: Claude <noreply@anthropic.com>"', 'deny'],
    ["cat > msg.txt <<'EOF'\nfeat: x\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nEOF\ngit commit -F msg.txt", 'deny'],
    ["git commit -F - <<'EOF'\nfeat: x\n\nplain body\nEOF", null],
    ['git commit -m "fix: handle noreply addresses"', null],
    ['grep -r noreply@anthropic.com .', null],
    ['gh pr view 3 --comments', null],
    ['git log --author=noreply@anthropic.com && git commit -m "fix: x"', null],
    ['git commit -m "docs: block Co-Authored-By: Claude trailers"', null],
    ['git commit -m "docs: forbid Generated with Claude Code footer"', null],
    ["cat <<'EOF'\nCo-Authored-By: Claude\nEOF\ngit commit -m x", null],
  ];
  for (const [cmd, exp] of tests) test(`${exp || 'allow'}: ${cmd.replace(/\n/g, '\\n').slice(0, 80)}`, () => assert.equal(decide(cmd), exp));
  test('PowerShell here-string message', () => {
    assert.equal(decide('git commit -m @"\nfeat: x\n\nCo-Authored-By: Claude <noreply@anthropic.com>\n"@', featRepo, PS), 'deny');
  });
  test('PowerShell here-string clean message is allowed', () => {
    assert.equal(decide('git commit -m @"\nfeat: x\n\nbody\n"@', featRepo, PS), null);
  });
  test('PowerShell backtick-n newline in message', () => {
    assert.equal(decide('git commit -m "feat: x`n`nCo-Authored-By: Claude <noreply@anthropic.com>"', featRepo, PS), 'deny');
  });
  test('PR body file describing the feature mid-sentence is allowed', () => {
    fs.writeFileSync(path.join(featRepo, 'feature.md'), BODY + '\nThe guard now blocks the Co-Authored-By: Claude trailer and the Generated with Claude Code footer.\n- Rejects \u{1F916} footers and noreply@anthropic.com trailers\n');
    assert.equal(decide(`gh pr create --title "${TITLE}" --body-file feature.md`), null);
  });
  test('heredoc body lines are not treated as commands', () => {
    assert.equal(decide("git commit -F - <<'EOF'\nfeat: x\ngit push --force origin main\nEOF"), null);
  });
  test('-F / --body-file files are read', () => {
    fs.writeFileSync(path.join(featRepo, 'bad.md'), BODY + '\nCo-Authored-By: Claude <noreply@anthropic.com>\n');
    fs.writeFileSync(path.join(featRepo, 'good.md'), BODY);
    assert.equal(decide(`gh pr create --title "${TITLE}" --body-file bad.md`), 'deny');
    assert.equal(decide('git commit -F bad.md'), 'deny');
    assert.equal(decide(`gh pr create --title "${TITLE}" --body-file good.md`), null);
    assert.equal(decide('git commit -F missing.md'), null);
  });
});

cases('destructive and history-rewriting commands ask', [
  ['git reset --hard', 'ask'],
  ['git reset --soft HEAD~1', null],
  ['git clean -fdx', 'ask'],
  ['git clean -n', null],
  ['git checkout -- .', 'ask'],
  ['git checkout -- src/a.js', null],
  ['git restore .', 'ask'],
  ['git restore --staged .', null],
  ['git merge feat/x', 'ask', M],
  ['git merge main', null],
  ['git rebase origin/main', 'ask', M],
  ['git rebase --continue', null, M],
  ['git merge --abort', null, M],
  ['git rebase origin/main', null],
  ['git tag -d v1.0.0', 'ask'],
  ['git tag -a v1.0.0 -m "v1.0.0"', null],
  ['git push origin --delete feat/old', 'ask'],
  ['git push origin :feat/old', 'ask'],
  ['git push origin --delete main', 'deny'],
  ['git branch -D feat/old', 'ask'],
  ['git branch -d feat/old', null],
  ['git worktree remove --force ../wt', 'ask'],
  ['git worktree remove ../wt', null],
]);

cases('gh commands', [
  ['gh pr merge 5 --squash', 'ask'],
  ['gh pr view 5', null],
  [`gh pr create --title "${TITLE}" --body "${BODY}"`, null],
  ['gh release create v1.0.0 --notes x', 'ask'],
  ['gh release list', null],
  ['gh repo delete o/r --yes', 'ask'],
  ['gh repo view', null],
  ['gh api --method PUT repos/{owner}/{repo}/branches/main/protection --input p.json', 'ask'],
  ['gh api -X PATCH repos/o/r/issues/1 -f state=closed', null],
  ['gh api repos/o/r/branches/main/protection', null],
]);

cases('chained, quoted and PowerShell commands', [
  ['git status && git push --force origin main', 'deny'],
  ['git log | head || git push -f origin feat/x', 'ask'],
  ['git fetch\ngit push origin main', 'deny'],
  ['(cd sub && git push origin main)', 'deny'],
  ['if true; then git push origin main; fi', 'deny'],
  ['echo "git push origin main && git push -f"', null],
  ['git status # git push origin main', null],
  ['git push origin main', 'deny', null, PS],
  ['& "C:\\Program Files\\Git\\cmd\\git.exe" push origin main', 'deny', null, PS],
  ['git commit -m "it`"s fine"', null, null, PS],
  ['git log --oneline | Select-Object -First 5', null, null, PS],
  ['git reset --hard 2>&1 | Out-Null', 'ask', null, PS],
  ['echo hi | git commit -F -', null],
]);

describe('PR hygiene: gh pr create / edit', () => {
  const reason = (command, tool = 'Bash') => {
    const out = evaluate({ tool_name: tool, tool_input: { command }, cwd: featRepo }, {});
    return out ? out.hookSpecificOutput.permissionDecisionReason : null;
  };
  const q = (s) => `"${s}"`;
  const wf = (name, text) => fs.writeFileSync(path.join(featRepo, name), text);

  const validTitles = [TITLE, 'fix/hooks.v2_x : handle edge', 'chore/release : v3.3.0', 'ci/gh-actions : pin node'];
  for (const t of validTitles) test(`valid title passes in both shells: ${t}`, () => {
    for (const tool of ['Bash', PS]) assert.equal(decide(`gh pr create --title "${t}" --body "${BODY}"`, featRepo, tool), null);
  });

  const badTitles = [
    ['x', 'no type or scope'],
    ['feat: guard', 'old colon style'],
    ['feat/guard: no space before colon', 'missing space before colon'],
    ['Feat/guard : Caps type', 'uppercase type'],
    ['feat/Guard : caps scope', 'uppercase scope'],
    ['feature/guard : unknown type', 'unknown type'],
    ['feat/guard : ', 'empty description'],
  ];
  for (const [t, why] of badTitles) {
    test(`bad title denied in both shells (${why})`, () => {
      for (const tool of ['Bash', PS]) {
        const r = reason(`gh pr create --title ${q(t)} --body ${q(BODY)}`, tool);
        assert.match(r, /PR title/);
        assert.match(r, /<type>\/<scope> : <description>/);
        assert.doesNotMatch(r, /PR body/);
      }
    });
  }
  test('title forms: -t, --title=, and gh pr edit are all checked', () => {
    for (const cmd of ['gh pr create -t x', 'gh pr create --title=x', 'gh pr edit 5 --title x', 'gh pr edit 5 -t x', 'gh pr create -ax -t x']) {
      assert.equal(decide(cmd + ` --body ${q(BODY)}`), 'deny', cmd);
    }
  });

  test('missing headings are named in the deny message', () => {
    const r = reason(`gh pr create --title "${TITLE}" --body ${q(bodyWith(['Summary', 'Changes']))}`);
    assert.match(r, /missing the headings "## Test plan", "## Follow-ups"/);
    assert.doesNotMatch(r, /PR title/);
    assert.match(reason(`gh pr create --title "${TITLE}" --body "just prose"`, PS), /"## Summary", "## Changes", "## Test plan", "## Follow-ups"/);
  });
  test('a single missing heading uses the singular form', () => {
    assert.match(reason(`gh pr edit 5 --body ${q(bodyWith(['Summary', 'Changes', 'Test plan']))}`), /missing the heading "## Follow-ups"\./);
  });
  test('bad title and bad body are both reported, then the retry hint', () => {
    const r = reason('gh pr create --title x --body y');
    assert.match(r, /PR title/);
    assert.match(r, /PR body/);
    assert.match(r, /retry gh pr create/);
  });
  test('heading order, case and CRLF do not matter; a heading buried mid-line does not count', () => {
    const shuffled = ['Follow-ups', 'Test plan', 'Changes', 'Summary'].map((h) => `## ${h.toUpperCase()}\r\ntext\r\n`).join('\r\n');
    assert.equal(decide(`gh pr create --title "${TITLE}" --body ${q(shuffled)}`), null);
    assert.equal(decide(`gh pr create --title "${TITLE}" --body ${q('see ## Summary ## Changes ## Test plan ## Follow-ups')}`), 'deny');
  });

  describe('body from a file or heredoc', () => {
    test('--body-file / -F with headings pass, without headings deny (naming the heading)', () => {
      wf('pr-ok.md', BODY);
      wf('pr-crlf.md', BODY.replace(/\n/g, '\r\n'));
      wf('pr-bad.md', bodyWith(['Summary', 'Changes', 'Test plan']));
      for (const cmd of ['--body-file pr-ok.md', '-F pr-ok.md', '--body-file=pr-ok.md', '--body-file pr-crlf.md']) {
        assert.equal(decide(`gh pr create --title "${TITLE}" ${cmd}`), null, cmd);
      }
      assert.equal(decide(`gh pr edit 5 --body-file pr-ok.md`), null);
      assert.match(reason(`gh pr create --title "${TITLE}" --body-file pr-bad.md`), /"## Follow-ups"/);
      assert.equal(decide(`gh pr edit 5 -F pr-bad.md`), 'deny');
    });
    test('file written by a heredoc earlier in the same command is checked (never touches disk)', () => {
      const mk = (body) => `cat > pr-heredoc.md <<'EOF'\n${body}EOF\ngh pr create --title "${TITLE}" --body-file pr-heredoc.md`;
      assert.equal(decide(mk(BODY)), null);
      assert.match(reason(mk(bodyWith(['Summary']))), /missing the headings "## Changes", "## Test plan", "## Follow-ups"/);
      assert.ok(!fs.existsSync(path.join(featRepo, 'pr-heredoc.md')));
    });
    test('$(cat <<EOF) body is inspected in Bash', () => {
      const mk = (body) => `gh pr create --title "${TITLE}" --body "$(cat <<'EOF'\n${body}EOF\n)"`;
      assert.equal(decide(mk(BODY)), null);
      assert.match(reason(mk(bodyWith(['Summary', 'Changes']))), /"## Test plan"/);
    });
    test('PowerShell here-string body is inspected', () => {
      assert.equal(decide(`gh pr create --title "${TITLE}" --body @"\n${BODY}"@`, featRepo, PS), null);
      assert.equal(decide(`gh pr create --title "${TITLE}" --body @"\nno headings\n"@`, featRepo, PS), 'deny');
    });
    test('attribution in a well-formed PR body is still denied', () => {
      wf('pr-attrib.md', BODY + '\nCo-Authored-By: Claude <noreply@anthropic.com>\n');
      assert.match(reason(`gh pr create --title "${TITLE}" --body-file pr-attrib.md`), /attribution/);
    });
  });

  describe('content that cannot be inspected is allowed', () => {
    const allowed = [
      'gh pr create --fill',
      'gh pr create --fill --title "feat/guard : ok"',
      'gh pr create --web',
      'gh pr edit 5 --add-label bug',
      'gh pr edit 5 --add-label "x" --add-reviewer someone',
      'gh pr edit 5 --remove-label wip',
      'gh pr create -l bug -B develop',
      `gh pr create --title "${TITLE}" --body-file -`,
      `gh pr create --title "${TITLE}" --body-file missing-body.md`,
      'gh pr create --title "$TITLE" --body "$BODY"',
      'gh pr create --title "feat/x : ${DESC}" --body "${BODY}"',
      `gh pr create --title "$(git log -1 --format=%s)" --body ${q(BODY)}`,
      `gh pr create --title "${TITLE}" --body "$(generate-body)"`,
      'gh pr view 5',
    ];
    for (const cmd of allowed) {
      test(`allow: ${cmd.slice(0, 80)}`, () => assert.equal(decide(cmd), null));
    }
    test('PowerShell variables are allowed', () => {
      assert.equal(decide('gh pr create --title $title --body $body', featRepo, PS), null);
      assert.equal(decide('gh pr create --title "$title" --body-file $path', featRepo, PS), null);
    });
    test('a flag value is not mistaken for a title/body', () => {
      assert.equal(decide(`gh pr create --assignee -t --title "${TITLE}" --body ${q(BODY)}`), null);
    });
  });
});

describe('review-cycle cap on Agent / Task', () => {
  const agent = (prompt, tool = 'Agent') => evaluate({ tool_name: tool, tool_input: { prompt } }, {});
  const table = [
    ['CYCLE: 1/3', null],
    ['CYCLE: 3/3', null],
    ['cycle 2/3', null],
    ['CYCLE: n/a (tests)', null],
    ['Review the diff. No cycle marker here.', null],
    ['CYCLE: 4/3', 'deny'],
    ['TASK: fix\nCYCLE:   5 / 3\nPRIOR: F1', 'deny'],
    ['cycle: 4/3', 'deny'],
    ['CYCLE: 2/3\nCYCLE: 4/3', 'deny'],
    ['asserting CYCLE: 4/3 is denied\nCYCLE: 1/3', null],
    ['CYCLE: 2/3 | PRIOR FINDINGS: F1', null],
    ['CYCLE: 4/3 | PRIOR FINDINGS: F1', 'deny'],
  ];
  for (const tool of ['Agent', 'Task']) {
    for (const [prompt, expected] of table) {
      test(`${tool} ${expected || 'allow'}: ${prompt.replace(/\n/g, '\\n')}`, () => {
        const out = agent(prompt, tool);
        assert.equal(out ? out.hookSpecificOutput.permissionDecision : null, expected);
      });
    }
  }
  test('deny reason says to escalate to the user, with the offending cycle', () => {
    const r = agent('CYCLE: 4/3').hookSpecificOutput.permissionDecisionReason;
    assert.match(r, /CYCLE: 4\/3/);
    assert.match(r, /Escalate to the user/);
  });
  describe('user-approved extension', () => {
    const Q = '"yes, go to 5"';
    const ext = [
      ['CYCLE: 4/3\nAUTHORIZATIONS: extend review cap — user: ' + Q, null],
      ['CYCLE: 9/3\nAUTHORIZATIONS: extend review cap — user: ' + Q, null],
      ['CYCLE: 4/3\nAUTHORIZATIONS: extend review cap to 5 — user: ' + Q, null],
      ['CYCLE: 5/3\nAUTHORIZATIONS: extend review cap to 5 — user: ' + Q, null],
      ['CYCLE: 6/3\nAUTHORIZATIONS: extend review cap to 5 — user: ' + Q, 'deny'],
      ['CYCLE: 4/3\nAUTHORIZATIONS: extend review cap', 'deny'],
      ['CYCLE: 4/3\nAUTHORIZATIONS: extend review cap — user: ""', 'deny'],
      ['CYCLE: 4/3\nAUTHORIZATIONS: extend review cap — user: "   "', 'deny'],
      ['CYCLE: 4/3\nAUTHORIZATIONS: extend review cap\nuser said ' + Q, 'deny'],
      ['CYCLE: 4/3\nAUTHORIZATIONS: none\nextend review cap ' + Q, 'deny'],
    ];
    for (const [prompt, expected] of ext) {
      test(`${expected || 'allow'}: ${prompt.replace(/\n/g, '\\n')}`, () => {
        const out = agent(prompt);
        assert.equal(out ? out.hookSpecificOutput.permissionDecision : null, expected);
      });
    }
    test('deny reason names the extension format', () => {
      const r = agent('CYCLE: 4/3\nAUTHORIZATIONS: extend review cap').hookSpecificOutput.permissionDecisionReason;
      assert.match(r, /AUTHORIZATIONS: extend review cap to <k>/);
      assert.match(r, /user: "<quote>"/);
    });
    test('deny past an approved limit says so', () => {
      const r = agent('CYCLE: 6/3\nAUTHORIZATIONS: extend review cap to 5 — user: ' + Q).hookSpecificOutput.permissionDecisionReason;
      assert.match(r, /approved extension to 5/);
    });
  });
  test('missing or non-string prompt and missing tool_input are allowed', () => {
    for (const ti of [undefined, {}, { prompt: 42 }, { prompt: null }, { prompt: ['CYCLE: 9/3'] }]) {
      assert.equal(evaluate({ tool_name: 'Agent', tool_input: ti }, {}), null);
    }
  });
  test('other tools are not subject to the cap', () => {
    assert.equal(evaluate({ tool_name: 'Read', tool_input: { prompt: 'CYCLE: 9/3' } }, {}), null);
    assert.equal(decide('echo "CYCLE: 9/3"'), null);
  });
  test('DOTCLAUDE_GUARD=off disables the cap', () => {
    assert.equal(evaluate({ tool_name: 'Agent', tool_input: { prompt: 'CYCLE: 4/3' } }, { DOTCLAUDE_GUARD: 'off' }), null);
  });
});

describe('non-matching input and escape hatch', () => {
  test('other tools are ignored', () => assert.equal(evaluate({ tool_name: 'Read', tool_input: { file_path: 'x' } }, {}), null));
  test('empty command / missing tool_input', () => {
    assert.equal(decide('   '), null);
    assert.equal(evaluate({ tool_name: 'Bash' }, {}), null);
  });
  test('DOTCLAUDE_GUARD=off disables', () => assert.equal(decide('git push --force origin main', featRepo, 'Bash', { DOTCLAUDE_GUARD: 'off' }), null));
  test('deny reason explains alternative', () => {
    const out = evaluate({ tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, cwd: mainRepo }, {});
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /feature branch/);
  });
});

describe('splitSegments', () => {
  test('keeps quoted separators', () => assert.deepEqual(splitSegments('a "b; c" && d', false), [['a', 'b; c'], ['d']]));
  test('PowerShell backslash is literal', () => assert.deepEqual(splitSegments('git -C C:\\x\\y status', true), [['git', '-C', 'C:\\x\\y', 'status']]));
});

describe('process contract', () => {
  const run = (input, env = {}) => spawnSync(process.execPath, [GUARD], { input, encoding: 'utf8', env: { ...process.env, ...env } });
  test('prints PreToolUse JSON and exits 0', () => {
    const r = run(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push origin main' }, cwd: featRepo }));
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(typeof out.hookSpecificOutput.permissionDecisionReason, 'string');
  });
  test('allowed command prints nothing', () => {
    const r = run(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: featRepo }));
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });
  test('malformed JSON fails open', () => {
    const r = run('{not json');
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /dotclaude guard/);
  });
  test('input over 1 MB fails open', () => {
    const r = run(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push origin main ' + 'x'.repeat(1100000) } }));
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });
});
