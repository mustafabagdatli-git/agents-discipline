// Python regex source -> JS RegExp, so patterns written for Python's `re` (the Check cells in
// decided.md) keep meaning the same thing in Node.
//
// Covered: \w \W \d \D \b \B (Unicode, as Python 3 str patterns; ASCII under the a flag), \A \Z,
// Python's ^ $ and . (with and without m and s), (?P<name>...) and (?P=name), (?#...) comments,
// leading global flags (?aimsx) and scoped flags (?i:...), (?-i:...), \W and friends inside
// [...], \x \u \U and octal escapes. Anything else Python allows but this can't express
// (\N{...}, conditional groups, the L flag, a backreference under the i flag) throws, so the
// checker reports the pattern instead of guessing.
//
// The result uses the v flag, so a class can hold a nested class ([a\W] -> [a[^\p{L}\p{N}_]]).
// No flag but v is passed to JS: ^ $ and . are written out to match Python's m and s, and under
// the i flag every letter is written out with the letters Python's re counts as the same
// (caseGroup), because JS folds case by other rules (dotless ı, dotted İ, the Kelvin sign under a).

const hex = (cp) => `\\u{${cp.toString(16)}}`;
const lit = (ch) => (/[A-Za-z0-9_]/.test(ch) || ch.codePointAt(0) > 0x7f && /[\p{L}\p{N}]/u.test(ch) ? ch : hex(ch.codePointAt(0)));
const SPECIAL = '\\^$.|?*+()[]{}';

function wordClass(ascii) { return ascii ? 'A-Za-z0-9_' : '\\p{L}\\p{N}_'; }
// Python's \s: what str.isspace() calls space (ASCII only under the a flag).
function spaceClass(ascii) {
  return ascii ? '\\t\\n\\v\\f\\r\\x20' : '\\t\\n\\v\\f\\r\\x1c-\\x1f\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
}

// Python's re under the i flag: a character d matches c when lower(d) is lower(c) or one of the
// extra cases Python adds (Lib/re/_casefix.py, Python 3.13), lower() being the simple one-to-one
// lowercase. Under the a flag only ASCII letters fold.
const EXTRA = {
  0x69: [0x131], 0x73: [0x17f], 0xb5: [0x3bc], 0x131: [0x69], 0x17f: [0x73], 0x345: [0x3b9, 0x1fbe],
  0x390: [0x1fd3], 0x3b0: [0x1fe3], 0x3b2: [0x3d0], 0x3b5: [0x3f5], 0x3b8: [0x3d1], 0x3b9: [0x345, 0x1fbe],
  0x3ba: [0x3f0], 0x3bc: [0xb5], 0x3c0: [0x3d6], 0x3c1: [0x3f1], 0x3c2: [0x3c3], 0x3c3: [0x3c2],
  0x3c6: [0x3d5], 0x3d0: [0x3b2], 0x3d1: [0x3b8], 0x3d5: [0x3c6], 0x3d6: [0x3c0], 0x3f0: [0x3ba],
  0x3f1: [0x3c1], 0x3f5: [0x3b5], 0x432: [0x1c80], 0x434: [0x1c81], 0x43e: [0x1c82], 0x441: [0x1c83],
  0x442: [0x1c84, 0x1c85], 0x44a: [0x1c86], 0x463: [0x1c87], 0x1c80: [0x432], 0x1c81: [0x434],
  0x1c82: [0x43e], 0x1c83: [0x441], 0x1c84: [0x442, 0x1c85], 0x1c85: [0x442, 0x1c84], 0x1c86: [0x44a],
  0x1c87: [0x463], 0x1c88: [0xa64b], 0x1e61: [0x1e9b], 0x1e9b: [0x1e61], 0x1fbe: [0x345, 0x3b9],
  0x1fd3: [0x390], 0x1fe3: [0x3b0], 0xa64b: [0x1c88], 0xfb05: [0xfb06], 0xfb06: [0xfb05],
};
// JS's toLowerCase is the full mapping; it differs from the simple one only for U+0130 (İ -> i).
const lower = (d) => {
  if (d === 0x130) return 0x69;
  const a = [...String.fromCodePoint(d).toLowerCase()];
  return a.length === 1 ? a[0].codePointAt(0) : d;
};
let byLower = null; // lower(d) -> every d with that lower, built once (~80 ms) on first use
function withLower(t) {
  if (!byLower) {
    byLower = new Map();
    for (let d = 0; d < 0x110000; d++) {
      if (d >= 0xd800 && d < 0xe000) continue;
      const l = lower(d);
      if (l !== d) { if (!byLower.has(l)) byLower.set(l, [l]); byLower.get(l).push(d); }
    }
  }
  return byLower.get(t) ?? [t];
}
export function caseGroup(cp, ascii) {
  if (ascii) {
    const ch = String.fromCodePoint(cp);
    return /^[A-Za-z]$/.test(ch) ? [ch.toLowerCase().codePointAt(0), ch.toUpperCase().codePointAt(0)] : [cp];
  }
  const l = lower(cp);
  return [...new Set([cp, ...[l, ...(EXTRA[l] ?? [])].flatMap(withLower)])];
}
const BACKREF_I = 'a backreference under the i flag is not supported: Python compares it ignoring case by its own rules, JavaScript would not; match the text without a backreference instead';

