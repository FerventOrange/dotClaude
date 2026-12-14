#!/usr/bin/env node
'use strict';
// dotClaude PreToolUse guard: denies or asks on risky git/gh commands (Bash and PowerShell tools),
// checks gh pr create/edit title and body format, and enforces the review-cycle cap on Agent/Task calls.
// Fails open: any internal error allows the command. Disable with DOTCLAUDE_GUARD=off.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const MAX_BYTES = 1024 * 1024;
// Trailer/footer forms only, matched against message text (not the whole command line).
const ATTRIBUTION = [/^\s*co-authored-by:[^\n]*(claude|noreply@anthropic\.com)/im, /generated with \[claude code\]\(https?:\/\/claude\.(ai|com)/i, /^\s*\u{1F916}\s*generated with/imu];
const CD = new Set(['cd', 'chdir', 'set-location', 'sl']);
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!']);
// Flags whose value is message text. Long flags shared by git and gh; short letters per tool.
const MESSAGE_LONGS = ['--message', '--body', '--title', '--notes', '--subject', '--trailer'];
const MESSAGE_SHORTS = { git: ['m', 'FCct'], gh: ['btn', ''] }; // [message letters, other value-taking letters]
const MESSAGE_CMDS = new Set(['commit', 'tag', 'notes', 'merge', 'pr create', 'pr edit', 'pr comment', 'pr review', 'pr merge',
  'issue create', 'issue edit', 'issue comment', 'release create', 'release edit']);
const MESSAGE_FILE_FLAGS = ['-F', '--file', '--body-file', '--notes-file'];
// PR hygiene (CONTRIBUTING.md): title `<type>/<scope> : <description>`, body with the git-agent sections.
const PR_TITLE = /^(feat|fix|docs|refactor|test|chore|perf|ci|build|style)\/[a-z0-9][a-z0-9._-]* : \S.*/;
const PR_TITLE_FORMAT = '<type>/<scope> : <description> (type: feat|fix|docs|refactor|test|chore|perf|ci|build|style; scope: lowercase [a-z0-9._-])';
const PR_SECTIONS = ['Summary', 'Changes', 'Test plan', 'Follow-ups'];
// Flags of gh pr create/edit that take a value (so the value is never mistaken for a flag).
const PR_VALUE_FLAGS = new Set(['-a', '--assignee', '-B', '--base', '-H', '--head', '-l', '--label', '-m', '--milestone', '-p', '--project',
  '-r', '--reviewer', '-T', '--template', '-R', '--repo', '--add-assignee', '--add-label', '--add-project', '--add-reviewer',
  '--remove-assignee', '--remove-label', '--remove-project', '--remove-reviewer']);
// Shell expansion in a value means its real content is unknown at hook time.
const EXPANSION = /\$[({A-Za-z_]/;
// `$(cat <<'EOF' ... EOF)` inside a quoted argument: the inner text is the real content.
const CAT_HEREDOC = /^\s*\$\(\s*cat\s*<<-?\s*(['"]?)(\w+)\1[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\2[ \t]*\r?\n?\s*\)\s*$/;
// Review-cycle cap: delegation prompts carry `CYCLE: <n>/<m>`.
const CYCLE = /^[ \t]*CYCLE[ \t]*:[ \t]*(\d+)[ \t]*\/[ \t]*(\d+)/gim;
const MAX_CYCLES = 3;
const EXTEND_LINE = /^[ \t]*AUTHORIZATIONS[ \t]*:.*\bextend review cap\b.*$/gim;
const QUOTED = /"[^"\n]*\S[^"\n]*"/;
const GH_API_RISKY_PATH = /^\/?repos\/[^/]+\/[^/]+(\/(branches|rulesets|git\/refs|collaborators|hooks|environments|actions|keys|pages)(\/.*)?)?\/?$/;

// ---- tokenizer: split into segments on unquoted && || ; | & ( ) newlines; strip quotes ----
// Each segment is a word array; non-enumerable `bodies` (heredoc text)
// and `redirects` (redirection targets) are attached when present.
const meta = (w, k) => { if (!w[k]) Object.defineProperty(w, k, { value: [], enumerable: false }); return w[k]; };

function splitSegments(cmd, ps) {
  const esc = ps ? '`' : '\\';
  const segs = [];
  let words = [], word = null, heredocs = [], wantDelim = false, skipNext = false;
  const add = (s) => { word = (word === null ? '' : word) + s; };
  const endWord = () => {
    if (word === null) return;
    if (skipNext) { skipNext = false; meta(words, 'redirects').push(word); }
    else if (wantDelim) { heredocs.push({ delim: word, seg: words }); wantDelim = false; }
    else words.push(word);
    word = null;
  };
  const endSeg = () => { endWord(); if (words.length) segs.push(words); words = []; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i], n = cmd[i + 1];
    if (c === "'") {
      let j = i + 1, s = '';
      for (; j < cmd.length; j++) {
        if (cmd[j] === "'") { if (ps && cmd[j + 1] === "'") { s += "'"; j++; continue; } break; }
        s += cmd[j];
      }
      add(s); i = j;
    } else if (c === '"') {
      let j = i + 1, s = '';
      for (; j < cmd.length && cmd[j] !== '"'; j++) {
        if (cmd[j] === esc && j + 1 < cmd.length) { j++; if (!ps && !'"\\$`\n'.includes(cmd[j])) s += '\\'; else if (ps && cmd[j] === 'n') { s += '\n'; continue; } }
        s += cmd[j];
      }
      add(s); i = j;
    } else if (ps && c === '@' && (n === '"' || n === "'") && /^\r?\n/.test(cmd.slice(i + 2, i + 4))) {
      const close = '\n' + n + '@', end = cmd.indexOf(close, i + 2);
      add(cmd.slice(i + 2, end < 0 ? cmd.length : end).replace(/^\r?\n/, ''));
      i = end < 0 ? cmd.length : end + close.length - 1;
    } else if (c === esc) {
      if (n === '\n') i++;
      else if (n === '\r' && cmd[i + 2] === '\n') i += 2;
      else if (n !== undefined) { add(n); i++; }
    } else if (c === '#' && word === null) {
      while (i + 1 < cmd.length && cmd[i + 1] !== '\n') i++;
    } else if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
    } else if (c === '\n') {
      endWord();
      let pos = i + 1; // heredoc bodies are data: attach to their segment, never parse as commands
      for (const h of heredocs) {
        const lines = [];
        while (pos < cmd.length) {
          let e = cmd.indexOf('\n', pos); if (e < 0) e = cmd.length;
          const line = cmd.slice(pos, e).replace(/\r$/, ''); pos = e + 1;
          if (line.replace(/^\t+/, '') === h.delim) break;
          lines.push(line);
        }
        meta(h.seg, 'bodies').push(lines.join('\n'));
      }
      heredocs = []; i = pos - 1;
      endSeg();
    } else if (!ps && c === '<' && n === '<') {
      endWord();
      i++; if (cmd[i + 1] === '-') i++; wantDelim = true;
    } else if (c === '>' || c === '<') {
      if (word !== null && /^[\d*]*$/.test(word)) word = null; // fd prefix like 2> or PowerShell *>
      endWord();
      while ('>|'.includes(cmd[i + 1] || 'x')) i++;
      if (cmd[i + 1] === '&') { i++; if (/[\d-]/.test(cmd[i + 1] || '')) { i++; continue; } }
      skipNext = true; // next word is the redirection target
    } else if (c === '&') {
      if (n === '>') continue; // &> redirection
      if (n === '&') i++;
      endSeg();
    } else if (c === ';' || c === '|' || c === '(' || c === ')') {
      if (c === '|' && (n === '|' || n === '&')) i++;
      endSeg();
    } else {
      add(c);
    }
  }
  endSeg();
  return segs;
}

// ---- helpers ----
const normProg = (w) => w.split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat)$/, '');

function toPath(base, p) {
  if (p === '~' || /^~[\\/]/.test(p)) p = path.join(os.homedir(), p.slice(1));
  if (process.platform === 'win32') p = p.replace(/^\/([a-zA-Z])(?=\/|$)/, '$1:'); // Git Bash /c/... paths
  return path.resolve(base, p);
}

// True if a long flag (or --flag=value) or a short letter inside a short-flag cluster is present.
function hasFlag(args, longs, short = '', valueShorts = '') {
  for (const a of args) {
    if (a === '--') break;
    if (longs.some((l) => a === l || a.startsWith(l + '='))) return true;
    if (short && /^-[A-Za-z]+$/.test(a)) {
      for (const ch of a.slice(1)) { if (ch === short) return true; if (valueShorts.includes(ch)) break; }
    }
  }
  return false;
}

function flagValues(args, flags) {
  const out = [];
  args.forEach((a, i) => {
    for (const f of flags) {
      if (a === f && args[i + 1] !== undefined) out.push(args[i + 1]);
      else if (f.startsWith('--') && a.startsWith(f + '=')) out.push(a.slice(f.length + 1));
      else if (!f.startsWith('--') && a.startsWith(f) && a.length > f.length) out.push(a.slice(f.length));
    }
  });
  return out;
}

// Values of message-text flags (-m/--message, --body, --title, ...), including short clusters like -am "x".
function messageValues(args, tool) {
  const [shorts, valueShorts] = MESSAGE_SHORTS[tool];
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    const long = MESSAGE_LONGS.find((l) => a === l || a.startsWith(l + '='));
    if (long) {
      if (a !== long) out.push(a.slice(long.length + 1));
      else if (args[i + 1] !== undefined) out.push(args[++i]);
    } else if (/^-[A-Za-z]/.test(a)) {
      for (let k = 1; k < a.length; k++) {
        if (shorts.includes(a[k])) {
          if (k + 1 < a.length) out.push(a.slice(k + 1));
          else if (args[i + 1] !== undefined) out.push(args[++i]);
          break;
        }
        if (valueShorts.includes(a[k])) { if (k + 1 === a.length) i++; break; }
      }
    }
  }
  return out;
}

const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

function git(dir, args) {
  try {
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
  } catch { return null; }
}

function repo(state, dir) {
  if (!state.repos[dir]) {
    const r = { branch: git(dir, ['symbolic-ref', '--short', 'HEAD']), defaults: new Set(['main', 'master']) };
    const head = git(dir, ['rev-parse', '--abbrev-ref', 'origin/HEAD']);
    if (head && head.startsWith('origin/')) r.defaults.add(head.slice(7));
    state.repos[dir] = r;
  }
  return state.repos[dir];
}

const isControl = (args) => args.some((a) => ['--abort', '--continue', '--skip', '--quit'].includes(a));

function parsePush(c) {
  const valueOpts = ['--repo', '-o', '--push-option', '--receive-pack', '--exec'];
  const pos = [];
  let force = hasFlag(c.args, ['--force', '--force-with-lease'], 'f');
  let deletes = hasFlag(c.args, ['--delete', '--mirror'], 'd');
  for (let i = 0; i < c.args.length; i++) {
    const a = c.args[i];
    if (a === '--') { pos.push(...c.args.slice(i + 1)); break; }
    if (valueOpts.includes(a)) i++;
    else if (!a.startsWith('-')) pos.push(a);
  }
  const dsts = [];
  for (let spec of pos.slice(1)) {
    if (spec.startsWith('+')) { force = true; spec = spec.slice(1); }
    if (spec.startsWith(':')) deletes = true;
    let dst = spec.includes(':') ? spec.slice(spec.indexOf(':') + 1) : spec;
    if (dst === 'HEAD') dst = c.branch() || '';
    dsts.push(dst.replace(/^refs\/heads\//, ''));
  }
  if (pos.length < 2 && !hasFlag(c.args, ['--all', '--tags', '--mirror'])) dsts.push(c.branch() || '');
  const hitsDefault = dsts.find((d) => d && c.defaults().has(d));
  return { force, deletes, hitsDefault };
}

function ghApiRisky(args) {
  const method = (flagValues(args, ['-X', '--method'])[0] || '').toUpperCase();
  if (!['DELETE', 'PUT', 'PATCH'].includes(method)) return false;
  const valueOpts = ['-X', '--method', '-f', '-F', '--field', '--raw-field', '-H', '--header', '--input', '-q', '--jq', '-t', '--template', '--hostname', '--cache', '-p', '--preview'];
  let endpoint = null;
  for (let i = 0; i < args.length && endpoint === null; i++) {
    if (valueOpts.includes(args[i])) i++;
    else if (!args[i].startsWith('-')) endpoint = args[i];
  }
  const p = (endpoint || '').replace(/^https?:\/\/[^/]+/, '').split('?')[0];
  return GH_API_RISKY_PATH.test(p) && `gh api ${method} ${p} changes repository settings, branches, or protection. Confirm with the user first.`;
}

// ---- PR hygiene: gh pr create / gh pr edit ----
// Explicit --title/-t, --body/-b and --body-file/-F values (attached or separate), skipping other flags' values.
function prFields(args) {
  const out = { titles: [], bodies: [], bodyFiles: [] };
  const LONG = { '--title': 'titles', '--body': 'bodies', '--body-file': 'bodyFiles' };
  const SHORT = { t: 'titles', b: 'bodies', F: 'bodyFiles' };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    const eq = a.indexOf('=');
    const name = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a;
    if (LONG[name]) {
      if (name !== a) out[LONG[name]].push(a.slice(eq + 1));
      else if (args[i + 1] !== undefined) out[LONG[name]].push(args[++i]);
    } else if (/^-[A-Za-z]/.test(a) && SHORT[a[1]]) {
      if (a.length > 2) out[SHORT[a[1]]].push(a.slice(2));
      else if (args[i + 1] !== undefined) out[SHORT[a[1]]].push(args[++i]);
    } else if (PR_VALUE_FLAGS.has(a)) i++;
  }
  return out;
}

// Real text of a value, or null when it can't be known (shell/PowerShell expansion).
function literal(v) {
  const m = CAT_HEREDOC.exec(v);
  if (m) return m[3];
  return EXPANSION.test(v) ? null : v;
}

function prHygiene(c, state) {
  const f = prFields(c.args);
  const reasons = [];
  for (const t of f.titles) {
    const v = literal(t);
    if (v !== null && !PR_TITLE.test(v)) reasons.push(`PR title "${v.slice(0, 120)}" does not match the required format ${PR_TITLE_FORMAT}, e.g. "feat/guard : check pr titles".`);
  }
  const bodies = f.bodies.map(literal);
  for (const p of f.bodyFiles) {
    if (p === '-') continue; // stdin: content not inspectable here
    const file = toPath(c.dir, p);
    const w = state.writes.filter((x) => samePath(x.file, file)).pop(); // written earlier in this same command
    if (w) { bodies.push(w.text); continue; }
    try { if (fs.statSync(file).size < MAX_BYTES) bodies.push(fs.readFileSync(file, 'utf8')); } catch { /* unreadable: allow */ }
  }
  for (const b of bodies) {
    if (b === null) continue;
    const missing = PR_SECTIONS.filter((h) => !new RegExp(`^##[ \\t]+${h}[ \\t]*\\r?$`, 'im').test(b));
    if (missing.length) reasons.push(`PR body is missing the heading${missing.length > 1 ? 's' : ''} ${missing.map((h) => '"## ' + h + '"').join(', ')}. The body must contain the sections ${PR_SECTIONS.map((h) => '"## ' + h + '"').join(', ')}, each on its own line.`);
  }
  return reasons.length ? reasons.join(' ') + ` Fix it and retry gh ${c.sub}.` : false;
}

// ---- rules: first matching tool+sub, check returns a reason string when it fires ----
const RULES = [
  { decision: 'deny', tool: 'git', subs: ['commit'], check: (c) => c.onDefault() && `Committing directly to the default branch '${c.branch()}' is blocked. Create a feature branch first (git switch -c feat/<name>), commit there, and open a PR.` },
  { decision: 'deny', tool: 'git', subs: ['commit', 'push'], check: (c) => hasFlag(c.args, ['--no-verify'], c.sub === 'commit' ? 'n' : '', 'mFCct') && `--no-verify bypasses the repo's hooks. Fix the hook failure and retry without it.` },
  { decision: 'deny', tool: 'git', subs: ['push'], check: (c) => { const p = c.push(); return p.hitsDefault && `${p.force ? 'Force-pushing' : 'Pushing'} to the default branch '${p.hitsDefault}' is blocked. Push a feature branch and open a PR instead.`; } },
  { decision: 'ask', tool: 'git', subs: ['push'], check: (c) => c.push().force && 'Force push rewrites remote history on a non-default branch. Confirm with the user (prefer --force-with-lease).' },
  { decision: 'ask', tool: 'git', subs: ['push'], check: (c) => c.push().deletes && 'This push deletes remote refs (branch or tag). Confirm with the user first.' },
  { decision: 'ask', tool: 'git', subs: ['reset'], check: (c) => c.args.includes('--hard') && 'git reset --hard discards uncommitted work. Confirm with the user, or use git stash.' },
  { decision: 'ask', tool: 'git', subs: ['clean'], check: (c) => hasFlag(c.args, ['--force'], 'f') && 'git clean -f permanently deletes untracked files. Confirm with the user, or preview with git clean -n.' },
  { decision: 'ask', tool: 'git', subs: ['checkout', 'restore'], check: (c) => c.args.includes('.') && !(c.sub === 'restore' && hasFlag(c.args, ['--staged'], 'S') && !hasFlag(c.args, ['--worktree'], 'W')) && `git ${c.sub} . discards all working-tree changes. Confirm with the user, or use git stash.` },
  { decision: 'ask', tool: 'git', subs: ['merge'], check: (c) => c.onDefault() && !isControl(c.args) && `Merging into the default branch '${c.branch()}' locally bypasses PR review. Confirm with the user.` },
  { decision: 'ask', tool: 'git', subs: ['rebase'], check: (c) => c.onDefault() && !isControl(c.args) && `Rebasing the default branch '${c.branch()}' rewrites shared history. Confirm with the user.` },
  { decision: 'ask', tool: 'git', subs: ['tag'], check: (c) => hasFlag(c.args, ['--delete'], 'd') && 'Deleting a tag. Confirm with the user first.' },
  { decision: 'ask', tool: 'git', subs: ['branch'], check: (c) => (hasFlag(c.args, [], 'D') || (hasFlag(c.args, ['--delete'], 'd') && hasFlag(c.args, ['--force'], 'f'))) && 'git branch -D force-deletes a local branch even if unmerged. Confirm with the user, or use git branch -d.' },
  { decision: 'ask', tool: 'git', subs: ['worktree'], check: (c) => c.args[0] === 'remove' && hasFlag(c.args, ['--force'], 'f') && 'git worktree remove --force discards uncommitted changes in that worktree. Confirm with the user.' },
  { decision: 'deny', tool: 'gh', subs: ['pr create', 'pr edit'], check: (c) => prHygiene(c, c.state) },
  { decision: 'ask', tool: 'gh', subs: ['pr merge'], check: () => 'Merging a PR requires explicit user approval.' },
  { decision: 'ask', tool: 'gh', subs: ['release create', 'release delete'], check: (c) => `gh ${c.sub} publishes or removes a release. Confirm with the user.` },
  { decision: 'ask', tool: 'gh', subs: ['repo edit', 'repo delete'], check: (c) => `gh ${c.sub} changes or removes the repository. Confirm with the user.` },
  { decision: 'ask', tool: 'gh', subs: ['api'], check: (c) => ghApiRisky(c.args) },
];

function trackBranch(c) {
  const a = c.args;
  let name = null;
  const create = a.findIndex((x) => (c.sub === 'checkout' ? ['-b', '-B'] : ['-c', '-C', '--create']).includes(x));
  if (create >= 0) name = a[create + 1];
  else if (c.sub === 'switch') name = a.find((x) => !x.startsWith('-'));
  else if (c.sub === 'checkout' && !a.includes('--') && a.length === 1 && c.defaults().has(a[0])) name = a[0];
  if (name) repo(c.state, c.dir).branch = name;
}

function analyze(cmd, ps, state) {
  for (const seg of splitSegments(cmd, ps)) {
    if (seg.bodies && seg.redirects) { // e.g. cat > body.md <<'EOF' ... EOF, later used via --body-file
      for (const t of seg.redirects) state.writes.push({ file: toPath(state.cwd, t), text: seg.bodies.join('\n') });
    }
    const argv = seg.slice(Math.max(0, seg.findIndex((w) => !KEYWORDS.has(w) && !/^[A-Za-z_]\w*=/.test(w)))); // strip VAR=x and shell keyword prefixes
    if (!argv.length) continue;
    const prog = normProg(argv[0]);
    if (CD.has(prog)) {
      const t = argv.slice(1).find((x) => !x.startsWith('-'));
      if (t !== '-') state.cwd = toPath(state.cwd, t || os.homedir());
      continue;
    }
    let c;
    if (prog === 'git') {
      let dir = state.cwd, i = 1;
      while (i < argv.length && argv[i].startsWith('-')) {
        if (argv[i] === '-C') dir = toPath(dir, argv[i + 1] || '.');
        i += ['-C', '-c', '--git-dir', '--work-tree'].includes(argv[i]) ? 2 : 1;
      }
      c = { tool: 'git', sub: argv[i], group: argv[i], args: argv.slice(i + 1), dir };
    } else if (prog === 'gh') {
      c = { tool: 'gh', sub: `${argv[1]} ${argv[2]}`, group: argv[1], args: argv.slice(2), dir: state.cwd };
    } else continue;
    c.state = state;
    c.branch = () => repo(state, c.dir).branch;
    c.defaults = () => repo(state, c.dir).defaults;
    c.onDefault = () => !!c.branch() && c.defaults().has(c.branch());
    let pushInfo = null;
    c.push = () => pushInfo || (pushInfo = parsePush(c));
    for (const r of RULES) {
      if (r.tool !== c.tool || !(r.subs.includes(c.sub) || r.subs.includes(c.group))) continue;
      const reason = r.check(c);
      if (reason) state.hits.push({ decision: r.decision, reason });
    }
    if (MESSAGE_CMDS.has(c.sub)) {
      state.texts.push(...messageValues(c.args, c.tool), ...(seg.bodies || [])); // -F - <<'EOF': body is in seg.bodies
      for (const f of flagValues(c.args, MESSAGE_FILE_FLAGS)) {
        const p = toPath(c.dir, f);
        state.files.push(p);
        for (const w of state.writes) if (samePath(w.file, p)) state.texts.push(w.text);
      }
    }
    if (c.tool === 'git' && (c.sub === 'checkout' || c.sub === 'switch')) trackBranch(c);
  }
}

function hasAttribution(messages, files) {
  const texts = [...messages];
  for (const f of files) {
    try { if (fs.statSync(f).size < MAX_BYTES) texts.push(fs.readFileSync(f, 'utf8')); } catch { /* missing file: ignore */ }
  }
  return texts.some((t) => ATTRIBUTION.some((re) => re.test(t)));
}

// Agent/Task: deny a delegation whose prompt says CYCLE: n/m with n over the cap. Anything else passes.
function cycleCap(toolInput) {
  const prompt = toolInput && toolInput.prompt;
  if (typeof prompt !== 'string') return null;
  let over = null;
  for (const m of prompt.matchAll(CYCLE)) if (Number(m[1]) > MAX_CYCLES && (!over || Number(m[1]) > Number(over[1]))) over = m;
  if (!over) return null;
  // A user-approved extension: an AUTHORIZATIONS line with "extend review cap" and a quoted user approval.
  let allowed = false;
  let limit = 0;
  for (const line of prompt.match(EXTEND_LINE) || []) {
    if (!QUOTED.test(line)) continue;
    const to = /\bextend review cap\s+to\s+(\d+)/i.exec(line);
    if (!to) { allowed = true; limit = Infinity; break; }
    allowed = true;
    limit = Math.max(limit, Number(to[1]));
  }
  if (allowed && Number(over[1]) <= limit) return null;
  return `The ${MAX_CYCLES}-cycle review cap is reached (prompt says CYCLE: ${over[1]}/${over[2]}${allowed ? `, beyond the approved extension to ${limit}` : ''}). Do not delegate another review/fix cycle. Escalate to the user with the open findings (ids and summaries) and the options (e.g. accept as is, fix specific findings, change scope, or abandon). Extending the cap needs the user's explicit approval, quoted on an \`AUTHORIZATIONS: extend review cap to <k> — user: "<quote>"\` line in the prompt.`;
}

const deny = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'dotClaude guard: ' + reason } });

