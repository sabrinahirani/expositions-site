#!/usr/bin/env node
// Build the expositions site.
//
//   node build/build.mjs            build everything into ./site
//   node build/build.mjs --no-pdf   skip compiling the PDFs
//
// Pipeline per note (content/<slug>.tex):
//   1. read the preamble: theorem environments, macros, title
//   2. cut out TikZ pictures and compile them to SVG (cached)
//   3. rewrite a few LaTeX constructs pandoc doesn't understand
//   4. pandoc + notes.lua → HTML (numbering, refs, citations)
//   5. render math with KaTeX at build time (no client-side math)
//   6. optionally compile the PDF with pdflatex + bibtex

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import katex from 'katex';

import {
  stripComments, readGroup, readOpt, findEnvEnd, parseOptions,
  topLevelItems, expandLabel, escapeRe,
} from './latex.mjs';
import { extractPictures, compilePicture } from './tikz.mjs';
import { loadBibliography } from './bib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONTENT = path.join(ROOT, 'content');
const OUT = path.join(ROOT, 'site');
const CACHE = path.join(ROOT, '.cache');
const BUILD = path.join(ROOT, 'build');

const args = new Set(process.argv.slice(2));
const WANT_PDF = !args.has('--no-pdf');
const IS_MIKTEX = WANT_PDF && /MiKTeX/i.test(spawnSync('pdflatex', ['--version'], { encoding: 'utf8' }).stdout ?? '');

const log = (...a) => console.log('·', ...a);
const warn = (...a) => console.warn('!', ...a);

// ---------------------------------------------------------------------------
// Preamble analysis
// ---------------------------------------------------------------------------

const STYLE_BY_ENV = {
  definition: 'definition', example: 'definition', exercise: 'definition',
  problem: 'definition', construction: 'definition',
  remark: 'remark', note: 'remark', notation: 'remark', observation: 'remark',
};

function analysePreamble(pre) {
  const envs = {};
  const re = /\\newtheorem(\*?)\{([\w-]+)\}(?:\[([\w-]+)\])?\{([^}]*)\}(?:\[([\w-]+)\])?/g;
  let m;
  while ((m = re.exec(pre))) {
    const [, star, name, shared, label, within] = m;
    const counter = shared || name;
    envs[name] = {
      name: label,
      counter,
      numbered: !star,
      within: within || envs[shared]?.within || null,
      style: STYLE_BY_ENV[name] ?? 'plain',
    };
  }

  // \newcounter{X}[section] + \newenvironment{X} → a numbered block
  // environment such as the notes' `algorithm`.
  const counterRe = /\\newcounter\{([\w-]+)\}(?:\[(\w+)\])?/g;
  while ((m = counterRe.exec(pre))) {
    const [, name, within] = m;
    if (new RegExp(String.raw`\\newenvironment\{${escapeRe(name)}\}`).test(pre)) {
      envs[name] = {
        name: name[0].toUpperCase() + name.slice(1),
        counter: name,
        numbered: true,
        within: within || null,
        style: 'algorithm',
      };
    }
  }

  // Macro definitions, passed to pandoc (which expands them) and to KaTeX.
  const macroLines = [];
  const katexMacros = {};
  const defRe = /\\(?:re)?newcommand\*?\s*\{?\\([A-Za-z]+)\}?\s*(\[\d\])?\s*\{/g;
  while ((m = defRe.exec(pre))) {
    const name = m[1];
    if (name.startsWith('the') || name === 'arraystretch') continue;
    const braceAt = m.index + m[0].length - 1;
    const [body, end] = readGroup(pre, braceAt);
    macroLines.push(pre.slice(m.index, end));
    if (!m[2]) katexMacros['\\' + name] = body;
  }
  const opRe = /\\DeclareMathOperator(\*?)\{\\([A-Za-z]+)\}\{([^}]*)\}/g;
  while ((m = opRe.exec(pre))) {
    macroLines.push(m[0]);
    katexMacros['\\' + m[2]] = `\\operatorname${m[1]}{${m[3]}}`;
  }

  let title = '';
  const t = /\\title\s*\{/.exec(pre);
  if (t) {
    title = readGroup(pre, t.index + t[0].length - 1)[0];
    title = title.replace(/\\textbf\{([\s\S]*)\}/, '$1').trim();
  }

  return { envs, macroLines, katexMacros, title };
}

// ---------------------------------------------------------------------------
// Body rewriting
// ---------------------------------------------------------------------------

