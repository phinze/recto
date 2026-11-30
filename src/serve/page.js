(() => {
  const qs = location.search;
  const live = document.getElementById('live');
  const content = document.getElementById('content');
  // Files the reader opened or closed by hand keep that state across refreshes.
  const toggled = new Map();

  // Where the reader is, as an element and its distance from the top of the
  // window, so a refresh that grows or shrinks something above it can put
  // that element back where it was. A raw scrollY can't: it's a distance
  // from the top of a page that just changed. Safari has no overflow-anchor,
  // so this is done by hand.
  function keyOf(el) {
    if (!el || !content.contains(el)) return null;
    for (; el && el !== content; el = el.parentElement) {
      if (el.matches('nav.tabs, nav.tabs *, details > summary, details > summary *')) return null;
      if (el.matches('.ask[data-ask]')) return '.ask' + askKey(el);
      // A tour's quoted rows repeat the diff's row ids, so a quote is known
      // by what holds it rather than by a row that's also somewhere else.
      if (el.id && !el.closest('figure.quote')) return '#' + el.id;
    }
    return null;
  }
  function findKey(key) {
    if (key.startsWith('#')) {
      return [...content.querySelectorAll(`[id="${CSS.escape(key.slice(1))}"]`)].find((e) => !e.closest('figure.quote')) || null;
    }
    return [...content.querySelectorAll('.ask[data-ask]')].find((c) => '.ask' + askKey(c) === key) || null;
  }
  function scrollAnchor() {
    const x = Math.min(window.innerWidth / 2, 200);
    for (const f of [0.25, 0.4, 0.55, 0.7]) {
      const key = keyOf(document.elementFromPoint(x, window.innerHeight * f));
      const el = key && findKey(key);
      if (el) return { key, top: el.getBoundingClientRect().top };
    }
    return null;
  }
  // Nothing moves unless something has to: a scroll call of nothing can still
  // stop a phone's momentum scroll dead.
  function restoreAnchor(a, y) {
    const el = a && findKey(a.key);
    if (el) {
      const d = el.getBoundingClientRect().top - a.top;
      if (Math.abs(d) >= 1) window.scrollBy(0, d);
    } else if (y !== undefined && Math.abs(window.scrollY - y) >= 1) {
      window.scrollTo(0, y);
    }
  }
  // Keep the reader's place across a change made in place, like an ask
  // turning into its answer.
  function steady(fn) {
    const a = scrollAnchor();
    fn();
    restoreAnchor(a);
  }

  // Unsent answers to asks, kept per page in localStorage so neither a
  // refresh nor a reload loses them. An ask is known by its id, the rig it
  // came from, and its question, since ids like "plan" come back in later
  // briefings asking something else.
  const draftKey = 'recto-drafts:' + location.pathname + location.search;
  let drafts = {};
  try { drafts = JSON.parse(localStorage.getItem(draftKey) || '{}'); } catch {}
  const WEEK = 7 * 864e5;
  for (const [k, d] of Object.entries(drafts)) if (!d || Date.now() - d.at > WEEK) delete drafts[k];
  function saveDrafts() {
    try {
      if (Object.keys(drafts).length) localStorage.setItem(draftKey, JSON.stringify(drafts));
      else localStorage.removeItem(draftKey);
    } catch {}
  }
  function hash(str) {
    let h = 5381;
    for (let i = 0; i < str.length; i++) h = (h * 33 + str.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }
  function askKey(card) {
    const q = card.querySelector('.ask-q');
    return (card.dataset.rig || '') + '/' + card.dataset.ask + '/' + hash(q ? q.textContent.trim() : '');
  }
  function saveDraft(card) {
    const ta = card.querySelector('.ask-answer textarea');
    const picked = card.querySelector('.ask-choices .picked');
    const text = ta ? ta.value : '';
    const choice = picked ? picked.dataset.choice : '';
    if (text.trim() || choice) drafts[askKey(card)] = { text, choice, at: Date.now() };
    else delete drafts[askKey(card)];
    saveDrafts();
  }
  // The tab the reader picked. Behind a proxy the query is invisible, so the
  // path is part of the key. Until a pick, the server's default stands, and it
  // can move (a tour landing in another repo, say).
  const tabKey = 'recto-tab:' + location.pathname + qs;
  let tab = null;
  try { tab = sessionStorage.getItem(tabKey); } catch {}

  // The view the reader picked per repo, by index: a change, a layer, or ''
  // for the whole stack. With no pick, the server shows the view the agent
  // last moved it to (recto lens).
  const viewKey = 'recto-views:' + location.pathname + qs;
  let views = new Map();
  try { views = new Map(JSON.parse(sessionStorage.getItem(viewKey) || '[]')); } catch {}
  function saveViews() {
    try { sessionStorage.setItem(viewKey, JSON.stringify([...views])); } catch {}
  }
  function fragmentURL() {
    let url = 'fragment' + qs;
    for (const [i, spec] of views) {
      url += (url.includes('?') ? '&' : '?') + 'view=' + encodeURIComponent(i + ':' + spec);
    }
    return url;
  }
  // A span to light up once the next refresh lands, for a quote or a focus
  // that points outside the commit a repo is narrowed to.
  let pendingFocus = null;
  function widenFor(spec) {
    const ri = spec.split(':')[0];
    if (!views.get(ri) || spanRows(spec).length) return false;
    views.set(ri, '');
    saveViews();
    pendingFocus = spec;
    refresh();
    return true;
  }

  // Focus is one span lit up in the full diff: the last quote clicked, or the
  // agent's `recto focus` when it changes. It survives refreshes.
  let current = null;           // "repo:file:start:end"
  const markers = new Map();    // section id -> last focus marker seen
  const back = document.createElement('button');
  back.id = 'back';
  back.type = 'button';
  back.textContent = '↩ back to tour';
  document.body.appendChild(back);
  let backY = null;

  function spanRows(spec) {
    const [ri, fi, s0, e0] = spec.split(':');
    const s = Number(s0), e = Number(e0);
    const table = document.querySelector(`#f${ri}-${fi} table.diff`);
    if (!table) return [];
    const rows = [...table.rows];
    let first = -1, last = -1;
    rows.forEach((tr, i) => {
      const m = tr.id && tr.id.match(/^L\d+-[0-9a-f]+-(\d+)$/);
      if (!m) return;
      const n = Number(m[1]);
      if (n >= s && n <= e) { if (first < 0) first = i; last = i; }
    });
    // Deletions between the first and last line belong to the span too.
    return first < 0 ? [] : rows.slice(first, last + 1);
  }

  function highlight() {
    for (const tr of content.querySelectorAll('tr.focus')) tr.classList.remove('focus');
    if (current) for (const tr of spanRows(current)) tr.classList.add('focus');
  }

  function focusSpan(spec, scroll) {
    current = spec;
    const [ri, fi] = spec.split(':');
    const section = document.getElementById('repo-' + ri);
    if (section && section.parentElement.classList.contains('tabbed') && !section.classList.contains('active')) {
      activate(section.id, true);
    }
    const file = document.getElementById(`f${ri}-${fi}`);
    if (file && !file.open) { file.open = true; toggled.set(file.id, true); }
    highlight();
    const rows = spanRows(spec);
    if (scroll && rows.length) {
      rows[0].scrollIntoView({ block: rows.length > 12 ? 'start' : 'center', behavior: 'smooth' });
      for (const tr of rows) { tr.classList.remove('flash'); void tr.offsetWidth; tr.classList.add('flash'); }
    } else if (scroll && file) {
      file.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
  }

  function clearFocus() {
    current = null;
    highlight();
    back.classList.remove('shown');
  }

  // Follow the agent: a focus marker that changed since we last looked is a
  // "look here now". On the first look it only lights up, so opening the page
  // doesn't yank you to wherever the agent pointed yesterday.
  function syncMarkers(initial) {
    let moved = false;
    for (const section of content.querySelectorAll('section.repo')) {
      const marker = section.querySelector('.focus-marker');
      const val = marker ? marker.dataset.focus : '';
      const changed = markers.has(section.id) && markers.get(section.id) !== val;
      markers.set(section.id, val);
      if (val && changed && !initial && widenFor(val)) {
        moved = true;
      } else if (val && (changed || (initial && !current))) {
        focusSpan(val, changed && !initial);
        moved = moved || (changed && !initial);
      } else if (!val && changed && current && current.startsWith(section.id.slice(5) + ':')) {
        current = null;
      }
    }
    highlight();
    return moved;
  }

  // Follow the agent's view the way focus is followed: a lens marker that
  // changed since this page last looked drops the reader's own pick for that
  // repo, so the server shows where the agent moved it. On the first look it
  // does nothing; a reader with no pick already sees the agent's view.
  const lenses = new Map();
  function syncLenses(initial) {
    let moved = false;
    for (const m of content.querySelectorAll('.lens-marker')) {
      const [ri, ...rest] = m.dataset.lens.split(':');
      const spec = rest.join(':');
      const changed = lenses.has(ri) && lenses.get(ri) !== spec;
      lenses.set(ri, spec);
      if (changed && !initial && views.has(ri)) {
        views.delete(ri);
        moved = true;
      }
    }
    if (moved) { saveViews(); refresh(); }
  }

  back.addEventListener('click', () => {
    if (backY !== null) window.scrollTo({ top: backY, behavior: 'smooth' });
    back.classList.remove('shown');
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') clearFocus(); });

  content.addEventListener('toggle', (e) => {
    if (e.target.matches('details.file, details.revs') && e.target.id) toggled.set(e.target.id, e.target.open);
  }, true);

  function activate(id, remember) {
    if (remember) {
      tab = id;
      try { sessionStorage.setItem(tabKey, id); } catch {}
    }
    for (const b of content.querySelectorAll('nav.tabs button')) b.classList.toggle('active', b.dataset.tab === id);
    for (const s of content.querySelectorAll('.tabbed > section')) s.classList.toggle('active', s.id === id);
    const sec = document.getElementById(id);
    document.body.classList.toggle('code-mode', !!(sec && sec.matches('section.repo')));
    if (railReady) {
      // A doc picked by key joins the flow of pages at its place.
      if (remember && railOn.matches && sec && hasPages()) {
        const page = !sec.matches('section.repo, section.pr');
        setPages(page);
        if (page) window.scrollTo({ top: sec.getBoundingClientRect().top + window.scrollY - 16 });
      }
      buildRail();
    }
  }

  function applyTab() {
    const buttons = [...content.querySelectorAll('nav.tabs button[data-tab]')];
    if (!buttons.length) return;
    const pick = buttons.find((b) => b.dataset.tab === tab)
      || buttons.find((b) => 'default' in b.dataset)
      || buttons[0];
    activate(pick.dataset.tab, false);
  }

  function syncExpandButtons() {
    for (const btn of content.querySelectorAll('.expand-all')) {
      const section = btn.closest('section.repo');
      const files = section ? [...section.querySelectorAll('details.file')] : [];
      btn.textContent = files.length && files.every((d) => d.open) ? 'collapse all' : 'expand all';
    }
  }

  // Mermaid fences arrive as source; Pele, served by recto, draws them.
  // It loads the first time a diagram appears and draws synchronously after
  // that, so a refresh restores its scroll against the drawn height.
  let pele = null;
  function drawDiagrams() {
    const pending = content.querySelectorAll('figure.diagram:not(.drawn)');
    if (!pending.length) return;
    if (!window.pele) {
      if (!pele) {
        pele = document.createElement('script');
        pele.src = 'pele-1.13.0.js';
        pele.onload = drawDiagrams;
        document.head.appendChild(pele);
      }
      return;
    }
    for (const fig of pending) {
      const src = fig.querySelector('pre.diagram-src');
      const out = document.createElement('div');
      out.className = 'diagram-out';
      fig.appendChild(out);
      fig.classList.add('drawn');
      window.pele.mount(out, src.textContent, {
        links: false,
        images: false,
        onRender: () => fig.classList.remove('failed'),
        onError: (err) => {
          fig.classList.add('failed');
          const note = document.createElement('p');
          note.className = 'diagram-error';
          note.textContent = String(err && err.message || err);
          out.replaceChildren(note);
        },
      });
    }
  }

  // Typing in the page holds refreshes until the reader leaves the field.
  // Replacing the page under a focused field would drop the keyboard, and on
  // a phone no script can raise it again.
  let held = false;
  function typing() {
    const el = document.activeElement;
    return !!el && content.contains(el) && el.matches('textarea, input');
  }
  content.addEventListener('focusout', () => {
    // Focus may be moving to another field; look once it has landed.
    setTimeout(() => { if (held && !typing()) { held = false; refresh(); } }, 0);
  });

  // Refreshes can overlap; only the newest one gets to replace the page.
  let generation = 0;

  function withParam(url, param) {
    return url + (url.includes('?') ? '&' : '?') + param;
  }

  // One repo's view moved: fetch just its section, dimmed and marked as
  // loading meanwhile, rather than the whole page. A step taken from the
  // sticky bar deep in a diff lands at the top of the new one.
  async function repoRefresh(ri, fromStep) {
    const section = document.getElementById('repo-' + ri);
    if (!section) return refresh();
    section.classList.add('loading');
    const mine = ++generation;
    let html;
    try {
      const res = await fetch(withParam(fragmentURL(), 'only=' + ri), { cache: 'no-store' });
      if (!res.ok) throw new Error(res.statusText);
      html = await res.text();
    } catch {
      section.classList.remove('loading');
      for (const b of section.querySelectorAll('button.pending')) b.classList.remove('pending');
      return;
    }
    if (mine !== generation) return;
    const holder = document.createElement('div');
    holder.innerHTML = html;
    const fresh = holder.querySelector('section.repo');
    if (!fresh) return refresh();
    const inside = section.getBoundingClientRect().top < 0;
    if (section.classList.contains('active')) fresh.classList.add('active');
    section.replaceWith(fresh);
    for (const [id, open] of toggled) {
      const d = document.getElementById(id);
      if (d && fresh.contains(d)) d.open = open;
    }
    drawDiagrams();
    applyTab();
    if (railReady) { applyPlace(); buildRail(); }
    syncExpandButtons();
    syncMarkers(false);
    decorate();
    resolveStamps();
    if (fromStep && inside) {
      const bar = fresh.querySelector('.lensbar');
      const nav = content.querySelector('nav.tabs');
      if (bar) window.scrollTo(0, bar.getBoundingClientRect().top + window.scrollY - (nav ? nav.offsetHeight : 0) - 4);
    }
    prefetchNeighbours(fresh, ri);
  }

  // Warm the server's cache for the changes either side of the view, so a
  // step through the stack lands without the wait.
  function prefetchNeighbours(section, ri) {
    for (const b of section.querySelectorAll('.lensbar .step[data-view]')) {
      const [i, ...rest] = b.dataset.view.split(':');
      let url = 'fragment' + qs;
      for (const [k, spec] of views) {
        if (k !== i) url = withParam(url, 'view=' + encodeURIComponent(k + ':' + spec));
      }
      url = withParam(url, 'view=' + encodeURIComponent(i + ':' + rest.join(':')));
      fetch(withParam(url, 'only=' + ri), { cache: 'no-store', priority: 'low' }).catch(() => {});
    }
  }
  async function refresh() {
    if (typing()) { held = true; return; }
    const mine = ++generation;
    let res;
    try { res = await fetch(fragmentURL(), { cache: 'no-store' }); } catch { return; }
    if (!res.ok) return;
    const html = await res.text();
    if (mine !== generation) return;
    if (typing()) { held = true; return; }
    const y = window.scrollY;
    const anchor = scrollAnchor();
    content.innerHTML = html;
    for (const [id, open] of toggled) {
      const d = document.getElementById(id);
      if (d) d.open = open;
    }
    drawDiagrams();
    applyTab();
    if (railReady) { applyPlace(); buildRail(); }
    syncExpandButtons();
    const moved = syncMarkers(false);
    syncLenses(false);
    // Asks get their answer boxes and drafts back before the reader's place
    // is measured again, since they change the page's height.
    decorate();
    resolveStamps();
    if (framed) dropStalePick();
    if (pendingFocus) {
      const spec = pendingFocus;
      pendingFocus = null;
      focusSpan(spec, true);
    } else if (!moved) {
      restoreAnchor(anchor, y);
    }
    live.classList.add('pulse');
    setTimeout(() => live.classList.remove('pulse'), 600);
  }

  function reveal(id) {
    const el = document.getElementById(id);
    if (!el) return;
    const section = el.closest('.tabbed > section');
    if (section && !section.classList.contains('active')) activate(section.id, true);
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (p.tagName === 'DETAILS') p.open = true;
    }
    // A line centers so its context shows; a file or heading starts at the
    // top, or a tall one would land somewhere in its middle.
    el.scrollIntoView({ block: el.tagName === 'TR' ? 'center' : 'start', behavior: 'smooth' });
    if (el.tagName === 'TR') {
      el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
    }
  }

  content.addEventListener('click', (e) => {
    // A link off the page opens beside it. Followed in place, it would
    // replace this page inside the window's frame, or show nothing at all
    // for the many sites that refuse to be framed.
    const out = e.target.closest('a[href^="http:"], a[href^="https:"], a[href^="mailto:"]');
    if (out) {
      out.target = '_blank';
      out.rel = 'noopener';
      return;
    }
    const tabBtn = e.target.closest('nav.tabs button[data-tab]');
    if (tabBtn) {
      activate(tabBtn.dataset.tab, true);
      window.scrollTo(0, 0);
      return;
    }
    const pick = e.target.closest('button[data-view]');
    if (pick) {
      const [ri, ...rest] = pick.dataset.view.split(':');
      // An explicit pick, the whole stack included, holds until the agent
      // moves the view again.
      views.set(ri, rest.join(':'));
      saveViews();
      pick.classList.add('pending');
      // From a PR's page, its code: the repo, at the layer carrying it.
      if (pick.closest('section.pr') && document.getElementById('repo-' + ri)) {
        activate('repo-' + ri, true);
        window.scrollTo(0, 0);
      }
      repoRefresh(ri, pick.classList.contains('step'));
      return;
    }
    const here = e.target.closest('.start-here');
    if (here) {
      if (!framed) return;
      const repo = here.dataset.repo;
      if (!confirm('Start ' + repo + "'s diff from where it forks off trunk now? What landed before leaves the page. The agent can move it back with rig baseline.")) return;
      here.disabled = true;
      here.textContent = 'moving…';
      window.parent.postMessage({ baseline: repo }, location.origin);
      // A frame loaded before rig knew this button never answers; a redraw
      // replaces the button, so one still here after a while went unheard.
      setTimeout(() => {
        if (!here.isConnected || !here.disabled) return;
        here.disabled = false;
        here.textContent = 'start here';
        here.title = "The window around this page didn't answer. Reload the window and try again.";
        here.classList.add('failed');
      }, 10000);
      return;
    }
    const all = e.target.closest('.expand-all');
    if (all) {
      const files = [...all.closest('section.repo').querySelectorAll('details.file')];
      const open = !files.every((d) => d.open);
      for (const d of files) { d.open = open; toggled.set(d.id, open); }
      syncExpandButtons();
      return;
    }
    const a = e.target.closest('a[href^="#"]');
    if (!a) return;
    e.preventDefault();
    if (a.dataset.focus) {
      backY = window.scrollY;
      back.classList.add('shown');
      if (widenFor(a.dataset.focus)) return;
      focusSpan(a.dataset.focus, true);
      back.classList.add('shown');
      return;
    }
    reveal(a.getAttribute('href').slice(1));
  });
  content.addEventListener('toggle', syncExpandButtons, true);

  drawDiagrams();
  applyTab();
  syncExpandButtons();
  syncMarkers(true);
  syncLenses(true);
  for (const sec of content.querySelectorAll('section.repo')) {
    if (sec.querySelector('.lensbar')) prefetchNeighbours(sec, sec.id.slice(5));
  }
  if (views.size) refresh();

  // EventSource retries a dropped connection by itself, but gives up for good
  // on an error response, which is what a proxy sends while recto restarts.
  // So a closed stream is reopened here, and the page catches up when it is.
  // A phone suspends the page while the person is in another app, and WebKit
  // can hand back a stream that looks open on a dead socket, so coming back
  // into view reopens it and catches up on whatever changed meanwhile.
  let dropped = false;
  let stream = null;
  function listen() {
    if (stream) stream.close();
    const es = stream = new EventSource('events' + qs);
    es.addEventListener('open', () => {
      live.classList.add('on');
      if (dropped) { dropped = false; refresh(); }
    });
    es.addEventListener('error', () => {
      live.classList.remove('on');
      dropped = true;
      if (es === stream && es.readyState === EventSource.CLOSED) {
        setTimeout(() => { if (es === stream) listen(); }, 3000);
      }
    });
    es.addEventListener('changed', refresh);
  }
  listen();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { dropped = true; listen(); }
  });


  // Comments. Select anything on the page, say something about it, and the
  // frame around this page (rig serve's) holds it for the agent, sending a
  // batch as one message. This page only works out what a selection is about;
  // delivery and tracking belong to the frame, which posts back where each
  // comment stands so the page can mark the spot. With no frame there's no
  // one to deliver to, so none of this shows.
  const framed = window.parent !== window;
  // A button only the frame can act on, like start-here, hides without one.
  if (framed) document.body.classList.add('framed');
  let comments = [];
  // Comments on other rigs whose asks this page gathers, by rig: the frame
  // fetches them for the rigs this page names, so an answered ask reads so.
  let peerComments = {};
  const pill = document.createElement('button');
  pill.id = 'comment-pill';
  pill.type = 'button';
  pill.textContent = 'comment';
  const composer = document.createElement('form');
  composer.id = 'composer';
  composer.innerHTML = '<div class=c-anchor></div><blockquote class=c-quote></blockquote>'
    + '<textarea rows=3 placeholder="what should the agent know or do?"></textarea>'
    + '<div class=c-actions><span class=c-hint>⌘↩ hold · ⇧⌘↩ send now · esc</span>'
    + '<button type=button class=c-cancel>cancel</button><button type=button class=c-send>send now</button>'
    + '<button type=submit class=c-hold>hold</button></div>';
  if (framed) document.body.append(pill, composer);
  let pending = null; // {anchor, quote} the composer is writing about

  function rowLines(root, range) {
    const rows = [...root.querySelectorAll('tr')].filter((tr) => tr.cells.length === 3 && range.intersectsNode(tr));
    const nums = (i) => rows.map((tr) => parseInt(tr.cells[i].textContent, 10)).filter((n) => n > 0);
    return { added: nums(1), removed: nums(0) };
  }

  function spanText(nums) {
    const lo = Math.min(...nums), hi = Math.max(...nums);
    return lo === hi ? String(lo) : lo + '-' + hi;
  }

  // What a selection is about, as rig records it: a diff span, a section of
  // a tour or the briefing, or plain text somewhere in a repo.
  function anchorFor(range) {
    let node = range.commonAncestorContainer;
    if (node.nodeType !== 1) node = node.parentElement;
    const section = node.closest('section.repo');
    // A repo's tour is a page of its own, outside the repo's section, so the
    // page names the repo itself.
    const repo = section ? section.dataset.repo : node.closest('section.doc[data-repo]')?.dataset.repo || '';
    // A review draft is the agent's words about some lines, so a comment on
    // it is about the draft, not the lines under it.
    // In a stack of PRs each has its own review, so the anchor names the PR:
    // its section is PR#DRAFT for a draft and the PR for a summary.
    const draft = node.closest('.draft-card');
    if (draft) {
      const d = draft.dataset;
      const span = d.start === d.end ? d.start : d.start + '-' + d.end;
      const pr = d.pr ? ' (PR #' + d.pr + ')' : '';
      return { kind: 'draft', repo, path: d.path, start: +d.start, end: +d.end,
        section: (d.pr ? d.pr + '#' : '') + d.draft,
        label: (repo ? repo + ' ' : '') + 'draft ✎' + d.n + ' (id ' + d.draft + ')' + pr + ' on ' + d.path + ':' + span };
    }
    const review = node.closest('article.review');
    if (review) {
      const pr = review.dataset.pr;
      return { kind: 'review', repo, section: pr || undefined,
        label: (repo ? repo + ' ' : '') + 'review summary' + (pr ? ' for PR #' + pr : '') };
    }
    const figure = node.closest('figure.quote');
    const file = node.closest('details.file');
    if (figure || file) {
      let r = repo, path;
      if (figure) {
        path = figure.querySelector('figcaption').textContent.trim().replace(/:[\d-]+$/, '');
        if (!r) { const i = path.indexOf('/'); r = path.slice(0, i); path = path.slice(i + 1); }
      } else {
        path = file.dataset.path;
      }
      const { added, removed } = rowLines(figure || file.querySelector('table.diff') || file, range);
      const anchor = { kind: 'diff', repo: r, path, label: (r ? r + '/' : '') + path };
      // The lines are the shown view's: a narrowed view's are its commit's,
      // so Rig stamps them there. Quotes in a tour read the whole stack.
      if (!figure && section) {
        const ri = section.id.slice(5);
        const view = views.has(ri) ? views.get(ri) : (lenses.get(ri) || '');
        if (view) anchor.section = view;
      }
      if (added.length) {
        anchor.start = Math.min(...added);
        anchor.end = Math.max(...added);
        anchor.label += ':' + spanText(added);
      } else if (removed.length) {
        anchor.label += ' (removed lines ' + spanText(removed) + ')';
      }
      return anchor;
    }
    const ask = node.closest('.ask');
    if (ask) return askAnchor(ask);
    const art = node.closest('article.tour, article.brief, article.doc');
    if (art) {
      let heading = null;
      for (const h of art.querySelectorAll('h1[id], h2[id]')) {
        if (h.contains(range.startContainer) || (h.compareDocumentPosition(range.startContainer) & Node.DOCUMENT_POSITION_FOLLOWING)) heading = h;
      }
      const brief = art.classList.contains('brief');
      const docSection = art.closest('section.doc');
      const doc = art.classList.contains('doc') ? docSection.dataset.doc : '';
      const tabName = docSection ? content.querySelector(`nav.tabs button[data-tab="${docSection.id}"]`)?.textContent.trim() : '';
      const what = brief ? 'Briefing' : doc ? tabName : repo ? repo + ' tour' : 'Tour';
      const title = heading ? heading.textContent.trim().replace(/\s*(held|sent|on it|handled|not delivered)$/, '') : '';
      // A heading recto marked is known by that mark, so a comment stays with
      // what the section said rather than landing on a rewrite of it.
      const section = (heading && heading.dataset.mark) || title;
      const anchor = { kind: brief ? 'brief' : doc ? 'doc' : 'tour', repo, section, label: title ? what + ' › ' + title : what };
      if (doc) anchor.path = doc;
      return anchor;
    }
    return { kind: 'text', repo, label: repo || 'the page' };
  }

  // An answer is anchored to the ask's mark: recto mints a new one whenever
  // an ask is reworded or asked again, so an answer from an earlier briefing
  // can't land on a later ask that reuses its id. An ask saved before marks
  // existed falls back to its id. The label keeps the id the agent wrote.
  function askSection(card) {
    return card.dataset.mark || card.dataset.ask;
  }
  function answers(c, card) {
    return c.anchor.kind === 'ask' && c.anchor.section === askSection(card);
  }
  function askAnchor(card) {
    const q = card.querySelector('.ask-q').textContent.trim().split('\n')[0];
    const what = card.classList.contains('do') ? 'Do ' : 'Ask ';
    return { kind: 'ask', section: askSection(card), label: what + card.dataset.ask + ': ' + (q.length > 80 ? q.slice(0, 79) + '…' : q) };
  }

  // rig names another rig the comment is for (an answer to an ask gathered
  // from it); absent, it's for the rig this page shows.
  // sendAsks asks the frame to send this rig's held answers along with it.
  function send(anchor, quote, body, now, rig, sendAsks) {
    window.parent.postMessage({ comment: { anchor, quote, body, send: now, rig }, sendAsks }, location.origin);
  }

  function hidePill() { pill.classList.remove('shown'); }
  // An open composer is kept too, so a reload brings it back mid-sentence.
  const composerKey = 'recto-composer:' + location.pathname + location.search;
  function saveComposer() {
    try {
      const text = composer.querySelector('textarea').value;
      if (pending && text.trim()) localStorage.setItem(composerKey, JSON.stringify({ ...pending, text, at: Date.now() }));
      else localStorage.removeItem(composerKey);
    } catch {}
  }
  function closeComposer() {
    composer.classList.remove('shown');
    pending = null;
    composer.querySelector('textarea').value = '';
    saveComposer();
  }
  function showComposer(p, text) {
    pending = p;
    composer.querySelector('.c-anchor').textContent = p.anchor.label;
    const q = p.quote;
    composer.querySelector('.c-quote').textContent = q.length > 280 ? q.slice(0, 279) + '…' : q;
    composer.querySelector('textarea').value = text || '';
    composer.classList.add('shown');
  }
  composer.querySelector('textarea').addEventListener('input', saveComposer);

  // The selection as it was last made. A phone clears the selection when the
  // pill is tapped, before the tap lands, so the pill works from this copy,
  // and stays up through the tap instead of vanishing with the selection.
  let lastSel = null;
  let pressing = false;
  // On a touch screen the pill docks at the bottom of the window. Beside the
  // selection it lands under iOS's own copy/look-up menu, which has to be
  // dismissed before the pill can be tapped.
  const touch = window.matchMedia('(pointer: coarse), (max-width: 600px)');
  function placePill(rect, words) {
    pill.textContent = words;
    pill.classList.toggle('dock', touch.matches);
    if (!touch.matches) {
      pill.style.top = Math.min(window.innerHeight - 40, rect.bottom + 6) + 'px';
      pill.style.left = Math.max(8, Math.min(window.innerWidth - 100, rect.right - 40)) + 'px';
    } else {
      pill.style.top = pill.style.left = '';
    }
    pill.classList.add('shown');
  }
  document.addEventListener('selectionchange', () => {
    if (!framed || pressing) return;
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount || sel.toString().trim().length < 2) {
      // Let a tap on the pill land before it goes away. Lines picked by
      // their numbers aren't a selection, so they keep it.
      return setTimeout(() => { if (!pressing && !picked && document.getSelection()?.isCollapsed !== false) hidePill(); }, 400);
    }
    const range = sel.getRangeAt(0);
    if (!content.contains(range.commonAncestorContainer) || range.commonAncestorContainer.closest?.('.ask')) return hidePill();
    clearPicked();
    lastSel = { range: range.cloneRange(), text: sel.toString() };
    placePill(range.getBoundingClientRect(), touch.matches ? 'comment on selection' : 'comment');
  });

  // Diff lines picked by tapping their numbers: one tap picks a line, a tap
  // on another line in the same file picks the run between them, and a tap
  // on a lone picked line lets it go. Selecting code by dragging on a phone
  // fights the browser's own handles and menus; a line number is a target.
  let picked = null; // {table, a, b}: the first and last rows tapped
  function pickedRows() {
    if (!picked) return [];
    const rows = [...picked.table.rows];
    let i = rows.indexOf(picked.a), j = rows.indexOf(picked.b);
    if (i < 0 || j < 0) return [];
    if (i > j) [i, j] = [j, i];
    return rows.slice(i, j + 1).filter((tr) => tr.cells.length === 3);
  }
  function clearPicked() {
    for (const tr of content.querySelectorAll('tr.picked')) tr.classList.remove('picked');
    picked = null;
  }
  content.addEventListener('click', (e) => {
    const td = framed && e.target.closest('table.diff td.ln');
    if (!td || td.parentElement.cells.length !== 3) return;
    const tr = td.parentElement, table = tr.closest('table.diff');
    if (picked && picked.table === table && picked.a === picked.b) {
      if (picked.a === tr) { clearPicked(); hidePill(); return; }
      picked.b = tr;
    } else {
      clearPicked();
      picked = { table, a: tr, b: tr };
    }
    document.getSelection()?.removeAllRanges();
    const rows = pickedRows();
    for (const r of rows) r.classList.add('picked');
    const range = document.createRange();
    range.setStartBefore(rows[0]);
    range.setEndAfter(rows[rows.length - 1]);
    lastSel = { range, text: rows.map((r) => r.cells[2].textContent.replace(/^[+−\s]/, '')).join('\n') };
    const n = rows.length;
    placePill(rows[rows.length - 1].getBoundingClientRect(), n === 1 ? 'comment on this line' : 'comment on ' + n + ' lines');
  });
  // Opening on pointerup, still inside the tap, lets a phone raise its
  // keyboard for the composer.
  pill.addEventListener('pointerdown', (e) => {
    e.preventDefault(); // keep the selection where the browser allows it
    pressing = true;
  });
  pill.addEventListener('pointerup', () => { openComposer(); pressing = false; });
  pill.addEventListener('pointercancel', () => { pressing = false; });
  pill.addEventListener('click', openComposer); // keyboard
  function openComposer() {
    if (composer.classList.contains('shown') || !lastSel) return;
    const { range, text } = lastSel;
    showComposer({ anchor: anchorFor(range), quote: text.trim().slice(0, 4000) });
    hidePill();
    composer.querySelector('textarea').focus();
  }
  // A refresh replaces the rows a pick points at.
  function dropStalePick() {
    if (picked && !picked.table.isConnected) { clearPicked(); if (!composer.classList.contains('shown')) hidePill(); }
  }

  function submit(now) {
    const ta = composer.querySelector('textarea');
    if (!pending || !ta.value.trim()) return ta.focus();
    send(pending.anchor, pending.quote, ta.value.trim(), now);
    closeComposer();
    clearPicked();
    lastSel = null;
    document.getSelection()?.removeAllRanges();
  }
  composer.addEventListener('submit', (e) => { e.preventDefault(); submit(false); });
  composer.querySelector('.c-send').addEventListener('click', () => submit(true));
  composer.querySelector('.c-cancel').addEventListener('click', () => { closeComposer(); clearPicked(); });
  composer.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); closeComposer(); }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(e.shiftKey); }
  });

  // Asks: questions in the briefing, answered in place. An answer is a
  // comment anchored to the ask, so it batches with everything else.
  content.addEventListener('click', (e) => {
    const choice = e.target.closest('.ask-choices button');
    if (choice) {
      for (const b of choice.parentElement.children) b.classList.toggle('picked', b === choice && !b.classList.contains('picked'));
      saveDraft(choice.closest('.ask'));
      return;
    }
    const act = e.target.closest('.ask-answer button[data-act]');
    if (act) {
      const card = act.closest('.ask');
      const picked = card.querySelector('.ask-choices .picked');
      const text = card.querySelector('.ask-answer textarea').value.trim();
      if (!picked && !text) return card.querySelector('.ask-answer textarea').focus();
      const body = [picked ? 'Choice: ' + picked.dataset.choice : '', text].filter(Boolean).join('\n');
      // Every answer is held until the page's answers go out together: for
      // another rig, under its heading here; for this one, by the last open
      // ask's button or the answers bar.
      const rig = card.dataset.rig;
      send(askAnchor(card), card.querySelector('.ask-q').textContent.trim(), body, false, rig, !rig && act.dataset.act === 'send');
      return;
    }
    // Take a held answer back: its words go back in the box to change.
    const change = e.target.closest('.ask-answer button[data-change]');
    if (change) {
      const card = change.closest('.ask');
      const c = comments.find((x) => x.id === change.dataset.change);
      if (c) {
        const m = c.body.match(/^Choice: (.*)\n?([\s\S]*)$/);
        drafts[askKey(card)] = { text: m ? m[2] : c.body, choice: m ? m[1] : '', at: Date.now() };
        saveDrafts();
        window.parent.postMessage({ discard: c.id }, location.origin);
      }
      return;
    }
    const batch = e.target.closest('.peer-send');
    if (batch) {
      sendPeer(batch.closest('.peer'), true);
      return;
    }
    // A link to another rig: the frame shows it, and puts it on screen in Rex
    // too when a Rex app is there to switch.
    const link = e.target.closest('a[href^="rig:"]');
    if (link) {
      e.preventDefault();
      if (framed) window.parent.postMessage({ showRig: link.getAttribute('href').slice(4), label: link.textContent.trim() }, location.origin);
    }
  });

  content.addEventListener('input', (e) => {
    const card = e.target.closest('.ask-answer textarea') && e.target.closest('.ask');
    if (card) saveDraft(card);
  });
  // ⌘↩ in an answer box does what its button says.
  content.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || !e.target.closest('.ask-answer textarea')) return;
    e.preventDefault();
    e.target.closest('.ask').querySelector('.ask-answer button[data-act]')?.click();
  });

  // The answers bar: this rig's held answers, and a button to send them
  // without answering the rest.
  const answersBar = document.createElement('div');
  answersBar.id = 'answers-bar';
  answersBar.innerHTML = '<span></span><button type=button class=c-hold></button>';
  if (framed) document.body.append(answersBar);
  answersBar.querySelector('button').addEventListener('click', () => {
    window.parent.postMessage({ sendAsks: true }, location.origin);
  });

  // Where each comment stands, marked on the page: a dot in the gutter of a
  // diff line, a badge on a section, an ask showing its answer. Redrawn after
  // every refresh, since a refresh replaces the page.
  const stateWords = { held: 'held', failed: 'not delivered', sent: 'sent', start: 'on it', done: 'handled' };
  // Comments Rig stamped when they were made carry the change their lines
  // belong to; Recto says where those lines are now, so a comment held across
  // an amend still marks what it was about. Asked again after every refresh.
  const stampSpans = new Map(); // comment id -> {start, end}, or null when outdated
  let resolving = 0;
  async function resolveStamps() {
    const stamped = comments.filter((c) => c.anchor.kind === 'diff' && c.anchor.stamp && c.anchor.repo);
    const asked = [];
    let url = 'resolve' + qs;
    for (const c of stamped) {
      const section = content.querySelector(`section.repo[data-repo="${CSS.escape(c.anchor.repo)}"]`);
      if (!section) continue;
      // Resolved in the view this repo shows, the reader's pick or else the
      // agent's lens, since a narrowed view's lines are its commit's.
      const ri = section.id.slice(5);
      const view = views.has(ri) ? views.get(ri) : (lenses.get(ri) || '');
      url = withParam(url, 's=' + encodeURIComponent(ri + '|' + view + '|' + c.anchor.path + '|' + JSON.stringify(c.anchor.stamp)));
      asked.push(c.id);
    }
    const mine = ++resolving;
    if (!asked.length) {
      if (stampSpans.size) { stampSpans.clear(); decorate(); }
      return;
    }
    let answers;
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) return;
      answers = await res.json();
    } catch { return; }
    if (mine !== resolving) return;
    stampSpans.clear();
    asked.forEach((id, i) => {
      const a = answers[i];
      if (a && a.outdated) stampSpans.set(id, null);
      else if (a && a.start) stampSpans.set(id, { start: a.start, end: a.end });
    });
    decorate();
  }

  // Where an answer was given, as rig recorded it. An answer from the window
  // says nothing extra; one given in the rig's pane or relayed by another
  // rig says so, since that's the answer this page didn't see happen.
  // The answer that stands for an ask, by rig's rule: the latest one rig
  // recorded as settling it, else the earliest delivered (answers from before
  // rig settled them). With neither, the newest held one, so an answer still
  // in the tray shows as given. A refused answer is never the decision.
  function standing(list) {
    const settled = list.filter((c) => c.settled);
    if (settled.length) return settled[settled.length - 1];
    const delivered = list.find((c) => c.state !== 'held' && c.state !== 'failed');
    if (delivered) return delivered;
    return list.filter((c) => c.state === 'held').pop();
  }

  function viaWords(c) {
    const at = c.at ? new Date(c.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
    const when = at ? ' at ' + at : '';
    const changed = c.supersedes ? ', changing an earlier answer' : '';
    if (c.via === 'pane') return 'in the pane' + when + changed;
    if (c.via === 'relay') return 'relayed by ' + (c.from || 'another rig') + when + changed;
    if (c.via === 'cos-page') return 'from the chief of staff page' + when + changed;
    return changed ? 'changing an earlier answer' + when : '';
  }

  function decorate() {
    for (const el of content.querySelectorAll('.has-comment')) { el.classList.remove('has-comment'); delete el.dataset.cstate; }
    for (const el of content.querySelectorAll('.c-badge')) el.remove();
    const answered = new Map();
    for (const c of comments) {
      const a = c.anchor;
      if (a.kind === 'ask') { answered.set(a.section, [...(answered.get(a.section) || []), c]); continue; }
      if (a.kind === 'diff' && a.start) {
        const section = content.querySelector(`section.repo[data-repo="${CSS.escape(a.repo)}"]`);
        const file = section && [...section.querySelectorAll('details.file')].find((d) => d.dataset.path === a.path);
        // A stamped comment marks the lines it was written on wherever they
        // are now; one whose lines changed marks nothing.
        const moved = stampSpans.get(c.id);
        const span = moved === undefined ? { start: a.start, end: a.end || a.start } : moved;
        const rows = file && span ? [...file.querySelectorAll('tr')].filter((tr) => {
          const n = tr.cells.length === 3 && parseInt(tr.cells[1].textContent, 10);
          return n >= span.start && n <= span.end;
        }) : [];
        for (const row of rows) { row.classList.add('has-comment'); row.dataset.cstate = c.state; row.title = c.body; }
      } else if (a.kind === 'draft' || a.kind === 'review') {
        const scope = content.querySelector(`section.repo[data-repo="${CSS.escape(a.repo || '')}"]`) || content;
        const [pr, id] = (a.section || '').includes('#') ? a.section.split('#') : [a.kind === 'review' ? a.section : '', a.section];
        const onPR = pr ? `[data-pr="${CSS.escape(pr)}"]` : '';
        const head = a.kind === 'draft'
          ? scope.querySelector(`.draft-card${onPR}[data-draft="${CSS.escape(id || '')}"] .draft-head`)
          : scope.querySelector(`article.review${onPR} .review-head`);
        if (head) {
          const b = document.createElement('span');
          b.className = 'c-badge';
          b.dataset.cstate = c.state;
          b.textContent = stateWords[c.state] || c.state;
          b.title = c.body;
          head.append(b);
        }
      } else if ((a.kind === 'tour' || a.kind === 'brief' || a.kind === 'doc') && a.section) {
        const scope = a.kind === 'doc' ? `section.doc[data-doc="${CSS.escape(a.path || '')}"] ` : '';
        const h = [...content.querySelectorAll(`${scope}article.${a.kind} h1, ${scope}article.${a.kind} h2`)].find((x) => (x.dataset.mark || x.textContent.trim()) === a.section);
        if (h) {
          const b = document.createElement('span');
          b.className = 'c-badge';
          b.dataset.cstate = c.state;
          b.textContent = stateWords[c.state] || c.state;
          b.title = c.body;
          h.append(b);
        }
      }
    }
    const answerOf = (card) => standing(card.dataset.rig
      ? (peerComments[card.dataset.rig] || []).filter((c) => answers(c, card))
      : answered.get(askSection(card)) || []);
    for (const card of content.querySelectorAll('.ask')) {
      const c = answerOf(card);
      const slot = card.querySelector('.ask-answer');
      card.classList.toggle('answered', !!c);
      if (c) card.dataset.cstate = c.state; else delete card.dataset.cstate;
      if (c && drafts[askKey(card)]) { delete drafts[askKey(card)]; saveDrafts(); }
      if (c) {
        slot.innerHTML = '<div class=ask-given></div><span class=c-badge></span><span class=ask-via></span>';
        // The answer as he gave it, without the label the agent reads it by.
        slot.querySelector('.ask-given').textContent = c.body.replace(/^Choice: /, '');
        slot.querySelector('.ask-via').textContent = viaWords(c);
        const b = slot.querySelector('.c-badge');
        b.dataset.cstate = c.state;
        b.textContent = stateWords[c.state] || c.state;
        // A held answer isn't the decision yet, so it can still be taken back.
        if (!card.dataset.rig && framed && (c.state === 'held' || c.state === 'failed')) {
          b.remove();
          const ch = document.createElement('button');
          ch.type = 'button';
          ch.className = 'ask-change';
          ch.dataset.change = c.id;
          ch.textContent = 'change';
          slot.querySelector('.ask-given').after(ch);
        }
      } else if (!slot.querySelector('textarea') && framed) {
        // The button's words are set below, once every card is known.
        slot.innerHTML = '<textarea rows=2 placeholder="answer…"></textarea>'
          + '<div class=c-actions><button type=button data-act=hold class=c-hold>answer</button></div>';
        const d = drafts[askKey(card)];
        if (d) {
          slot.querySelector('textarea').value = d.text || '';
          for (const b of card.querySelectorAll('.ask-choices button')) b.classList.toggle('picked', !!d.choice && b.dataset.choice === d.choice);
        }
      }
    }
    // This rig's answers go out together. Each card's button holds its
    // answer while other asks are open, and on the last open one sends them
    // all, saying how many. The bar sends what's held without the rest.
    if (framed) {
      const own = [...content.querySelectorAll('.ask:not([data-rig])')];
      const open = own.filter((card) => !answerOf(card));
      const ready = own.map(answerOf).filter((c) => c && (c.state === 'held' || c.state === 'failed'));
      for (const card of open) {
        const btn = card.querySelector('.ask-answer button[data-act]');
        if (!btn) continue;
        const last = open.length === 1;
        btn.dataset.act = last ? 'send' : 'hold';
        btn.textContent = !last ? 'answer' : ready.length ? 'send ' + (ready.length + 1) + ' answers' : 'send';
      }
      answersBar.classList.toggle('shown', ready.length > 0);
      answersBar.querySelector('span').textContent = ready.length + (ready.length === 1 ? ' answer ready' : ' answers ready')
        + (open.length ? ' · ' + open.length + ' still open' : '');
      answersBar.querySelector('button').textContent = 'send ' + ready.length;
    }
    // Each rig's held answers go out as one message: by its button, or on
    // their own once every ask that rig has open is answered.
    for (const peer of content.querySelectorAll('.peer[data-rig]')) {
      const cards = [...peer.querySelectorAll('.ask')];
      const held = cards.map(answerOf).filter((c) => c && (c.state === 'held' || c.state === 'failed'));
      let btn = peer.querySelector('.peer-send');
      if (!held.length) { if (btn) btn.remove(); continue; }
      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'peer-send c-hold';
        peer.querySelector('h3').append(btn);
      }
      btn.textContent = 'send ' + held.length;
      if (cards.every(answerOf)) sendPeer(peer);
    }
    // The frame counts what's waiting on the person, and the briefing folds
    // to a strip once nothing in it does. A fold or unfold by hand holds until
    // that count changes.
    const open = [...content.querySelectorAll('.ask')].filter((c) => !answerOf(c)).length;
    const peers = [...new Set([...content.querySelectorAll('.peer[data-rig]')].map((p) => p.dataset.rig))];
    if (framed) window.parent.postMessage({ asks: open, peers }, location.origin);
    const brief = content.querySelector('details.group-brief');
    if (railReady) buildRail();
    if (brief && !(railReady && railOn.matches)) {
      // Folding once everything's answered waits for a fresh page: folding
      // now would yank whatever the reader is looking at up by the
      // briefing's height, right after they answered.
      if (open !== briefSeen) {
        if (briefSeen < 0 || open > briefSeen) briefChoice = null;
        else if (briefChoice === null) briefChoice = brief.open;
        briefSeen = open;
      }
      const want = briefChoice ?? open > 0;
      if (brief.open !== want) { settingBrief = true; brief.open = want; }
      brief.querySelector('.brief-strip').textContent = 'Briefing · '
        + (open ? open + (open === 1 ? ' needs you' : ' need you') : 'nothing needs you');
    }
  }
  let briefChoice = null, briefSeen = -1, settingBrief = false;
  // Held answers already handed to the frame to send, so a redraw before
  // the send lands doesn't send them twice.
  const sending = new Set();
  // A press of the button always tries, so a failed send can be retried.
  function sendPeer(peer, pressed) {
    const rig = peer.dataset.rig;
    const ids = [...peer.querySelectorAll('.ask')]
      .map((card) => (peerComments[rig] || []).filter((c) => answers(c, card)).pop())
      .filter((c) => c && (c.state === 'held' || c.state === 'failed') && (pressed || !sending.has(c.id)))
      .map((c) => c.id);
    if (!ids.length || !framed) return;
    ids.forEach((id) => sending.add(id));
    window.parent.postMessage({ sendRig: rig, ids }, location.origin);
  }
  content.addEventListener('toggle', (e) => {
    if (!e.target.matches('details.group-brief')) return;
    if (settingBrief) settingBrief = false; else briefChoice = e.target.open;
  }, true);

  // Contents: a sheet listing every section and file on the page, so a phone,
  // which has room for no navigator pane, can still jump around a long
  // review. Built fresh each time it opens, from whatever the page shows now.
  const tocBtn = document.createElement('button');
  tocBtn.id = 'toc-btn';
  tocBtn.type = 'button';
  tocBtn.setAttribute('aria-label', 'contents');
  tocBtn.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg>';
  const toc = document.createElement('div');
  toc.id = 'toc';
  toc.innerHTML = '<div class=toc-sheet role=dialog aria-label=contents><div class=toc-head><b>contents</b><button type=button class=toc-lines></button><button type=button class=toc-close>close</button></div><div class=toc-list></div></div>';
  document.body.append(tocBtn, toc);
  const tocList = toc.querySelector('.toc-list');
  const escHTML = (str) => String(str).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function tocHeadings(scope) {
    return [...scope.querySelectorAll('article h1[id], article h2[id]')]
      .filter((h) => !h.closest('details.group-brief'))
      .map((h) => `<button type=button class=toc-h data-goto="${escHTML(h.id)}">${escHTML(h.textContent.replace(/\s*(held|sent|on it|handled|not delivered)$/, '').trim())}</button>`).join('');
  }
  function tocFiles(scope) {
    return [...scope.querySelectorAll('details.file[id]')].map((d) => {
      const st = d.querySelector('summary .st');
      const add = d.querySelector('summary .stat .add'), del = d.querySelector('summary .stat .del');
      const path = d.dataset.path || '';
      const slash = path.lastIndexOf('/');
      return `<button type=button class=toc-f data-goto="${escHTML(d.id)}">`
        + `<span class="st ${st ? escHTML(st.className.replace('st ', '')) : ''}">${st ? escHTML(st.textContent) : ''}</span>`
        + `<span class=toc-path><span class=toc-dir>${escHTML(path.slice(0, slash + 1))}</span>${escHTML(path.slice(slash + 1))}</span>`
        + `<span class=toc-stat>${add ? `<span class=add>${escHTML(add.textContent)}</span> ` : ''}${del ? `<span class=del>${escHTML(del.textContent)}</span>` : ''}</span></button>`;
    }).join('');
  }
  // The stack's views, so a phone can move between the whole stack, a layer
  // and a change from the sheet. Each picks the same view its row does.
  function tocStack(scope) {
    const rows = [...scope.querySelectorAll('details.revs button[data-view]')];
    if (!rows.length) return '';
    return '<div class=toc-stack>' + rows.map((b) => {
      const id = b.querySelector('.rev-id')?.textContent || '';
      const sum = b.querySelector('.rev-sum')?.textContent || '';
      const cls = b.classList.contains('layer-head') ? 'toc-layer' : id ? 'toc-change' : 'toc-whole';
      return `<button type=button class="toc-v ${cls}${b.classList.contains('active') ? ' active' : ''}" data-pick="${escHTML(b.dataset.view)}">`
        + `<span class=rev-id>${escHTML(id)}</span><span class=toc-path>${escHTML(sum)}</span></button>`;
    }).join('') + '</div>';
  }
  function buildToc() {
    let html = '';
    const brief = content.querySelector('details.group-brief');
    if (brief) html += '<button type=button class=toc-top data-goto=":brief">Briefing</button>';
    const groupTour = content.querySelector('.group-tour');
    if (groupTour) html += '<button type=button class=toc-top data-goto=":group-tour">Tour</button>' + tocHeadings(groupTour);
    const tabs = [...content.querySelectorAll('nav.tabs button[data-tab]')];
    const sections = tabs.length
      ? tabs.map((b) => [document.getElementById(b.dataset.tab), b.childNodes[b.querySelector('.tour-dot') ? 1 : 0]?.textContent || b.textContent])
      : [...content.querySelectorAll('section.repo')].map((sec) => [sec, sec.dataset.repo || '']);
    for (const [sec, name] of sections) {
      if (!sec) continue;
      html += `<button type=button class=toc-top data-goto="${escHTML(sec.id)}">${escHTML(String(name).trim())}</button>` + tocStack(sec) + tocHeadings(sec) + tocFiles(sec);
    }
    tocList.innerHTML = html || '<p class=dim>Nothing on this page to jump to.</p>';
  }
  // The rail: the contents, kept in view in place of the tabs. The pages
  // (the Overview, which is the briefing, then each doc) read as one flow,
  // and each repo's code is a place of its own. Every page's headings stay
  // listed under it, and the one in view is marked as the reader scrolls;
  // a repo unfolds into its stack and files while it's open. In a narrow
  // window the rail folds to a strip of ticks, one per row, that opens over
  // the page. A phone keeps the tabs and the contents sheet.
  var railReady = false;
  const railOn = matchMedia('(min-width: 900px), (not (pointer: coarse))');
  const rail = document.createElement('aside');
  rail.id = 'rail';
  rail.setAttribute('aria-label', 'outline');
  document.body.append(rail);
  // Pages or code. The window lands on the pages while anything there is
  // open, and otherwise where the reader last was.
  let pagesMode = null;
  const placeKey = tabKey + ':pages';
  const openAsks = (scope = content) => [...scope.querySelectorAll('.ask:not(.answered)')];
  const hasPages = () => !!content.querySelector('details.group-brief, section.doc, .group-tour');
  function applyPlace() {
    if (!railOn.matches) { document.body.classList.remove('pages-mode'); return; }
    if (pagesMode === null) {
      let stored = null;
      try { stored = sessionStorage.getItem(placeKey); } catch {}
      const act = content.querySelector('.tabbed > section.active');
      pagesMode = openAsks().length > 0 || stored === '1' || (stored === null && !(act && act.matches('section.repo, section.pr')));
    }
    if (!hasPages()) pagesMode = false;
    else if (!content.querySelector('section.repo, section.pr')) pagesMode = true;
    const brief = content.querySelector('details.group-brief');
    if (brief) brief.open = true;
    document.body.classList.toggle('pages-mode', pagesMode);
  }
  function setPages(on) {
    if (pagesMode === on) return;
    pagesMode = on;
    try { sessionStorage.setItem(placeKey, on ? '1' : '0'); } catch {}
    applyPlace();
    buildRail();
  }
  function pageEl(id) {
    if (id === ':brief') return content.querySelector('details.group-brief');
    if (id === ':group-tour') return content.querySelector('.group-tour');
    return document.getElementById(id);
  }
  function railSections() {
    const tabs = [...content.querySelectorAll('nav.tabs button[data-tab]')];
    if (tabs.length) {
      return tabs.map((b) => {
        const sec = document.getElementById(b.dataset.tab);
        const name = (b.childNodes[b.querySelector('.tour-dot') ? 1 : 0]?.textContent || b.textContent).trim();
        const stat = b.querySelector('.stat');
        const kind = !sec ? 'page' : sec.matches('section.repo') ? 'code' : sec.matches('section.pr') ? 'pr' : 'page';
        return { sec, name, kind, stat: stat ? stat.innerHTML : '', active: sec && sec.classList.contains('active') };
      }).filter((s) => s.sec);
    }
    const out = [];
    const tour = content.querySelector('.group-tour');
    if (tour) out.push({ sec: tour, name: 'Tour', kind: 'page', stat: '', active: true });
    for (const sec of content.querySelectorAll('main > section.doc')) out.push({ sec, name: sec.querySelector('.tour-label')?.textContent || sec.dataset.doc || '', kind: 'page', stat: '', active: true });
    for (const sec of content.querySelectorAll('section.repo')) out.push({ sec, name: sec.dataset.repo || '', kind: 'code', stat: '', active: true });
    for (const sec of content.querySelectorAll('main > section.pr')) out.push({ sec, name: sec.querySelector('h1')?.textContent || '', kind: 'pr', stat: '', active: true });
    return out;
  }
  // A page's headings, each marked while an ask under it is open.
  function pageHeadings(scope) {
    const hs = [...scope.querySelectorAll('article h1[id], article h2[id]')]
      .filter((h) => scope.matches('details.group-brief') || !h.closest('details.group-brief'));
    const asks = openAsks(scope);
    return hs.map((h, i) => {
      const next = hs[i + 1];
      const open = asks.some((a) => (h.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING)
        && (!next || (next.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_PRECEDING)));
      return `<button type=button class=toc-h data-goto="${escHTML(h.id)}"><span class=rail-name>${escHTML(h.textContent.replace(/\s*(held|sent|on it|handled|not delivered)$/, '').trim())}</span>${open ? '<span class=rail-dot></span>' : ''}</button>`;
    }).join('');
  }
  function buildRail() {
    const keep = rail.scrollTop;
    let html = '';
    const brief = content.querySelector('details.group-brief');
    const secs = railSections();
    const pages = secs.filter((s) => s.kind === 'page'), code = secs.filter((s) => s.kind === 'code');
    const pageRow = (id, name, scope) => {
      const n = openAsks(scope).length;
      html += `<button type=button class=rail-top data-rail="${escHTML(id)}" data-page><span class=rail-name>${escHTML(name)}</span>${n ? `<span class=rail-count>${n}</span>` : ''}</button>`;
      if (pagesMode) html += `<div class=rail-kids>${pageHeadings(scope)}</div>`;
    };
    if (brief || pages.length) {
      html += '<div class=rail-group>Pages</div>';
      if (brief) pageRow(':brief', 'Overview', brief);
      for (const s of pages) pageRow(s.sec.id || ':group-tour', s.name, s.sec);
    }
    // A pull request is a place of its own, between the reading and the code
    // it's about: its description, review draft and conversation.
    const prs = secs.filter((s) => s.kind === 'pr');
    if (prs.length) html += '<div class=rail-group>Pull requests</div>';
    for (const s of prs) {
      const on = s.active && !pagesMode;
      const repo = s.sec.querySelector('.pr-meta b')?.textContent || '';
      html += `<button type=button class="rail-top${on ? ' active' : ''}" data-rail="${escHTML(s.sec.id)}"><span class=rail-name>${escHTML(s.name)} <span class=rail-sub>${escHTML(repo)}</span></span></button>`;
      if (on) html += '<div class=rail-kids>' + [...s.sec.querySelectorAll(':scope > h2[id]')].map((h) => `<button type=button class=toc-h data-goto="${escHTML(h.id)}"><span class=rail-name>${escHTML(h.textContent.replace(/\s*(held|sent|on it|handled|not delivered)$/, '').trim())}</span></button>`).join('') + '</div>';
    }
    if (code.length) html += '<div class=rail-group>Code</div>';
    for (const s of code) {
      const on = s.active && !pagesMode;
      html += `<button type=button class="rail-top${on ? ' active' : ''}" data-rail="${escHTML(s.sec.id)}"><span class=rail-name>${escHTML(s.name)}</span>${s.stat ? `<span class=rail-stat>${s.stat}</span>` : ''}</button>`;
      if (on) html += `<div class=rail-kids>${tocStack(s.sec)}${tocHeadings(s.sec)}${tocFiles(s.sec)}</div>`;
    }
    rail.innerHTML = html;
    // The folded strip: a tick per row, and the headings and files under
    // them while they fit.
    const kids = [...rail.querySelectorAll('.rail-kids [data-goto]')];
    const ticks = [...rail.querySelectorAll('.rail-top, .rail-kids [data-goto]')]
      .filter((b) => b.matches('.rail-top') || kids.length <= 40)
      .map((b) => b.matches('.rail-top')
        ? `<i class="top${b.classList.contains('active') ? ' here' : ''}${b.querySelector('.rail-count') ? ' t-ask' : ''}" data-rail="${escHTML(b.dataset.rail)}"></i>`
        : `<i class="${b.querySelector('.rail-dot') ? 't-ask' : ''}" data-goto="${escHTML(b.dataset.goto)}"></i>`).join('');
    rail.insertAdjacentHTML('beforeend', `<div class=ticks>${ticks}</div>`);
    rail.scrollTop = keep;
    spy();
  }
  // Where the reader is: the last heading or file, and in the pages the
  // last page, whose top has passed under the sticky bars.
  function spy() {
    const atEnd = window.innerHeight + window.scrollY >= document.body.scrollHeight - 4;
    const rows = [...rail.querySelectorAll('.rail-kids [data-goto]')];
    let current = null;
    for (const r of rows) {
      const el = document.getElementById(r.dataset.goto);
      if (!el || !el.offsetParent) continue;
      if (el.getBoundingClientRect().top < 140) current = r;
    }
    if (atEnd && rows.length) current = rows[rows.length - 1];
    for (const r of rows) r.classList.toggle('here', r === current);
    for (const t of rail.querySelectorAll('.ticks i[data-goto]')) t.classList.toggle('here', !!current && t.dataset.goto === current.dataset.goto);
    if (!pagesMode) return;
    const tops = [...rail.querySelectorAll('.rail-top[data-page]')];
    let page = tops[0] || null;
    for (const t of tops) {
      const el = pageEl(t.dataset.rail);
      if (el && el.offsetParent && el.getBoundingClientRect().top < 140) page = t;
    }
    if (atEnd && current) page = current.closest('.rail-kids')?.previousElementSibling || page;
    for (const t of tops) t.classList.toggle('active', t === page);
    for (const t of rail.querySelectorAll('.ticks i.top[data-rail]')) t.classList.toggle('here', !!page && t.dataset.rail === page.dataset.rail);
  }
  let spyQueued = false;
  window.addEventListener('scroll', () => {
    if (spyQueued) return;
    spyQueued = true;
    requestAnimationFrame(() => { spyQueued = false; spy(); });
  }, { passive: true });
  rail.addEventListener('click', (e) => {
    if (e.target.closest('.ticks')) { rail.classList.add('open'); return; }
    const pick = e.target.closest('[data-pick]');
    if (pick) {
      const row = content.querySelector(`button[data-view="${CSS.escape(pick.dataset.pick)}"]`);
      if (row) row.click();
      return;
    }
    const top = e.target.closest('[data-rail]');
    if (top) {
      rail.classList.remove('open');
      const id = top.dataset.rail;
      if ('page' in top.dataset) {
        setPages(true);
        const el = pageEl(id);
        if (el) window.scrollTo({ top: id === ':brief' ? 0 : el.getBoundingClientRect().top + window.scrollY - 16 });
      } else {
        setPages(false);
        activate(id, true);
        window.scrollTo({ top: 0 });
      }
      return;
    }
    const go = e.target.closest('[data-goto]');
    if (!go) return;
    rail.classList.remove('open');
    const el = document.getElementById(go.dataset.goto);
    if (el && el.matches('details.file') && !el.open) { el.open = true; toggled.set(el.id, true); }
    reveal(go.dataset.goto);
  });
  document.addEventListener('click', (e) => { if (!rail.contains(e.target)) rail.classList.remove('open'); });
  // The frame's needs badge and `n`: the next open ask after the last one
  // shown, wherever it sits, and back to the first after the last.
  let lastAsk = null;
  function nextAsk() {
    const all = openAsks();
    if (!all.length) return false;
    const at = all.indexOf(lastAsk);
    const pick = at >= 0 ? all[(at + 1) % all.length]
      : all.find((a) => a.offsetParent && a.getBoundingClientRect().top > 80) || all[0];
    lastAsk = pick;
    const brief = pick.closest('details.group-brief');
    if (brief) brief.open = true;
    const repo = pick.closest('section.repo');
    if (railOn.matches) setPages(!repo);
    if (repo && repo.matches('.tabbed > section') && !repo.classList.contains('active')) activate(repo.id, true);
    requestAnimationFrame(() => {
      pick.scrollIntoView({ block: 'center', behavior: 'smooth' });
      pick.animate([{ boxShadow: '0 0 0 3px rgba(226,171,126,0.7)' }, { boxShadow: '0 0 0 3px transparent' }], { duration: 1400 });
    });
    return true;
  }
  railOn.addEventListener('change', () => { applyPlace(); buildRail(); });
  applyPlace();
  buildRail();
  railReady = true;

  // Long lines wrap by default; scrolling them sideways keeps code's shape,
  // which some diffs need more than they need everything on screen. The
  // choice is the reader's, kept across pages.
  let lines = 'wrap';
  try { lines = localStorage.getItem('recto-lines') || 'wrap'; } catch {}
  function applyLines() {
    document.body.classList.toggle('scroll-lines', lines === 'scroll');
    toc.querySelector('.toc-lines').textContent = lines === 'scroll' ? 'lines: scroll' : 'lines: wrap';
  }
  applyLines();
  toc.querySelector('.toc-lines').addEventListener('click', (e) => {
    e.stopPropagation();
    // The sheet covers the page, so the reader's place was taken as it
    // opened; measuring now would only find the sheet.
    lines = lines === 'scroll' ? 'wrap' : 'scroll';
    try { localStorage.setItem('recto-lines', lines); } catch {}
    applyLines();
    restoreAnchor(tocAnchor);
  });
  let tocAnchor = null;
  function openToc() { tocAnchor = scrollAnchor(); buildToc(); toc.classList.add('shown'); }
  function closeToc() { toc.classList.remove('shown'); }
  tocBtn.addEventListener('click', openToc);
  toc.addEventListener('click', (e) => {
    if (e.target === toc || e.target.closest('.toc-close')) return closeToc();
    const pick = e.target.closest('[data-pick]');
    if (pick) {
      closeToc();
      const row = content.querySelector(`button[data-view="${CSS.escape(pick.dataset.pick)}"]`);
      if (row) row.click();
      return;
    }
    const go = e.target.closest('[data-goto]');
    if (!go) return;
    closeToc();
    const id = go.dataset.goto;
    if (id === ':brief' || id === ':group-tour') {
      const el = content.querySelector(id === ':brief' ? 'details.group-brief' : '.group-tour');
      if (el.tagName === 'DETAILS') el.open = true;
      el.scrollIntoView({ block: 'start', behavior: 'smooth' });
    } else if (/^(repo|doc)-/.test(id) && document.getElementById(id)?.parentElement.classList.contains('tabbed')) {
      activate(id, true);
      document.getElementById(id).scrollIntoView({ block: 'start', behavior: 'smooth' });
    } else {
      // reveal opens the details around its target, not the target itself,
      // and a file picked from the contents is one to read.
      const el = document.getElementById(id);
      if (el && el.matches('details.file') && !el.open) { el.open = true; toggled.set(el.id, true); }
      reveal(id);
    }
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && toc.classList.contains('shown')) closeToc(); });

  // Keys. The page answers its own (a tab by number, the next or previous
  // tab), and passes any other plain key up, since a key pressed in an
  // iframe never reaches its parent: the frame holds the comments, follow,
  // the switcher and the `?` list of every key, and decides what its keys
  // mean. Typing in a field, and chords the browser owns, are left alone.
  function pickTab(key) {
    const buttons = [...content.querySelectorAll('nav.tabs button[data-tab]')];
    if (!buttons.length) return false;
    const at = buttons.findIndex((b) => b.classList.contains('active'));
    let pick = null;
    if (/^[1-9]$/.test(key)) pick = buttons[+key - 1];
    else if (key === ']') pick = buttons[(at + 1) % buttons.length];
    else if (key === '[') pick = buttons[(at - 1 + buttons.length) % buttons.length];
    if (!pick) return false;
    activate(pick.dataset.tab, true);
    return true;
  }
  function typing(el) {
    return el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
  }
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || typing(e.target)) return;
    const chord = (e.metaKey || e.ctrlKey) && !e.altKey;
    const up = chord && e.shiftKey && e.key === 'Enter' ? 'send'
      : chord && !e.shiftKey && e.key.toLowerCase() === 'k' ? 'switch' : null;
    if (up) {
      if (framed) { e.preventDefault(); window.parent.postMessage({ key: up }, location.origin); }
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (pickTab(e.key)) { e.preventDefault(); return; }
    if (!framed && e.key === 'n' && nextAsk()) { e.preventDefault(); return; }
    if (framed && (e.key.length === 1 || e.key === 'Escape')) window.parent.postMessage({ key: e.key }, location.origin);
  });

  // A parent frame can point this page at code: postMessage({focus: "L0-3-42"}).
  window.addEventListener('message', (e) => {
    if (e.source !== window.parent) return;
    // A tab key pressed while the frame had the keyboard.
    if (e.data && typeof e.data.key === 'string') pickTab(e.data.key);
    if (e.data && typeof e.data.focus === 'string') reveal(e.data.focus);
    // Rig refused to move a repo's start; say why on its button.
    if (e.data && e.data.baselineError) {
      for (const b of content.querySelectorAll('.start-here')) {
        if (b.dataset.repo !== e.data.baselineError.repo) continue;
        b.disabled = false;
        b.textContent = 'start here';
        b.title = e.data.baselineError.error;
        b.classList.add('failed');
      }
    }
    if (e.data && e.data.refresh) refresh();
    if (e.data && e.data.insets && typeof e.data.insets.bottom === 'number') {
      document.documentElement.style.setProperty('--safe-b', e.data.insets.bottom + 'px');
    }
    // The frame's "needs you" badge: bring up the next open ask.
    if (e.data && e.data.brief && !nextAsk()) {
      const brief = content.querySelector('details.group-brief');
      if (brief) {
        brief.open = true;
        if (railOn.matches) setPages(true);
        brief.scrollIntoView({ block: 'start', behavior: 'smooth' });
      }
    }
    // The frame repeats these every few seconds; only a change redraws.
    if (e.data && Array.isArray(e.data.comments)) {
      const was = JSON.stringify(comments);
      comments = e.data.comments;
      if (JSON.stringify(comments) !== was) { steady(decorate); resolveStamps(); }
    }
    if (e.data && e.data.peerComments) {
      const was = JSON.stringify(peerComments);
      peerComments = e.data.peerComments;
      if (JSON.stringify(peerComments) !== was) steady(decorate);
    }
  });
  decorate();
  // A composer left open when the page went away comes back with its words.
  if (framed) {
    try {
      const saved = JSON.parse(localStorage.getItem(composerKey) || 'null');
      if (saved && saved.anchor && Date.now() - saved.at < WEEK) showComposer({ anchor: saved.anchor, quote: saved.quote || '' }, saved.text);
    } catch {}
  }
})();