function evaluate(input, env = process.env) {
  if (String(env.DOTCLAUDE_GUARD || '').toLowerCase() === 'off') return null;
  if (!input) return null;
  if (input.tool_name === 'Agent' || input.tool_name === 'Task') {
    const reason = cycleCap(input.tool_input);
    return reason ? deny(reason) : null;
  }
  if (input.tool_name !== 'Bash' && input.tool_name !== 'PowerShell') return null;
  const cmd = input.tool_input && input.tool_input.command;
  if (typeof cmd !== 'string' || !cmd.trim()) return null;
  const state = { cwd: input.cwd || process.cwd(), repos: {}, hits: [], texts: [], files: [], writes: [] };
  analyze(cmd, input.tool_name === 'PowerShell', state);
  if (hasAttribution(state.texts, state.files)) {
    state.hits.push({ decision: 'deny', reason: 'Claude attribution (a Co-Authored-By: Claude trailer or a "Generated with [Claude Code]" footer) is not allowed in commit messages or PR/issue text. Remove it and retry.' });
  }
  const denies = state.hits.filter((h) => h.decision === 'deny');
  const pick = denies.length ? denies : state.hits;
  if (!pick.length) return null;
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: denies.length ? 'deny' : 'ask',
      permissionDecisionReason: 'dotClaude guard: ' + [...new Set(pick.map((h) => h.reason))].join(' '),
    },
  };
}

function main() {
  const chunks = [];
  let size = 0, done = false;
  const finish = () => {
    if (done) return;
    done = true;
    try {
      const raw = Buffer.concat(chunks).toString('utf8');
      const out = raw.trim() ? evaluate(JSON.parse(raw)) : null;
      if (out) process.stdout.write(JSON.stringify(out) + '\n');
    } catch (e) {
      process.stderr.write(`dotclaude guard: ${e && e.message} (allowing)\n`);
    }
  };
  process.stdin.on('data', (d) => {
    size += d.length;
    if (size > MAX_BYTES && !done) { done = true; process.stderr.write('dotclaude guard: input over 1 MB (allowing)\n'); process.stdin.destroy(); return; }
    chunks.push(d);
  });
  process.stdin.on('end', finish);
  process.stdin.on('error', () => { done = true; });
}

if (require.main === module) main();
module.exports = { evaluate, splitSegments };
