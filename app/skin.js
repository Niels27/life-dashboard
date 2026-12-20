/* Look and feel layer: theme toggle, greeting, petals, hero character, one Edit menu per tab. Data logic stays in app.js. */
(() => {
  const $ = (sel, r = document) => r.querySelector(sel);
  const root = document.documentElement;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const ls = { get(k){ try { return localStorage.getItem(k); } catch { return null; } }, set(k, v){ try { localStorage.setItem(k, v); } catch {} } };

  /* theme: follows the system until the button is used */
  const saved = ls.get('ld3.theme'); if (saved) root.dataset.theme = saved;
  const isDark = () => root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  const themeBtn = $('#theme');
  function paintTheme(){ themeBtn.setAttribute('aria-label', isDark() ? 'Switch to light mode' : 'Switch to dark mode'); petals.colors(); }
  themeBtn.addEventListener('click', () => {
    root.classList.add('theming'); setTimeout(() => root.classList.remove('theming'), 500);
    const next = isDark() ? 'light' : 'dark'; root.dataset.theme = next; ls.set('ld3.theme', next); paintTheme();
  });


  /* skin switch: Japanese look (default) or the classic look. Remembered per browser. The classic look is the plain page without the sumi-css block. */
  const sumi = $('#sumi-css'), skinBtn = $('#skin-toggle');
  function applySkin(classic){
    if (classic) root.dataset.skin = 'classic'; else delete root.dataset.skin;
    sumi.disabled = classic;
    const strip = $('#strip'), main = $('main.wrap'), hw = $('header.hero .wrap');
    if (classic) hw.appendChild(strip); else main.prepend(strip);
    skinBtn.textContent = classic ? 'Look: classic' : 'Look: Japanese';
    skinBtn.title = classic ? 'Switch to the Japanese look' : 'Switch to the classic look';
    document.dispatchEvent(new Event('skinchange'));
  }
  skinBtn.addEventListener('click', () => { const c = root.dataset.skin !== 'classic'; ls.set('ld3.skin', c ? 'classic' : 'sumi'); applySkin(c); });
  applySkin(root.dataset.skin === 'classic');

  /* greeting */
  const hr = new Date().getHours();
  $('#hello').textContent = (hr < 5 ? 'Still up' : hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening') + ', Niels';

  /* falling petals, paused off screen and with reduced motion */
  const petals = (() => {
    const cv = $('#petals'), ctx = cv.getContext('2d'), shape = new Path2D('M0 0C-8-4-10-14-3.5-18L0-15 3.5-18C10-14 8-4 0 0Z');
    let col = '#efb4bf', list = [], w = 0, hh = 0, raf = 0, last = 0, vis = true;
    const mk = first => ({x: Math.random() * w, y: first ? Math.random() * hh : -20, sz: .45 + Math.random() * .5, r: Math.random() * 6.28, vr: (Math.random() - .5) * 1.4, vy: 14 + Math.random() * 20, vx: 6 + Math.random() * 14, ph: Math.random() * 6.28, a: .55 + Math.random() * .4});
    function size(){ const r = cv.getBoundingClientRect(), d = Math.min(devicePixelRatio || 1, 2); w = r.width; hh = r.height; cv.width = w * d; cv.height = hh * d; ctx.setTransform(d, 0, 0, d, 0, 0); list = Array.from({length: Math.max(8, Math.round(w / 80))}, () => mk(true)); draw(); }
    function draw(){ ctx.clearRect(0, 0, w, hh); ctx.fillStyle = col; for (const p of list) { ctx.save(); ctx.globalAlpha = p.a; ctx.translate(p.x, p.y); ctx.rotate(p.r); ctx.scale(p.sz * (.6 + .4 * Math.abs(Math.cos(p.ph))), p.sz); ctx.fill(shape); ctx.restore(); } }
    function tick(t){ raf = 0; if (!vis || document.hidden) return; const dt = Math.min(.05, (t - last) / 1000 || .016); last = t; for (const p of list) { p.ph += dt * 1.6; p.x += (p.vx + Math.sin(p.ph) * 12) * dt; p.y += p.vy * dt; p.r += p.vr * dt; if (p.y > hh + 20 || p.x > w + 30) Object.assign(p, mk(false), {x: Math.random() * w * .9 - 30}); } draw(); raf = requestAnimationFrame(tick); }
    const run = () => { if (!reduce && !raf && vis && !document.hidden) raf = requestAnimationFrame(tick); };
    new IntersectionObserver(e => { vis = e[0].isIntersecting; run(); }).observe(cv);
    document.addEventListener('visibilitychange', run);
    new ResizeObserver(size).observe(cv);
    return { colors(){ col = getComputedStyle(root).getPropertyValue('--petal').trim() || col; draw(); }, run };
  })();
  paintTheme(); petals.run();

  /* hero character: the same girl as in the exercise drawings */
  if (window.Figures) {
    const g = $('#girl'); window.Figures.setStyle('ponytail');
    g.innerHTML = window.Figures.svg('db_curl', 0, 'fig');
    const el = g.querySelector('svg'); if (el && !reduce) window.Figures.animate(el);
  }

  /* one Edit control per tab; the original edit dialogs stay in the page and are opened from here */
  const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>';
  const MENUS = {
    overview: [['Edit pages', '[data-linkedit]']],
    health: [['Edit past entries', '[data-hedit]'], ['Edit body stats', '[data-bodyedit]'], ['Edit measurement list', '#edit-meas']]
  };
  for (const id of ['overview', 'health', 'fitness']) {
    const view = $('#v-' + id); if (!view) continue;
    const vt = document.createElement('div'); vt.className = 'vt';
    if (id === 'fitness') {
      vt.innerHTML = `<button class="btn" type="button" aria-pressed="false">${ICON}<span>Edit plan</span></button>`;
      const b = vt.firstChild;
      b.addEventListener('click', () => { const on = document.body.classList.toggle('editing'); b.setAttribute('aria-pressed', String(on)); b.lastChild.textContent = on ? 'Done editing' : 'Edit plan'; });
    } else if (MENUS[id].length === 1) {
      vt.innerHTML = `<button class="btn" type="button">${ICON}<span>${MENUS[id][0][0]}</span></button>`;
      vt.firstChild.addEventListener('click', () => document.querySelector(MENUS[id][0][1])?.click());
    } else {
      vt.innerHTML = `<button class="btn" type="button" aria-haspopup="menu" aria-expanded="false">${ICON}<span>Edit</span></button><div class="menu" role="menu" hidden>${MENUS[id].map((m, i) => `<button type="button" role="menuitem" data-i="${i}">${m[0]}</button>`).join('')}</div>`;
      const b = vt.firstChild, menu = vt.lastChild;
      const close = () => { menu.hidden = true; b.setAttribute('aria-expanded', 'false'); };
      b.addEventListener('click', e => { e.stopPropagation(); menu.hidden = !menu.hidden; b.setAttribute('aria-expanded', String(!menu.hidden)); });
      menu.addEventListener('click', e => { const t = e.target.closest('button'); if (!t) return; close(); const target = document.querySelector(MENUS[id][+t.dataset.i][1]); if (target) target.click(); });
      document.addEventListener('click', e => { if (!vt.contains(e.target)) close(); });
      document.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
    }
    view.prepend(vt);
  }
})();
