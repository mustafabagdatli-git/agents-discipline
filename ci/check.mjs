#!/usr/bin/env node
// Basic checks for this repo, run by CI on every pull request.
//
// What it checks:
//   - Markdown files that start with '---' have front matter that parses as YAML.
//     SKILL.md files, and files matching a pattern in ci/needs-name.txt (one glob
//     per line, relative to the repo root), must also have a non-empty 'name' and
//     'description'. claude-agents lists '*.md' there, so it works under any folder name.
//   - .mjs files pass 'node --check' (syntax only).
//   - Python files compile, where any are left (python3 -m py_compile).
//   - Shell scripts pass 'bash -n' (syntax only); files ending in .test.sh are run.
//   - JSON files parse.
//
// Reads YAML as 1.1, like PyYAML. Needs the yaml package next to this file:  npm install --no-save --prefix ci yaml@2.9.1
// Run locally:  node ci/check.mjs
// Exit code is 1 if anything fails, with one line per problem.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CI = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(CI);
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'archive', 'backups']);
const NEEDS_NAME = new Set(['SKILL.md']);

let YAML;
try {
  YAML = createRequire(path.join(CI, 'package.json'))('yaml');
} catch {
  console.log('the yaml package is missing: npm install --no-save --prefix ci yaml@2.9.1');
  process.exit(1);
}

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}
const all = [...walk(ROOT)];
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');
const ending = (ext) => all.filter((p) => p.endsWith(ext));
// A text file with its line endings made \n, as Python's read_text() gave it (CRLF and lone CR both).
const readText = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n?/g, '\n');
// Why a child process did not finish cleanly: its exit code, the signal that stopped it, or the error.
const howEnded = (r) => (r.error ? r.error.message : r.signal ? `stopped by ${r.signal}` : `exit ${r.status}`);

function frontMatter(text) {
  if (!text.startsWith('---\n')) return null;
  const end = text.indexOf('\n---', 4);
  if (end === -1) throw new Error("front matter has no closing '---'");
  return YAML.parse(text.slice(4, end), { version: '1.1', uniqueKeys: false }) ?? {};
}

// One path part against one glob part, as fnmatch does on Linux (case-sensitive).
function partMatch(name, glob) {
  let rx = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') rx += '.*';
    else if (c === '?') rx += '.';
    else if (c === '[') {
      let j = i + 1;
      if (glob[j] === '!') j++;
      if (glob[j] === ']') j++;
      while (j < glob.length && glob[j] !== ']') j++;
      if (j >= glob.length) { rx += '\\['; continue; }
      let body = glob.slice(i + 1, j);
      const neg = body.startsWith('!');
      if (neg) body = body.slice(1);
      body = body.replace(/[\\[\]]/g, (ch) => '\\' + ch);
      if (!neg && body.startsWith('^')) body = '\\' + body;
      rx += `[${neg ? '^' : ''}${body}]`;
      i = j;
    } else rx += c.replace(/[.*+?^${}()|[\]\\/-]/g, (ch) => '\\' + ch);
  }
  return new RegExp(`^${rx}$`, 's').test(name);
}

const needsNameFile = path.join(CI, 'needs-name.txt');
const NEEDS_NAME_GLOBS = fs.existsSync(needsNameFile)
  ? readText(needsNameFile).split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
  : [];

function isAgentOrSkill(p) {
  const name = path.basename(p);
  if (NEEDS_NAME.has(name) || name === 'README.md') return NEEDS_NAME.has(name);
  const parts = rel(p).split('/');
  return NEEDS_NAME_GLOBS.some((g) => {
    const gp = g.split('/').filter(Boolean);
    return gp.length === parts.length && gp.every((x, i) => partMatch(parts[i], x));
  });
}

const problems = [];

for (const p of ending('.md')) {
  let meta;
  try {
    meta = frontMatter(readText(p));
  } catch (error) {
    problems.push(`${rel(p)}: front matter does not parse (${String(error.message).split('\n')[0]})`);
    continue;
  }
  if (isAgentOrSkill(p)) {
    if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) {
      problems.push(`${rel(p)}: needs front matter with name and description`);
      continue;
    }
    for (const key of ['name', 'description']) {
      if (!String(meta[key] ?? '').trim()) problems.push(`${rel(p)}: front matter is missing '${key}'`);
    }
  }
}

for (const p of ending('.mjs')) {
  const r = spawnSync(process.execPath, ['--check', p], { encoding: 'utf8' });
  if (r.status !== 0) problems.push(`${rel(p)}: syntax error (${(r.stderr || '').trim().split('\n').slice(0, 5).join(' ') || howEnded(r)})`);
}

const py = ending('.py');
if (py.length) {
  const r = spawnSync('python3', ['-c', 'import sys\nfor f in sys.argv[1:]:\n  try: compile(open(f, "rb").read(), f, "exec")\n  except (SyntaxError, ValueError) as e: print(f + "\\t" + str(e).replace("\\n", " "))', ...py], { encoding: 'utf8' });
  if (r.status !== 0) problems.push(`python3 could not compile the ${py.length} .py file(s) left (${(!r.error && (r.stderr || '').trim().slice(-200)) || howEnded(r)})`);
  for (const line of (r.stdout || '').split('\n').filter(Boolean)) {
    const [f, msg] = line.split('\t');
    problems.push(`${rel(f)}: does not compile (${msg})`);
  }
}

for (const p of ending('.sh')) {
  const r = spawnSync('bash', ['-n', p], { encoding: 'utf8' });
  if (r.status !== 0) problems.push(`${rel(p)}: shell syntax error (${(r.stderr || '').trim() || howEnded(r)})`);
  else if (p.endsWith('.test.sh')) {
    const t = spawnSync('bash', [p], { encoding: 'utf8', cwd: path.dirname(p), maxBuffer: 64 * 1024 * 1024 });
    if (t.status !== 0) problems.push(`${rel(p)}: test failed (${howEnded(t)})\n${(t.stdout || '').slice(-800)}${(t.stderr || '').slice(-800)}`);
  }
}

for (const p of ending('.json')) {
  try {
    JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (error) {
    problems.push(`${rel(p)}: invalid JSON (${error.message})`);
  }
}

for (const line of problems) console.log(line);
console.log(`${problems.length} problem(s)`);
process.exitCode = problems.length ? 1 : 0;