/** \begin{env}[Title] → \begin{env}\begin{thmtitle}Title\end{thmtitle} */
function rewriteTitles(body, name, target = name) {
  const tok = `\\begin{${name}}`;
  let out = '', i = 0;
  for (;;) {
    const j = body.indexOf(tok, i);
    if (j < 0) { out += body.slice(i); break; }
    out += body.slice(i, j) + `\\begin{${target}}`;
    let k = j + tok.length;
    const opt = readOpt(body, k);
    if (opt) {
      out += `\n\\begin{thmtitle}${opt[0]}\\end{thmtitle}\n`;
      k = opt[1];
    }
    i = k;
  }
  if (target !== name) out = out.split(`\\end{${name}}`).join(`\\end{${target}}`);
  return out;
}

/** enumitem lists. `label=...\arabic*...` lists become description lists with
 *  explicit labels (pandoc ignores enumitem); other options are dropped. */
function rewriteLists(body) {
  const re = /\\begin\{(enumerate|itemize|description)\}/g;
  let m;
  while ((m = re.exec(body))) {
    const env = m[1];
    const afterBegin = m.index + m[0].length;
    const opt = readOpt(body, afterBegin);
    if (!opt) continue;
    const opts = parseOptions(opt[0]);
    if (env === 'enumerate' && typeof opts.label === 'string') {
      let tpl = opts.label;
      if (tpl.startsWith('{') && tpl.endsWith('}')) tpl = tpl.slice(1, -1);
      const endAt = findEnvEnd(body, 'enumerate', opt[1]);
      const inner = body.slice(opt[1], endAt);
      const items = topLevelItems(inner);
      let rebuilt = '', last = 0;
      items.forEach((p, idx) => {
        rebuilt += inner.slice(last, p) + `\\item[${expandLabel(tpl, idx + 1)}]`;
        last = p + '\\item'.length;
      });
      rebuilt += inner.slice(last);
      body = body.slice(0, m.index) + '\\begin{description}' + rebuilt + '\\end{description}' +
        body.slice(endAt + '\\end{enumerate}'.length);
    } else {
      body = body.slice(0, afterBegin) + body.slice(opt[1]);
    }
    re.lastIndex = m.index + 1;
  }
  return body;
}

const LAYOUT_ONLY = [
  /\\(medskip|smallskip|bigskip|newpage|clearpage|pagebreak|noindent|centering|hfill|qedhere|normalfont|bfseries|itshape|maketitle)\b\s*/g,
  /\\vspace\*?\{[^}]*\}\s*/g,
  /\\renewcommand\{\\arraystretch\}\{[^}]*\}\s*/g,
  /\\bibliographystyle\{[^}]*\}\s*/g,
  /\\bibliography\{[^}]*\}\s*/g,
];

function rewriteBody(body, envs) {
  for (const name of Object.keys(envs)) body = rewriteTitles(body, name);
  body = rewriteTitles(body, 'proof', 'proofx');
  body = rewriteLists(body);
  for (const re of LAYOUT_ONLY) body = body.replace(re, '');
  return body;
}

// ---------------------------------------------------------------------------
// HTML post-processing
// ---------------------------------------------------------------------------

const unescapeHtml = (s) => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'").replace(/&amp;/g, '&');

function renderMath(html, macros, slug) {
  let errors = 0;
  html = html.replace(/<span class="math (inline|display)">([\s\S]*?)<\/span>/g, (_, kind, src) => {
    const tex = unescapeHtml(src);
    const opts = { displayMode: kind === 'display', macros: { ...macros }, strict: 'ignore', output: 'htmlAndMathml' };
    let out;
    try {
      out = katex.renderToString(tex, { ...opts, throwOnError: true });
    } catch (e) {
      errors++;
      warn(`${slug}: KaTeX could not render: ${e.message.split('\n')[0]}`);
      out = katex.renderToString(tex, { ...opts, throwOnError: false });
    }
    return `<span class="math ${kind}">${out}</span>`;
  });
  return { html, errors };
}

const BODY_FONT_PT = 11; // the notes are typeset at 11pt

