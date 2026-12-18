// Precompile TikZ pictures to SVG.
//
// Each outermost tikzpicture is cut out of the document, wrapped in a
// standalone document that reuses the note's own preamble (so its macros,
// fonts and tikz libraries are available), compiled with `latex`, and
// converted with `dvisvgm`. Glyphs become paths, so the SVG needs no fonts.
// Results are cached by content hash in .cache/tikz.

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { findEnvEnd } from './latex.mjs';

// Packages that only matter for page layout of the PDF.
const DROP_PACKAGES = /\\usepackage(\[[^\]]*\])?\{(geometry|hyperref|titlesec|cite|float|microtype)\}\s*/g;
const DROP_COMMANDS = /^\s*\\(titleformat|titlespacing|title|author|date|setlength)\b.*$/gm;

export function tikzPreamble(preamble) {
  return preamble
    .replace(/\\documentclass(\[[^\]]*\])?\{[^}]*\}/, '')
    .replace(DROP_PACKAGES, '')
    .replace(DROP_COMMANDS, '');
}

/** Replace every outermost tikzpicture in `body` with a placeholder image.
 *  Returns { body, pictures: [{ hash, source }] }. */
export function extractPictures(body, preamble) {
  const pictures = [];
  const begin = '\\begin{tikzpicture}';
  let out = '';
  let i = 0;
  for (;;) {
    const start = body.indexOf(begin, i);
    if (start < 0) { out += body.slice(i); break; }
    const endTok = findEnvEnd(body, 'tikzpicture', start + begin.length);
    const stop = endTok + '\\end{tikzpicture}'.length;
    const source = body.slice(start, stop);
    const hash = createHash('sha1').update(preamble).update('\0').update(source).digest('hex').slice(0, 12);
    pictures.push({ hash, source });
    out += body.slice(i, start) + `\\includegraphics{FIGURE-${hash}}`;
    i = stop;
  }
  return { body: out, pictures };
}

let isMiktex;
function latexArgs() {
  // MiKTeX would otherwise stop and ask to install missing packages.
  isMiktex ??= /MiKTeX/i.test(spawnSync('latex', ['--version'], { encoding: 'utf8' }).stdout ?? '');
  return isMiktex ? ['-disable-installer'] : [];
}

function run(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', shell: false, timeout: 180_000 });
  if (r.error) throw r.error;
  return r;
}

/** Compile one picture; returns { svgPath, widthPt, heightPt }. */
export function compilePicture({ hash, source }, preamble, cacheDir) {
  const dir = path.join(cacheDir, 'tikz');
  fs.mkdirSync(dir, { recursive: true });
  const svgPath = path.join(dir, `${hash}.svg`);

  if (!fs.existsSync(svgPath)) {
    const work = path.join(dir, hash);
    fs.mkdirSync(work, { recursive: true });
    const doc = [
      // Use pgf's native SVG driver so dvisvgm needs no Ghostscript.
      '\\def\\pgfsysdriver{pgfsys-dvisvgm.def}',
      '\\documentclass[11pt,border=3pt]{standalone}',
      tikzPreamble(preamble),
      '\\begin{document}',
      source,
      '\\end{document}',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(work, 'fig.tex'), doc);

    const tex = run('latex', [...latexArgs(), '-interaction=nonstopmode', '-halt-on-error', 'fig.tex'], work);
    if (!fs.existsSync(path.join(work, 'fig.dvi'))) {
      const log = fs.existsSync(path.join(work, 'fig.log')) ? fs.readFileSync(path.join(work, 'fig.log'), 'utf8') : tex.stdout;
      const err = log.split('\n').filter((l) => l.startsWith('!')).slice(0, 5).join('\n');
      throw new Error(`TikZ picture ${hash} failed to compile:\n${err}\n(see ${work}${path.sep}fig.log)`);
    }
    const svg = run('dvisvgm', ['--no-fonts', '--exact-bbox', '--zoom=1', '-o', 'fig.svg', 'fig.dvi'], work);
    if (!fs.existsSync(path.join(work, 'fig.svg'))) {
      throw new Error(`dvisvgm failed for ${hash}:\n${svg.stderr}`);
    }
    fs.copyFileSync(path.join(work, 'fig.svg'), svgPath);
  }

  const svg = fs.readFileSync(svgPath, 'utf8');
  const w = /<svg[^>]*\swidth=['"]([\d.]+)pt['"]/.exec(svg);
  const h = /<svg[^>]*\sheight=['"]([\d.]+)pt['"]/.exec(svg);
  return { svgPath, widthPt: w ? parseFloat(w[1]) : null, heightPt: h ? parseFloat(h[1]) : null };
}
