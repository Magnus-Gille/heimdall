/* Pointing at a log row reads every scope at that moment. */
/* global document, window */
'use strict';
(function () {
  const clock = document.getElementById('cmd-clock');
  if (clock) { const tick = () => { clock.textContent = `${new Date().toISOString().slice(0, 19).replace('T', ' ')}Z`; }; tick(); window.setInterval(tick, 1000); }
  const log = document.querySelector('.lg tbody'), scopes = [...document.querySelectorAll('.rs[data-points]')].map((el) => ({ el, pts: JSON.parse(el.dataset.points) }));
  if (!log) return;
  function show(at) {
    scopes.forEach(({ el, pts }) => {
      const p = at ? pts.filter((x) => x[0] <= at).pop() : pts[pts.length - 1];
      if (!p) return;
      el.querySelector('.rs-v b').textContent = p[3];
      el.querySelector('.rs-n').textContent = p[4];
      el.querySelector('.rs-d').setAttribute('cx', p[1]); el.querySelector('.rs-d').setAttribute('cy', p[2]);
      el.querySelector('.rs-c').setAttribute('d', at ? `M${p[1]} 320V720` : 'M0 0');
    });
    log.querySelectorAll('tr').forEach((tr) => tr.classList.toggle('on', !!at && tr.dataset.at === at));
  }
  log.addEventListener('pointerover', (e) => { const tr = e.target.closest('tr'); if (tr) show(tr.dataset.at); });
  log.addEventListener('pointerleave', () => show(null));
})();