export function translate(src, startFlags = '') {
  const flags = new Set(startFlags.replace(/[gyd]/g, ''));
  let i = 0;
  const cps = [...src];
  const at = (k) => cps[k];
  const rest = (k) => cps.slice(k).join('');
  // Leading global flags: (?aimsx) at the very start, possibly several.
  for (;;) {
    const m = /^\(\?([aiLmsux]+)\)/.exec(rest(i));
    if (!m) break;
    if (m[1].includes('L')) throw new SyntaxError('the L flag is not supported');
    for (const f of m[1]) flags.add(f);
    i += [...m[0]].length;
  }
  const scopes = [{ i: flags.has('i'), m: flags.has('m'), s: flags.has('s'), x: flags.has('x'), a: flags.has('a') }];
  const cur = () => scopes.at(-1);
  let out = '';

  // One escaped character inside a class, the backslash at k-1 and its letter at k:
  // [code point, index after it]. Shared by both ends of a range.
  const charEscape = (k) => {
    const n = at(k);
    if (n === undefined) throw new SyntaxError('bad escape (end of pattern)');
    const hexDigits = (len, name) => { const h = rest(k + 1).slice(0, len); if (!new RegExp(`^[0-9a-fA-F]{${len}}$`).test(h)) throw new SyntaxError(`bad \\${name} escape`); return [parseInt(h, 16), k + 1 + len]; };
    if (n === 'x') return hexDigits(2, 'x');
    if (n === 'u') return hexDigits(4, 'u');
    if (n === 'U') return hexDigits(8, 'U');
    const simple = { n: 10, t: 9, r: 13, f: 12, v: 11, a: 7, b: 8 };
    if (n in simple) return [simple[n], k + 1];
    if (/[0-7]/.test(n)) { let o = n, j = k + 1; while (o.length < 3 && /[0-7]/.test(at(j) || '')) o += at(j++); return [parseInt(o, 8), j]; }
    if (/[A-Za-z0-9]/.test(n)) throw new SyntaxError(`bad escape \\${n}`);
    return [n.codePointAt(0), k + 1];
  };
  const classBody = (start) => {
    // Returns [jsClass, nextIndex]. start points just past '['.
    let k = start, neg = false;
    if (at(k) === '^') { neg = true; k++; }
    const items = [];
    let first = true;
    while (k < cps.length && (at(k) !== ']' || first)) {
      first = false;
      let piece;
      if (at(k) === '\\') {
        const n = at(k + 1);
        if (n === undefined) throw new SyntaxError('bad escape (end of pattern)');
        k += 2;
        const ascii = cur().a;
        if (n === 'w') piece = { set: wordClass(ascii) };
        else if (n === 'W') piece = { set: `[^${wordClass(ascii)}]` };
        else if (n === 'd') piece = { set: ascii ? '0-9' : '\\p{Nd}' };
        else if (n === 'D') piece = { set: ascii ? '[^0-9]' : '\\P{Nd}' };
        else if (n === 's') piece = { set: spaceClass(ascii) };
        else if (n === 'S') piece = { set: `[^${spaceClass(ascii)}]` };
        else { let cp; [cp, k] = charEscape(k - 1); piece = { cp }; }
      } else {
        piece = { cp: at(k).codePointAt(0) };
        k++;
      }
      // a range a-z
      if (piece.cp !== undefined && at(k) === '-' && at(k + 1) !== undefined && at(k + 1) !== ']') {
        let endCp;
        if (at(k + 1) === '\\') [endCp, k] = charEscape(k + 2);
        else { endCp = at(k + 1).codePointAt(0); k += 2; }
        if (Number.isNaN(endCp) || endCp < piece.cp) throw new SyntaxError('bad character range');
        items.push({ lo: piece.cp, hi: endCp });
      } else items.push(piece);
    }
    if (at(k) !== ']') throw new SyntaxError('unterminated character set');
    let body = '';
    for (const it of items) {
      if (it.set) body += it.set.startsWith('[') ? it.set : it.set;
      else if (it.lo !== undefined) {
        body += `${hex(it.lo)}-${hex(it.hi)}`;
        if (cur().i) {
          // the letters Python counts as the same as one in the range
          const extra = new Set();
          for (let x = it.lo; x <= it.hi; x++) {
            if (x >= 0xd800 && x < 0xe000) continue;
            for (const d of caseGroup(x, cur().a)) if (d < it.lo || d > it.hi) extra.add(d);
          }
          for (const d of [...extra].sort((a, b) => a - b)) body += hex(d);
        }
      } else {
        body += cur().i ? caseGroup(it.cp, cur().a).map(hex).join('') : lit(String.fromCodePoint(it.cp));
      }
    }
    return [`[${neg ? '^' : ''}${body}]`, k + 1];
  };

  // One character outside a class: under the i flag, every character Python counts as the same.
  const emit = (cp, sc) => {
    if (!sc.i) return lit(String.fromCodePoint(cp));
    const g = caseGroup(cp, sc.a);
    return g.length > 1 ? `[${g.map(hex).join('')}]` : lit(String.fromCodePoint(cp));
  };
  const groupStack = [];
  // JS lets a backreference to a group that took no part match the empty string; Python fails the
  // match. Track which capture groups may take no part (inside an alternation, a negative
  // lookaround, or a repeat that allows zero) and refuse backreferences to them.
  const frames = [{ alt: false, groups: [], own: null, neg: false }];
  const optional = new Set();
  const names = new Map();
  const refs = [];
  let groupCount = 0;
  const open = (capture, name, neg = false) => {
    let own = null;
    if (capture) { own = ++groupCount; if (name) names.set(name, own); for (const f of frames) f.groups.push(own); }
    frames.push({ alt: false, groups: [], own, neg });
  };
  while (i < cps.length) {
    const c = at(i);
    const sc = cur();
    if (sc.x) {
      if (/[\t\n\v\f\r ]/.test(c)) { i++; continue; }
      if (c === '#') { while (i < cps.length && at(i) !== '\n') i++; continue; }
    }
    if (c === '\\') {
      const n = at(i + 1);
      if (n === undefined) throw new SyntaxError('bad escape (end of pattern)');
      i += 2;
      const W = wordClass(sc.a);
      if (n === 'w') out += `[${W}]`;
      else if (n === 'W') out += `[^${W}]`;
      else if (n === 'd') out += sc.a ? '[0-9]' : '\\p{Nd}';
      else if (n === 'D') out += sc.a ? '[^0-9]' : '\\P{Nd}';
      else if (n === 's') out += `[${spaceClass(sc.a)}]`;
      else if (n === 'S') out += `[^${spaceClass(sc.a)}]`;
      else if (n === 'b') out += `(?:(?<=[${W}])(?![${W}])|(?<![${W}])(?=[${W}]))`;
      else if (n === 'B') out += `(?:(?<=[^])|(?=[^]))(?:(?<=[${W}])(?=[${W}])|(?<![${W}])(?![${W}]))`; // never matches an empty string, as in Python
      else if (n === 'A') out += '(?<![^])';
      else if (n === 'Z') out += '(?![^])';
      else if (/[xuUntrfva0]/.test(n)) { let cp; [cp, i] = charEscape(i - 1); out += emit(cp, sc); }
      else if (/[1-7]/.test(n) && /^[0-7]{2}/.test(rest(i))) {
        // three octal digits are a character, as in Python (\123 is S), not group 12 then 3
        const v = parseInt(n + rest(i).slice(0, 2), 8);
        if (v > 0o377) throw new SyntaxError(`octal escape value \\${n}${rest(i).slice(0, 2)} outside of range 0-0o377`);
        out += emit(v, sc); i += 2;
      }
      else if (/[1-9]/.test(n)) { if (sc.i) throw new SyntaxError(BACKREF_I); let d = n; while (/[0-9]/.test(at(i) || '') && d.length < 2) d += at(i++); out += `\\${d}`; refs.push(Number(d)); }
      else if (/[A-Za-z]/.test(n)) throw new SyntaxError(`bad escape \\${n}`);
      else out += emit(n.codePointAt(0), sc);
      continue;
    }
    if (c === '[') { const [cls, next] = classBody(i + 1); out += cls; i = next; continue; }
    if (c === '.') { out += sc.s ? '[^]' : '[^\\n]'; i++; continue; }
    if (c === '^') { out += sc.m ? '(?<![^\\n])' : '(?<![^])'; i++; continue; }
    if (c === '$') { out += sc.m ? '(?=\\n|(?![^]))' : '(?=\\n?(?![^]))'; i++; continue; }
    if (c === '(') {
      const r = rest(i);
      let m;
      if (r.startsWith('(?#')) { const j = r.indexOf(')'); if (j < 0) throw new SyntaxError('missing ), unterminated comment'); i += [...r.slice(0, j + 1)].length; continue; }
      if ((m = /^\(\?P<([A-Za-z_]\w*)>/.exec(r))) { out += `(?<${m[1]}>`; open(true, m[1]); groupStack.push(false); scopes.push({ ...sc }); i += m[0].length; continue; }
      if ((m = /^\(\?P=([A-Za-z_]\w*)\)/.exec(r))) { if (sc.i) throw new SyntaxError(BACKREF_I); out += `\\k<${m[1]}>`; refs.push(m[1]); i += m[0].length; continue; }
      if ((m = /^\(\?([aimsxuL]*)(?:-([imsx]+))?:/.exec(r)) && (m[1] || m[2])) {
        if ((m[1] || '').includes('L')) throw new SyntaxError('the L flag is not supported');
        const next = { ...sc };
        if ((m[1] || '').includes('a') && (m[1] || '').includes('u')) throw new SyntaxError("bad inline flags: flags 'a', 'u' and 'L' are incompatible");
        for (const f of m[1] || '') if ('aimsx'.includes(f)) next[f] = true;
        // (?u:...) undoes an enclosing (?a:...) scope, but not a global (?a), as in Python
        if ((m[1] || '').includes('u') && !flags.has('a')) next.a = false;
        for (const f of m[2] || '') next[f] = false;
        out += '(?:'; open(false); groupStack.push(true); scopes.push(next); i += m[0].length; continue;
      }
      if (/^\(\?[aiLmsux]+\)/.test(r)) throw new SyntaxError('global flags not at the start of the expression');
      if (r.startsWith('(?(')) throw new SyntaxError('conditional groups are not supported');
      if ((m = /^\(\?(?::|=|!|<=|<!)/.exec(r))) { out += m[0]; open(false, null, m[0].endsWith('!')); groupStack.push(false); scopes.push({ ...sc }); i += m[0].length; continue; }
      if (r.startsWith('(?')) throw new SyntaxError('unknown extension ' + r.slice(0, 3));
      out += '('; open(true); groupStack.push(false); scopes.push({ ...sc }); i++; continue;
    }
    if (c === ')') {
      if (!groupStack.length) throw new SyntaxError('unbalanced parenthesis');
      groupStack.pop(); scopes.pop(); out += ')'; i++;
      const f = frames.pop();
      const q = rest(i);
      const zero = /^(?:[?*]|\{,|\{0*(?:,|\}|,\d*\}))/.test(q) && (q[0] !== '{' || /^\{\d*,?\d*\}/.test(q));
      if (f.alt || f.neg) f.groups.forEach((g) => optional.add(g));
      if (zero || f.neg) { f.groups.forEach((g) => optional.add(g)); if (f.own) optional.add(f.own); }
      continue;
    }
    if (c === '{') {
      // a real repeat {n}, {n,}, {,m}, {n,m}; anything else is a literal brace, as in Python
      const m = /^\{(\d*)(,?)(\d*)\}/.exec(rest(i));
      // {,} is {0,}, as in Python
      if (m && (m[1] || m[3] || m[2])) { out += m[2] && !m[1] ? `{0,${m[3]}}` : m[0]; i += m[0].length; if (at(i) === '?' || at(i) === '+') { if (at(i) === '+') throw new SyntaxError('possessive repeats are not supported'); out += '?'; i++; } continue; }
      out += hex(123); i++; continue;
    }
    if (c === '}' || c === ']') { out += hex(c.codePointAt(0)); i++; continue; }
    if (c === '|') frames.at(-1).alt = true;
    if (SPECIAL.includes(c)) { out += c; i++; continue; }
    out += emit(c.codePointAt(0), sc);
    i++;
  }
  if (groupStack.length) throw new SyntaxError('missing ), unterminated subpattern');
  if (frames[0].alt) frames[0].groups.forEach((g) => optional.add(g));
  for (const r of refs) {
    const n = typeof r === 'number' ? r : names.get(r);
    if (n === undefined || n > groupCount) throw new SyntaxError(`invalid group reference ${r}`);
    if (optional.has(n)) throw new SyntaxError(`backreference to group ${r}, which may take no part in a match, is not supported (Python fails such a match; JavaScript would match it as empty)`);
  }
  return { source: out, flags: 'v' };
}

export function pyRe(src, flags = '') {
  const { source, flags: f } = translate(src, flags);
  const keep = [...new Set(flags.replace(/[imsxau]/g, ''))].join(''); // g, y, d pass through
  return new RegExp(source, f + keep);
}
