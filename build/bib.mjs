// Bibliography: pandoc parses the .bib into CSL JSON; we compute
// BibTeX `alpha`-style labels ([BLR93], [Gol17]) and a short HTML entry.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function year(e) {
  return e.issued?.['date-parts']?.[0]?.[0] ?? e.issued?.literal ?? '';
}

function family(a) {
  return (a.family ?? a.literal ?? '').replace(/[{}]/g, '');
}

function alphaLabel(e) {
  const authors = e.author ?? e.editor ?? [];
  const yy = String(year(e)).slice(-2);
  let base;
  if (authors.length === 0) base = (e.title ?? 'Anon').slice(0, 3);
  else if (authors.length === 1) base = family(authors[0]).slice(0, 3);
  else if (authors.length <= 4) base = authors.map((a) => family(a)[0]).join('');
  else base = authors.slice(0, 3).map((a) => family(a)[0]).join('') + '+';
  return base + yy;
}

function names(list) {
  const ns = (list ?? []).map((a) => {
    const given = (a.given ?? '').split(/[\s-]+/).filter(Boolean).map((g) => g[0] + '.').join(' ');
    return esc([given, family(a)].filter(Boolean).join(' '));
  });
  if (ns.length <= 1) return ns.join('');
  if (ns.length === 2) return `${ns[0]} and ${ns[1]}`;
  return `${ns.slice(0, -1).join(', ')}, and ${ns.at(-1)}`;
}

function entryHtml(e) {
  const parts = [];
  const who = names(e.author ?? e.editor);
  if (who) parts.push(who + '.');
  const title = esc(e.title);
  const y = year(e);
  switch (e.type) {
    case 'book':
      parts.push(`<em>${title}</em>.`);
      parts.push([esc(e.publisher), y].filter(Boolean).join(', ') + '.');
      break;
    case 'article-journal': {
      parts.push(`${title}.`);
      let src = `<em>${esc(e['container-title'])}</em>`;
      if (e.volume) src += `, ${esc(e.volume)}`;
      if (e.issue) src += `(${esc(e.issue)})`;
      if (e.page) src += `:${esc(e.page).replace('-', '–')}`;
      parts.push(`${src}, ${y}.`);
      break;
    }
    case 'paper-conference':
    case 'chapter':
      parts.push(`${title}.`);
      parts.push(`In <em>${esc(e['container-title'])}</em>${e.page ? `, pages ${esc(e.page).replace('-', '–')}` : ''}, ${y}.`);
      break;
    default: {
      parts.push(`${title}.`);
      const extra = [e.genre, e.publisher, e.note].filter(Boolean).map(esc);
      parts.push([...extra, y].filter(Boolean).join(', ') + '.');
    }
  }
  if (e.DOI) parts.push(`<a href="https://doi.org/${esc(e.DOI)}">doi:${esc(e.DOI)}</a>`);
  else if (e.URL) parts.push(`<a href="${esc(e.URL)}">${esc(e.URL)}</a>`);
  return parts.join(' ');
}

/** key -> title exactly as written in the .bib (braces and simple TeX removed). */
function rawTitles(src) {
  const out = {};
  const entryRe = /@\w+\s*\{\s*([^,\s]+)\s*,/g;
  const starts = [];
  let m;
  while ((m = entryRe.exec(src))) starts.push({ key: m[1], at: m.index });
  starts.forEach((s, i) => {
    const chunk = src.slice(s.at, starts[i + 1]?.at ?? src.length);
    const t = /\btitle\s*=\s*[{"]/i.exec(chunk);
    if (!t) return;
    const open = t.index + t[0].length - 1;
    let val;
    if (chunk[open] === '"') val = chunk.slice(open + 1, chunk.indexOf('"', open + 1));
    else {
      let depth = 0, j = open;
      for (; j < chunk.length; j++) {
        if (chunk[j] === '{') depth++;
        else if (chunk[j] === '}' && --depth === 0) break;
      }
      val = chunk.slice(open + 1, j);
    }
    out[s.key] = val.replace(/[{}]/g, '').replace(/---/g, '—').replace(/--/g, '–')
      .replace(/\\&/g, '&').replace(/\s+/g, ' ').trim();
  });
  return out;
}

/** Returns { key: { label, html } } for every entry in the .bib file. */
export function loadBibliography(bibPath) {
  if (!fs.existsSync(bibPath)) return {};
  const r = spawnSync('pandoc', ['-f', 'bibtex', '-t', 'csljson', bibPath], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`could not parse ${bibPath}:\n${r.stderr}`);
  const entries = JSON.parse(r.stdout);
  // pandoc sentence-cases English titles; keep them as written in the .bib
  const titles = rawTitles(fs.readFileSync(bibPath, 'utf8'));
  for (const e of entries) if (titles[e.id]) e.title = titles[e.id];
  const out = {};
  const seen = {};
  for (const e of entries) {
    let label = alphaLabel(e);
    seen[label] = (seen[label] ?? 0) + 1;
    out[e.id] = { label, html: entryHtml(e) };
  }
  // disambiguate duplicate labels: Gol17a, Gol17b
  const counts = {};
  for (const [id, v] of Object.entries(out)) {
    if (seen[v.label] > 1) {
      counts[v.label] = (counts[v.label] ?? 0) + 1;
      out[id].label = v.label + String.fromCharCode(96 + counts[v.label]);
    }
  }
  return out;
}
