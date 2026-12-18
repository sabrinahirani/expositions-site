// Small string-level LaTeX helpers used by the build. These are not a TeX
// parser; they understand just enough structure (braces, brackets, nested
// environments) to rewrite the expositions safely before pandoc reads them.

/** Remove % comments (keeps \%). Lines that were only a comment are dropped. */
export function stripComments(src) {
  const out = [];
  for (const line of src.split(/\r?\n/)) {
    let res = '';
    let cut = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '\\') { res += ch + (line[i + 1] ?? ''); i++; continue; }
      if (ch === '%') { cut = true; break; }
      res += ch;
    }
    if (cut && res.trim() === '') continue;
    out.push(res);
  }
  return out.join('\n');
}

/** s[i] must be '{'. Returns [content, indexAfterClosingBrace]. */
export function readGroup(s, i) {
  if (s[i] !== '{') throw new Error(`expected { at ${i}`);
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    const ch = s[j];
    if (ch === '\\') { j++; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return [s.slice(i + 1, j), j + 1]; }
  }
  throw new Error('unbalanced braces');
}

/** If an optional [..] argument starts at i (after spaces on the same line),
 *  returns [content, indexAfter]; otherwise null. Brace-aware. */
export function readOpt(s, i) {
  let k = i;
  while (s[k] === ' ' || s[k] === '\t') k++;
  if (s[k] !== '[') return null;
  let depth = 0;
  for (let j = k + 1; j < s.length; j++) {
    const ch = s[j];
    if (ch === '\\') { j++; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    else if (ch === ']' && depth === 0) return [s.slice(k + 1, j), j + 1];
  }
  return null;
}

/** Given the index just after `\begin{name}`, return the index of the
 *  matching `\end{name}` (start of that token). Handles nesting. */
export function findEnvEnd(s, name, from) {
  const re = new RegExp(String.raw`\\(begin|end)\{${escapeRe(name)}\}`, 'g');
  re.lastIndex = from;
  let depth = 1;
  let m;
  while ((m = re.exec(s))) {
    depth += m[1] === 'begin' ? 1 : -1;
    if (depth === 0) return m.index;
  }
  throw new Error(`no \\end{${name}}`);
}

export function escapeRe(x) {
  return x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Split a key=value option list at top-level commas. */
export function parseOptions(opt) {
  const parts = [];
  let depth = 0, cur = '';
  for (let i = 0; i < opt.length; i++) {
    const ch = opt[i];
    if (ch === '\\') { cur += ch + (opt[i + 1] ?? ''); i++; continue; }
    if (ch === '{') depth++;
    if (ch === '}') depth--;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  const map = {};
  for (const p of parts) {
    const eq = p.indexOf('=');
    if (eq < 0) map[p.trim()] = true;
    else map[p.slice(0, eq).trim()] = p.slice(eq + 1).trim();
  }
  return map;
}

/** Positions of top-level \item tokens within an environment body. */
export function topLevelItems(body) {
  const re = /\\(begin|end)\{[^}]*\}|\\item\b/g;
  const pos = [];
  let depth = 0, m;
  while ((m = re.exec(body))) {
    if (m[1] === 'begin') depth++;
    else if (m[1] === 'end') depth--;
    else if (depth === 0) pos.push(m.index);
  }
  return pos;
}

const ROMAN = ['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x', 'xi', 'xii'];

/** Expand an enumitem label template such as `\textit{Case \arabic*.}`. */
export function expandLabel(tpl, n) {
  return tpl
    .replace(/\\arabic\*/g, String(n))
    .replace(/\\alph\*/g, String.fromCharCode(96 + n))
    .replace(/\\Alph\*/g, String.fromCharCode(64 + n))
    .replace(/\\roman\*/g, ROMAN[n - 1] ?? String(n))
    .replace(/\\Roman\*/g, (ROMAN[n - 1] ?? String(n)).toUpperCase());
}