function fixImages(html, figures) {
  return html.replace(/<img src="FIGURE-(\w+)"([^>]*)>/g, (_, hash, rest) => {
    const f = figures[hash];
    // Size the SVG so its text matches the body text: 11pt in TeX = 1em here.
    const style = f?.widthPt ? ` style="--w:${(f.widthPt / BODY_FONT_PT).toFixed(2)}em"` : '';
    rest = rest.replace(/\salt="[^"]*"/, '').replace(/\s*\/$/, '');
    return `<img class="tikz" src="../figures/${hash}.svg" alt="Diagram" loading="lazy"${style}${rest}>`;
  });
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

function buildPdf(slug, texPath, bibPath, outDir) {
  const work = path.join(CACHE, 'pdf', slug);
  fs.mkdirSync(work, { recursive: true });
  fs.copyFileSync(texPath, path.join(work, `${slug}.tex`));
  if (fs.existsSync(bibPath)) fs.copyFileSync(bibPath, path.join(work, 'references.bib'));
  const pdf = path.join(work, `${slug}.pdf`);
  fs.rmSync(pdf, { force: true });
  // MiKTeX would otherwise stop and ask to install missing packages.
  const extra = IS_MIKTEX ? ['-disable-installer'] : [];
  const opts = { cwd: work, encoding: 'utf8', timeout: 180_000 };
  const tex = () => spawnSync('pdflatex', [...extra, '-interaction=nonstopmode', '-halt-on-error', `${slug}.tex`], opts);
  const first = tex();
  if (first.status === 0) {
    spawnSync('bibtex', [slug], opts);
    tex(); tex();
  }
  if (!fs.existsSync(pdf)) {
    const logFile = path.join(work, `${slug}.log`);
    const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    const err = logText.split('\n').find((l) => l.startsWith('!')) ?? (first.error ? String(first.error) : 'unknown error');
    warn(`${slug}: PDF skipped: ${err.trim()} (log: ${path.relative(ROOT, logFile)})`);
    return null;
  }
  fs.copyFileSync(pdf, path.join(outDir, `${slug}.pdf`));
  return `${slug}.pdf`;
}

// ---------------------------------------------------------------------------
// Site
// ---------------------------------------------------------------------------

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name), d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDir(s, d); else fs.copyFileSync(s, d);
  }
}

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function buildNote(note, site, bib, nav) {
  const { slug } = note;
  const texPath = path.join(CONTENT, `${slug}.tex`);
  const raw = stripComments(fs.readFileSync(texPath, 'utf8'));
  const bIdx = raw.indexOf('\\begin{document}');
  const eIdx = raw.lastIndexOf('\\end{document}');
  const preamble = raw.slice(0, bIdx);
  let body = raw.slice(bIdx + '\\begin{document}'.length, eIdx < 0 ? undefined : eIdx);

  const info = analysePreamble(preamble);
  note.title ||= info.title;

  // TikZ → SVG
  const extracted = extractPictures(body, preamble);
  body = extracted.body;
  const figures = {};
  fs.mkdirSync(path.join(OUT, 'figures'), { recursive: true });
  for (const pic of extracted.pictures) {
    const res = compilePicture(pic, preamble, CACHE);
    fs.copyFileSync(res.svgPath, path.join(OUT, 'figures', `${pic.hash}.svg`));
    figures[pic.hash] = res;
  }
  if (extracted.pictures.length) log(`${slug}: ${extracted.pictures.length} TikZ pictures`);

  body = rewriteBody(body, info.envs);

  const pandocInput = [
    ...info.macroLines,
    `\\title{${info.title}}`,
    '\\begin{document}',
    body,
    '\\end{document}',
  ].join('\n');

  const work = path.join(CACHE, 'pandoc');
  fs.mkdirSync(work, { recursive: true });
  const inPath = path.join(work, `${slug}.tex`);
  const cfgPath = path.join(work, `${slug}.json`);
  fs.writeFileSync(inPath, pandocInput);
  fs.writeFileSync(cfgPath, JSON.stringify({ envs: info.envs, bib }));

  const noteDir = path.join(OUT, slug);
  fs.mkdirSync(noteDir, { recursive: true });

  const pdf = WANT_PDF ? buildPdf(slug, texPath, path.join(CONTENT, 'references.bib'), noteDir) : null;

  const vars = {
    root: '../',
    'site-title': site.title,
    slug,
    pdf,
    'prev-href': nav.prev && `../${nav.prev.slug}/`,
    'prev-title': nav.prev?.title,
    'next-href': nav.next && `../${nav.next.slug}/`,
    'next-title': nav.next?.title,
    'builds-on': (note.builds_on ?? []).map((s) => site.bySlug[s]).filter(Boolean)
      .map((n) => `<a href="../${n.slug}/">${esc(n.title || n.slug)}</a>`).join(', '),
  };
  const pArgs = [
    '-f', 'latex', '-t', 'html5', inPath,
    '--katex', '--wrap=none', '--toc', '--toc-depth=2',
    '--template', path.join(BUILD, 'page.html'),
    '--lua-filter', path.join(BUILD, 'notes.lua'),
    '-M', `notes-config=${cfgPath}`,
  ];
  for (const [k, v] of Object.entries(vars)) if (v) pArgs.push('-V', `${k}=${v}`);
  const r = spawnSync('pandoc', pArgs, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`pandoc failed for ${slug}:\n${r.stderr}`);
  for (const line of r.stderr.split('\n').filter(Boolean)) warn(`${slug}: ${line}`);

  let html = r.stdout;
  html = fixImages(html, figures);
  const math = renderMath(html, info.katexMacros, slug);
  html = math.html;
  fs.writeFileSync(path.join(noteDir, 'index.html'), html);
  log(`${slug}: done${math.errors ? ` (${math.errors} math errors)` : ''}${pdf ? ', PDF ok' : ''}`);
}

