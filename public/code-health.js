/* Pointing at a log row reads every scope at that moment, and switching
   repos/periods swaps <main> from an in-memory prefetched cache for instant feel. */
/* global document, window, fetch, DOMParser, URL */
'use strict';
(function () {
  const CACHE_TTL_MS = 60000;
  const cache = new Map();
  const inflight = new Map();

  const clock = document.getElementById('cmd-clock');
  if (clock) {
    const tick = () => { clock.textContent = `${new Date().toISOString().slice(0, 19).replace('T', ' ')}Z`; };
    tick();
    window.setInterval(tick, 1000);
  }

  function bindScopes() {
    const log = document.querySelector('.lg tbody');
    const scopes = [...document.querySelectorAll('.rs[data-points]')].map((el) => ({ el, pts: JSON.parse(el.dataset.points) }));
    if (!log) return;
    function show(at) {
      scopes.forEach(({ el, pts }) => {
        const p = at ? pts.filter((x) => x[0] <= at).pop() : pts[pts.length - 1];
        if (!p) return;
        el.querySelector('.rs-v b').textContent = p[3];
        el.querySelector('.rs-n').textContent = p[4];
        el.querySelector('.rs-d').setAttribute('cx', p[1]);
        el.querySelector('.rs-d').setAttribute('cy', p[2]);
        el.querySelector('.rs-c').setAttribute('d', at ? `M${p[1]} 320V720` : 'M0 0');
      });
      log.querySelectorAll('tr').forEach((tr) => tr.classList.toggle('on', !!at && tr.dataset.at === at));
    }
    log.addEventListener('pointerover', (e) => { const tr = e.target.closest('tr'); if (tr) show(tr.dataset.at); });
    log.addEventListener('pointerleave', () => show(null));
  }

  function normalizeUrl(href) {
    try {
      const u = new URL(href, window.location.origin);
      if (u.origin !== window.location.origin || u.pathname !== '/code-health') return null;
      return `${u.pathname}${u.search}`;
    } catch { return null; }
  }

  function fetchPage(url) {
    const hit = cache.get(url);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return Promise.resolve(hit.html);
    if (inflight.has(url)) return inflight.get(url);
    const p = fetch(url, { headers: { Accept: 'text/html' } })
      .then((res) => { if (!res.ok) throw new Error(`HTTP ${res.status}`); return res.text(); })
      .then((html) => {
        cache.set(url, { at: Date.now(), html });
        inflight.delete(url);
        return html;
      })
      .catch((err) => {
        inflight.delete(url);
        throw err;
      });
    inflight.set(url, p);
    return p;
  }

  let navSeq = 0;
  async function swapTo(url, pushState) {
    const seq = ++navSeq;
    try {
      const html = await fetchPage(url);
      if (seq !== navSeq) return;
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const nextMain = doc.querySelector('main');
      const curMain = document.querySelector('main');
      if (!nextMain || !curMain) { window.location.assign(url); return; }
      curMain.replaceWith(nextMain);
      if (doc.title) document.title = doc.title;
      if (pushState) window.history.pushState({ url }, '', url);
      bindScopes();
    } catch {
      if (seq === navSeq) window.location.assign(url);
    }
  }

  function prefetchSiblings() {
    const links = [...document.querySelectorAll('main a[href^="/code-health?repo="]')];
    const urls = [...new Set(links.map((a) => normalizeUrl(a.getAttribute('href'))).filter(Boolean))];
    const cur = `${window.location.pathname}${window.location.search}`;
    const queue = urls.filter((u) => u !== cur && !cache.has(u));
    const runWorker = async () => {
      while (queue.length) {
        const next = queue.shift();
        try { await fetchPage(next); } catch { /* best-effort prefetch */ }
      }
    };
    runWorker();
    runWorker();
  }

  // Seed current page into cache immediately so Back/switching back is 0ms.
  const currentUrl = `${window.location.pathname}${window.location.search}`;
  cache.set(currentUrl, { at: Date.now(), html: document.documentElement.outerHTML });

  document.addEventListener('pointerenter', (e) => {
    const a = e.target?.closest?.('main a[href^="/code-health"]');
    const url = a ? normalizeUrl(a.getAttribute('href')) : null;
    if (url) fetchPage(url).catch(() => {});
  }, true);

  document.addEventListener('focusin', (e) => {
    const a = e.target?.closest?.('main a[href^="/code-health"]');
    const url = a ? normalizeUrl(a.getAttribute('href')) : null;
    if (url) fetchPage(url).catch(() => {});
  });

  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target?.closest?.('main a[href^="/code-health"]');
    if (!a) return;
    const url = normalizeUrl(a.getAttribute('href'));
    if (!url) return;
    e.preventDefault();
    if (url === `${window.location.pathname}${window.location.search}`) return;
    swapTo(url, true);
  });

  window.addEventListener('popstate', () => {
    const url = `${window.location.pathname}${window.location.search}`;
    if (window.location.pathname === '/code-health') swapTo(url, false);
  });

  bindScopes();
  window.setTimeout(prefetchSiblings, 200);
})();
