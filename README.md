# Expositions

A static site that renders the LaTeX expositions as web pages. The `.tex`
files stay the single source of truth: write in Overleaf as usual, and the
build turns each note into an HTML page (plus the PDF, if TeX can compile it).

## Layout

```
content/
  site.json               site title, note order, summaries, "builds on" links
  references.bib          shared bibliography
  <slug>.tex              one file per note  →  site/<slug>/
build/
  build.mjs               the pipeline (run this)
  notes.lua               pandoc filter: numbering, \ref, \cite, cleanup
  tikz.mjs                TikZ → SVG precompilation (cached in .cache/tikz)
  latex.mjs, bib.mjs      helpers
  page.html               page template
  static/                 style.css, notes.js
site/                     output (deploy this folder)
```

## Build

Needs Node 18+, pandoc 3.x, and a TeX distribution with `latex` and `dvisvgm`.

```
npm install
npm run build          # HTML + diagrams + PDFs
npm run build:fast     # skip the PDFs
npm run serve          # http://127.0.0.1:4321
```

To add a note: put `<slug>.tex` in `content/` and add an entry to
`content/site.json`.

## What the build does

1. **Preamble.** Reads `\newtheorem` declarations (shared counters, `[section]`
   numbering, starred variants), `\newcounter`+`\newenvironment` pairs such as
   `algorithm`, `\newcommand` macros, and `\title`.
2. **TikZ.** Every outermost `tikzpicture` is compiled on its own with the
   note's preamble, using pgf's `dvisvgm` driver, and becomes an SVG whose text
   is drawn as outlines. SVGs are sized so that 11pt text in the figure matches
   the body text. Results are cached by content hash, so only changed pictures
   recompile.
3. **Rewrites** for things pandoc doesn't understand: theorem titles
   `[Title]`, proof titles, enumitem options (`label=\textit{Case \arabic*.}`
   becomes a labelled list), and spacing commands for PDF layout only
   (`\medskip`, `\newpage`, …).
4. **pandoc + `notes.lua`** numbers sections, theorems, algorithms and figures
   the way LaTeX does. It also resolves `\ref` (including inside math, as in
   `\text{Algorithm~\ref{alg:BLR}}`) and renders `\cite` as `[BLR93]`
   alpha-style labels with a References list. It drops `\\` line breaks that
   only existed for page layout (mid-sentence, at paragraph ends, next to
   display math).
5. **KaTeX** renders all math at build time, so pages need no math JavaScript.

## Reading features

- Hover a reference such as "Lemma 3.4" or "[Gol17]" to preview it. Clicking
  jumps to it and briefly highlights it.
- Click "Proof." to collapse a proof. "Hide proofs" in the top bar collapses
  all of them, and the setting is remembered.
- Sticky contents sidebar that highlights the current section. On narrow
  screens it collapses into a dropdown.
- Dark mode. Diagrams are inverted to match.
- Wide equations shrink slightly to fit, otherwise they scroll on their own.
  On phones, diagrams scroll sideways rather than shrinking. Click a diagram
  to open it at full size.

## Deploying

`.github/workflows/deploy.yml` builds on every push to `main` and publishes
`site/` to GitHub Pages. In the repository settings, under Pages, set the
source to "GitHub Actions". With Overleaf's GitHub sync (a premium feature),
pushing from Overleaf rebuilds the site automatically.

## Notes and limits

- `content/references.bib` is a stand-in reconstructed from the citations.
  Replace it with your real one.
- Theorem, lemma, proposition and corollary statements are italic (amsthm's
  `plain` style). Definitions, remarks and examples are upright for
  readability.
- Locally, MiKTeX is run with `-disable-installer`, so a missing package makes
  the PDF step fail quickly instead of waiting on an install prompt. The site
  still builds, without the PDF link.
- Only `\label`/`\ref`, `\cite`, `\eqref` are handled for cross-references
  (no `cleveref` yet).