function buildIndex(site) {
  const items = site.notes.map((n) => {
    const deps = (n.builds_on ?? []).map((s) => site.bySlug[s]).filter(Boolean)
      .map((d) => `<a href="${d.slug}/">${esc(d.title)}</a>`).join(', ');
    const tags = (n.tags ?? []).map((t) => `<span class="tag">${esc(t)}</span>`).join('');
    return `
      <li class="card">
        <a class="card-title" href="${n.slug}/">${esc(n.title)}</a>
        ${n.summary ? `<p class="card-summary">${esc(n.summary)}</p>` : ''}
        <div class="card-meta">${tags}${deps ? `<span class="deps">Builds on ${deps}</span>` : ''}</div>
      </li>`;
  }).join('');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(site.title)}</title>
<link rel="stylesheet" href="assets/style.css">
<script>document.documentElement.dataset.theme = localStorage.getItem('theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');</script>
</head>
<body class="index">
<header class="topbar">
  <a class="brand" href="./">${esc(site.title)}</a>
  <div class="tools"><button class="tool" id="theme-toggle" type="button" aria-label="Toggle dark mode">◐</button></div>
</header>
<main class="index-main">
  <h1>${esc(site.title)}</h1>
  ${site.description ? `<p class="lede">${esc(site.description)}</p>` : ''}
  <ol class="cards">${items}</ol>
</main>
<script src="assets/notes.js"></script>
</body>
</html>`;
  fs.writeFileSync(path.join(OUT, 'index.html'), html);
}

function main() {
  const t0 = Date.now();
  const site = JSON.parse(fs.readFileSync(path.join(CONTENT, 'site.json'), 'utf8'));
  site.bySlug = Object.fromEntries(site.notes.map((n) => [n.slug, n]));

  // titles are needed for navigation before each note is built
  for (const n of site.notes) {
    const pre = fs.readFileSync(path.join(CONTENT, `${n.slug}.tex`), 'utf8').split('\\begin{document}')[0];
    n.title ||= analysePreamble(stripComments(pre)).title;
  }

  fs.mkdirSync(OUT, { recursive: true });
  copyDir(path.join(BUILD, 'static'), path.join(OUT, 'assets'));
  const katexDist = path.join(ROOT, 'node_modules', 'katex', 'dist');
  fs.mkdirSync(path.join(OUT, 'assets', 'katex'), { recursive: true });
  fs.copyFileSync(path.join(katexDist, 'katex.min.css'), path.join(OUT, 'assets', 'katex', 'katex.min.css'));
  copyDir(path.join(katexDist, 'fonts'), path.join(OUT, 'assets', 'katex', 'fonts'));

  // IBM Plex Sans, self-hosted (no third-party font requests)
  const plex = path.join(ROOT, 'node_modules', '@fontsource', 'ibm-plex-sans', 'files');
  fs.mkdirSync(path.join(OUT, 'assets', 'fonts'), { recursive: true });
  for (const f of fs.readdirSync(plex)) {
    if (/^ibm-plex-sans-latin-(400|500|600|700)-(normal|italic)\.woff2$/.test(f)) {
      fs.copyFileSync(path.join(plex, f), path.join(OUT, 'assets', 'fonts', f));
    }
  }

  const bib = loadBibliography(path.join(CONTENT, 'references.bib'));

  site.notes.forEach((note, i) => {
    buildNote(note, site, bib, { prev: site.notes[i - 1], next: site.notes[i + 1] });
  });
  buildIndex(site);
  log(`built ${site.notes.length} notes in ${((Date.now() - t0) / 1000).toFixed(1)}s → ${path.relative(ROOT, OUT)}${path.sep}`);
}

main();
