// Reader enhancements: theme, collapsible proofs, reference previews,
// table-of-contents tracking. The page works without any of this.
(() => {
  const root = document.documentElement;
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
  };

  /* ---- theme ---------------------------------------------------------- */
  document.getElementById('theme-toggle')?.addEventListener('click', () => {
    const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
    root.dataset.theme = next;
    store.set('theme', next);
  });

  /* ---- proofs ---------------------------------------------------------- */
  const proofs = [...document.querySelectorAll('.paper .proof')];
  for (const proof of proofs) {
    const head = proof.querySelector(':scope > :first-child .proof-head');
    if (!head) continue;
    // wrap the rest of the first paragraph so it can hide with the body
    const rest = document.createElement('span');
    rest.className = 'proof-rest';
    while (head.nextSibling) rest.appendChild(head.nextSibling);
    head.after(rest);

    const chevron = (dir) => `<svg class="chev" viewBox="0 0 12 12" aria-hidden="true"><path d="${dir === 'down' ? 'M3 4.5l3 3 3-3' : 'M3 7.5l3-3 3 3'}" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    const show = document.createElement('button');
    show.type = 'button';
    show.className = 'proof-toggle proof-show';
    show.innerHTML = `Show proof ${chevron('down')}`;
    head.after(show);
    show.addEventListener('click', () => proof.classList.remove('collapsed'));

    const row = document.createElement('div');
    row.className = 'proof-hide-row';
    const hide = document.createElement('button');
    hide.type = 'button';
    hide.className = 'proof-toggle proof-hide';
    hide.innerHTML = `Hide proof ${chevron('up')}`;
    row.appendChild(hide);
    proof.appendChild(row);
    hide.addEventListener('click', () => {
      proof.classList.add('collapsed');
      // keep the reader where the proof was, not far below it
      if (head.getBoundingClientRect().top < 60) head.scrollIntoView({ block: 'center' });
    });
  }

  const proofBtn = document.getElementById('proof-toggle');
  const setAll = (hidden) => {
    proofs.forEach((p) => p.classList.toggle('collapsed', hidden));
    if (proofBtn) {
      proofBtn.setAttribute('aria-pressed', String(hidden));
      proofBtn.textContent = hidden ? 'Show proofs' : 'Hide proofs';
    }
    store.set('proofs-hidden', hidden ? '1' : '0');
  };
  if (proofBtn) {
    if (!proofs.length) proofBtn.hidden = true;
    proofBtn.addEventListener('click', () => setAll(proofBtn.getAttribute('aria-pressed') !== 'true'));
    if (store.get('proofs-hidden') === '1') setAll(true);
  }

  // opening a link into a collapsed proof should reveal it
  const reveal = (el) => { const p = el?.closest?.('.proof.collapsed'); if (p) p.classList.remove('collapsed'); };
  window.addEventListener('hashchange', () => reveal(document.getElementById(decodeURIComponent(location.hash.slice(1)))));

  /* ---- hover previews for \ref and \cite ------------------------------ */
  const canHover = matchMedia('(hover: hover)').matches;
  let pop = null, showTimer = 0, hideTimer = 0;

  function previewContent(target) {
    let node;
    if (target.matches('h1, h2, h3, h4')) {
      // a section: its heading and first paragraph
      node = document.createElement('div');
      node.appendChild(target.cloneNode(true));
      let next = target.nextElementSibling;
      while (next && !next.matches('p, .thm')) next = next.nextElementSibling;
      if (next) node.appendChild(next.cloneNode(true));
    } else if (target.matches('li') && target.closest('.bib')) {
      node = document.createElement('p');
      node.innerHTML = target.innerHTML;
    } else {
      node = target.cloneNode(true);
    }
    node.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'));
    node.removeAttribute?.('id');
    return node;
  }

  function show(link) {
    const id = decodeURIComponent(link.getAttribute('href').slice(1));
    const target = document.getElementById(id);
    if (!target) return;
    hidePop();
    pop = document.createElement('div');
    pop.className = 'preview';
    pop.setAttribute('role', 'tooltip');
    pop.appendChild(previewContent(target));
    document.body.appendChild(pop);

    const r = link.getBoundingClientRect();
    const w = pop.offsetWidth, h = pop.offsetHeight;
    let left = Math.min(Math.max(8, r.left + window.scrollX - 24), window.scrollX + document.documentElement.clientWidth - w - 8);
    let top = r.bottom + window.scrollY + 8;
    if (r.bottom + h + 16 > window.innerHeight && r.top > h + 16) top = r.top + window.scrollY - h - 8;
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
    pop.addEventListener('mouseenter', () => clearTimeout(hideTimer));
    pop.addEventListener('mouseleave', scheduleHide);
  }
  function hidePop() { pop?.remove(); pop = null; }
  function scheduleHide() { clearTimeout(hideTimer); hideTimer = setTimeout(hidePop, 180); }

  if (canHover) {
    document.addEventListener('mouseover', (e) => {
      const link = e.target.closest?.('a.xref, a.cite');
      if (!link) return;
      clearTimeout(hideTimer); clearTimeout(showTimer);
      showTimer = setTimeout(() => show(link), 220);
      link.addEventListener('mouseleave', () => { clearTimeout(showTimer); scheduleHide(); }, { once: true });
    });
  }
  document.addEventListener('click', (e) => {
    const link = e.target.closest?.('a.xref, a.cite');
    hidePop();
    if (link) {
      const t = document.getElementById(decodeURIComponent(link.getAttribute('href').slice(1)));
      reveal(t);
      if (t) { t.classList.remove('flash'); void t.offsetWidth; t.classList.add('flash'); }
    }
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hidePop(); });

  /* ---- table of contents: highlight the current section --------------- */
  const tocLinks = [...document.querySelectorAll('.toc a[href^="#"]')];
  if (tocLinks.length && 'IntersectionObserver' in window) {
    const byId = new Map(tocLinks.map((a) => [decodeURIComponent(a.getAttribute('href').slice(1)), a]));
    const heads = [...byId.keys()].map((id) => document.getElementById(id)).filter(Boolean);
    const visible = new Set();
    const topItems = [...document.querySelectorAll('.toc li')].filter((li) => !li.parentElement.closest('li'));
    const update = () => {
      let current = heads[0];
      for (const h of heads) if (h.getBoundingClientRect().top < 120) current = h;
      tocLinks.forEach((a) => a.classList.remove('active'));
      const link = byId.get(current?.id);
      link?.classList.add('active');
      // only the current section shows its subsections
      const section = topItems.find((li) => li.contains(link));
      topItems.forEach((li) => li.classList.toggle('current', li === section));
    };
    const io = new IntersectionObserver((entries) => {
      entries.forEach((en) => en.isIntersecting ? visible.add(en.target) : visible.delete(en.target));
      update();
    }, { rootMargin: '0px 0px -60% 0px' });
    heads.forEach((h) => io.observe(h));
    window.addEventListener('scroll', () => requestAnimationFrame(update), { passive: true });
    update();
  }

  /* ---- wide equations: shrink slightly to fit, else scroll ------------- */
  const displays = [...document.querySelectorAll('.math.display')];
  const fit = () => {
    for (const d of displays) {
      const k = d.querySelector('.katex-display > .katex');
      if (!k) continue;
      k.style.fontSize = '';
      const ratio = d.clientWidth / k.scrollWidth;
      if (ratio < 1 && ratio >= 0.8) k.style.fontSize = `${(1.06 * ratio * 0.99).toFixed(3)}em`;
      else if (ratio < 0.8) k.style.fontSize = `${(1.06 * 0.8).toFixed(3)}em`;
    }
  };
  fit();
  document.fonts?.ready.then(fit);
  let fitTimer = 0;
  window.addEventListener('resize', () => { clearTimeout(fitTimer); fitTimer = setTimeout(fit, 100); });

  // on small screens, start with the contents collapsed
  const tocDetails = document.querySelector('.toc details');
  if (tocDetails && matchMedia('(max-width: 62rem)').matches) tocDetails.open = false;
})();

// open a diagram at full size
document.addEventListener('click', (e) => {
  const img = e.target.closest?.('img.tikz');
  if (img) window.open(img.src, '_blank', 'noopener');
});
