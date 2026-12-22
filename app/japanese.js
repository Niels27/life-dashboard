/* Japanese tab: daily hiragana + words, weekly and 3-weekly quizzes. Data: see docs/japanese.md.
   Lessons come from ja-seed.js, overridden per day by the db collection ja_lessons. Progress in ja_state/progress,
   own memory hints in ja_mnemonics/<u+hex>. Reference strokes: ja-kana.js (KanjiVG, CC BY-SA 3.0). */
(() => {
const KANA = window.JA_KANA || [], SEED = window.JA_SEED || [];
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pad = n => String(n).padStart(2, '0');
const iso = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const rom = c => KANA.find(k => k.c === c)?.r || '';
const uid = c => 'u' + c.codePointAt(0).toString(16);
const J = {db: null, rerender: () => {}, lessons: null, prog: {passPct: 70, days: {}, weekly: {}, big: {}}, mn: {}, loaded: false,
  mode: 'today', lock: false, quiz: null, charSel: null, mnEdit: null, today: {draw: null, quiz: null}, msg: ''};

/* ---------- speech ---------- */
/* Browser text-to-speech only: the voice is whatever Japanese voice the device has. We prefer a female one and raise the pitch. */
const FEMALE = /nanami|haruka|ayumi|kyoko|sayaka|mizuki|ichika|female|google|o-ren|hikari|shiori|mei\b/i;
let curUtter = null;
const synth = 'speechSynthesis' in window ? window.speechSynthesis : null;
function jaVoices(){ return synth ? synth.getVoices().filter(v => /^ja([-_]|$)/i.test(v.lang)) : []; }
function pickVoice(){ const v = jaVoices(), loc = v.filter(x => x.localService); return loc.find(x => FEMALE.test(x.name)) || loc[0] || v.find(x => FEMALE.test(x.name)) || v[0] || null; }
function setPlaying(text, on){
  for (const b of document.querySelectorAll('[data-ja=say]')) if (b.dataset.t === text) b.classList.toggle('ja-playing', on);
}
function note(t){ J.voiceNote = t; const n = $('#ja-note'); if (n) n.textContent = t || ''; }
function say(t, slow){
  if (!synth) { note('This browser has no speech output.'); return false; }
  const v = pickVoice();
  if (!v) note('No Japanese voice found on this device, so the browser may stay silent or read it badly. On Windows install the Japanese language pack (Settings > Time & language > Speech); Edge also offers the natural voice "Nanami".'); else note('');
  synth.cancel(); if (curUtter) setPlaying(curUtter.text, false);
  const u = new SpeechSynthesisUtterance(t); u.lang = 'ja-JP'; u.rate = slow ? .45 : .85; u.pitch = 1.5; u.volume = 1;
  if (v) u.voice = v;
  let started = false;
  u.onstart = () => { started = true; setPlaying(t, true); };
  const stop = () => setPlaying(t, false);
  u.onend = stop;
  u.onerror = e => { stop(); if (e.error && e.error !== 'canceled' && e.error !== 'interrupted') note('Speech failed: ' + e.error); };
  curUtter = u;
  setTimeout(() => { synth.speak(u); if (synth.paused) synth.resume(); }, 60);
  setTimeout(() => { if (curUtter === u && !started) { setPlaying(t, false); note(`The browser did not start speaking. Japanese voices found: ${jaVoices().length}, chosen: ${v ? v.name + (v.localService ? ' (local)' : ' (online)') : 'none'}. A browser with no usable voice, such as some app shells, stays silent.`); } }, 1800);
  return true;
}
document.addEventListener('contextmenu', e => { const b = e.target.closest('[data-ja=say]'); if (b) { e.preventDefault(); say(b.dataset.t, true); } });
if (synth) { synth.getVoices(); synth.onvoiceschanged = () => {}; }

/* ---------- data ---------- */
// merged per day, so one db lesson does not hide all the built-in ones
const lessons = () => [...new Map([...SEED, ...(J.lessons || [])].map(l => [l.day, l])).values()].sort((a, b) => a.day - b.day);
const pass = () => Math.min(100, Math.max(1, +J.prog.passPct || 70));
const dayDone = n => !!J.prog.days?.[n]?.done;
const doneCount = () => Object.values(J.prog.days || {}).filter(d => d.done).length;
function currentLesson(){
  const L = lessons(), t = iso();
  const doneToday = Object.entries(J.prog.days || {}).find(([, d]) => d.done && d.date === t);
  if (doneToday) return {n: +doneToday[0], doneToday: true};
  let n = 1; while (dayDone(n)) n++;
  return {n: Math.min(n, L.length ? L[L.length - 1].day : 1), doneToday: false, finished: n > (L.length ? L[L.length - 1].day : 0)};
}
const lessonByDay = n => lessons().find(l => l.day === n);
const shownDay = () => J.viewDay != null && lessonByDay(J.viewDay) ? J.viewDay : currentLesson().n;
function streak(){
  const dates = new Set(Object.values(J.prog.days || {}).filter(d => d.done).map(d => d.date));
  let d = new Date(); if (!dates.has(iso(d))) d.setDate(d.getDate() - 1);
  let s = 0; while (dates.has(iso(d))) { s++; d.setDate(d.getDate() - 1); }
  return s;
}
function due(){
  const c = doneCount(), w = Math.floor(c / 7), b = Math.floor(c / 21);
  // oldest unfinished block, so a skipped weekly quiz is not lost once the next block unlocks
  const first = (rec, upTo) => { for (let i = 1; i <= upTo; i++) if (!rec?.[i]) return i; return 0; };
  return {weekly: first(J.prog.weekly, w), big: first(J.prog.big, b)};
}
function saveProg(){
  if (!J.db) return;
  J.saving = (J.saving || 0) + 1; J.msg = '';
  let data; try { data = JSON.parse(JSON.stringify(J.prog)); } catch (e) { data = J.prog; }
  return J.db.doc('ja_state/progress').set(data).catch(e => { J.msg = 'Could not save progress: ' + (e && e.message || e); J.rerender(); }).finally(() => { J.saving--; });
}
/* fav is the index of the starred (main) hint, -1 for none. Starring a built-in hint copies the list into ja_mnemonics. */
function mnemonics(c){
  const o = J.mn[uid(c)];
  if (o && Array.isArray(o.items)) return {items: o.items, custom: true, fav: Number.isInteger(o.fav) && o.fav < o.items.length ? o.fav : -1};
  return {items: lessons().find(l => l.kana === c)?.mnemonics || [], custom: false, fav: -1};
}
function saveMn(c, items, fav = -1){
  const doc = {c, items, fav, updatedAt: new Date().toISOString()};
  J.mn[uid(c)] = doc; // optimistic, so the UI updates before the snapshot arrives
  return J.db.doc('ja_mnemonics/' + uid(c)).set(doc).catch(() => { J.msg = 'Could not save hint.'; });
}
const favHint = c => { const m = mnemonics(c); return m.items[m.fav] || ''; };
/* Escapes text and wraps every hiragana that has a starred hint in a span whose tooltip is that hint. */
const tip = s => esc(s).replace(/[\u3041-\u3096]/g, c => { const h = favHint(c); return h ? `<span class="ja-tip" title="${esc(h)}">${c}</span>` : c; });

/* ---------- drawing ---------- */
const SAMPLES = 48;
const refCache = {};
function refPts(k){
  if (refCache[k.c]) return refCache[k.c];
  const NS = 'http://www.w3.org/2000/svg';
  return refCache[k.c] = k.s.map(d => {
    const p = document.createElementNS(NS, 'path'); p.setAttribute('d', d);
    const L = p.getTotalLength(), pts = [];
    for (let i = 0; i < SAMPLES; i++) { const q = p.getPointAtLength(L * i / (SAMPLES - 1)); pts.push({x: q.x, y: q.y}); }
    return pts;
  });
}
function resample(pts, n){
  const seg = [0]; for (let i = 1; i < pts.length; i++) seg.push(seg[i-1] + Math.hypot(pts[i].x - pts[i-1].x, pts[i].y - pts[i-1].y));
  const L = seg[seg.length - 1] || 1, out = []; let j = 1;
  for (let i = 0; i < n; i++) {
    const t = L * i / (n - 1); while (j < pts.length - 1 && seg[j] < t) j++;
    const a = pts[j-1], b = pts[j], s = seg[j] - seg[j-1] || 1, u = Math.min(1, Math.max(0, (t - seg[j-1]) / s));
    out.push({x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u});
  }
  return out;
}
const meanDist = (a, b) => a.reduce((s, p, i) => s + Math.hypot(p.x - b[i].x, p.y - b[i].y), 0) / a.length;
const SNAP = 13;
/* Shape distance: how far each point is from the nearest point of the other stroke, both ways. Comparing point i with point i
   punished correct strokes drawn with a wobble or an uneven length. Direction is checked separately. Units are the 109-wide box. */
const nearDist = (a, b) => a.reduce((s, p) => s + Math.min(...b.map(q => Math.hypot(p.x - q.x, p.y - q.y))), 0) / a.length;
const shapeDist = (u, r) => (nearDist(u, r) + nearDist(r, u)) / 2;
const rightWay = (u, r) => meanDist(u, r) <= meanDist(u.slice().reverse(), r);
const quality = d => Math.min(1, Math.max(.6, 1 - (d - 4) / 20));

/* Canvas cannot read colour tokens such as light-dark(...): resolve a CSS variable to a plain rgb colour (cached for half a second so a theme switch is picked up). */
let colCache = {}, colAt = 0;
function varColor(el, n){
  const now = performance.now(); if (now - colAt > 500) { colCache = {}; colAt = now; }
  if (colCache[n]) return colCache[n];
  const p = document.createElement('span'); p.style.cssText = 'position:absolute;visibility:hidden;color:var(' + n + ')'; el.parentNode.appendChild(p);
  const c = getComputedStyle(p).color; p.remove(); return colCache[n] = c || '#888';
}
function drawer(host, k, onScore){
  J.free = false;
  const refs = refPts(k), SZ = 320;
  host.innerHTML = `<canvas width="${SZ}" height="${SZ}" aria-label="Drawing area for ${esc(k.c)}" style="width:${SZ}px;max-width:100%;aspect-ratio:1;touch-action:none;border:1px solid var(--line);border-radius:12px;background:var(--bg);cursor:crosshair"></canvas>
  <div class="ja-row"><button class="btn" data-a="clear" type="button">Clear</button><button class="btn" data-a="free" type="button">Free draw</button><label class="ja-chk"><input type="checkbox" data-a="ghost" checked> Guide</label></div>
  <div class="ja-res" aria-live="polite"></div>`;
  const cv = host.querySelector('canvas'), ctx = cv.getContext('2d'), res = host.querySelector('.ja-res');
  const sc = SZ / 109, css = n => varColor(cv, n);
  const st = {strokes: [], cur: null, misses: 0, ghost: true, anim: null, flash: null, snap: null, done: false, t0: performance.now()};
  const pt = e => { const r = cv.getBoundingClientRect(); return {x: (e.clientX - r.left) / r.width * 109, y: (e.clientY - r.top) / r.height * 109}; };
  const line = (pts, w, col) => { if (pts.length < 2) return; ctx.beginPath(); pts.forEach((p, i) => i ? ctx.lineTo(p.x * sc, p.y * sc) : ctx.moveTo(p.x * sc, p.y * sc)); ctx.lineWidth = w; ctx.strokeStyle = col; ctx.lineCap = ctx.lineJoin = 'round'; ctx.stroke(); };
  function paint(){
    ctx.clearRect(0, 0, SZ, SZ);
    ctx.lineWidth = 1; ctx.strokeStyle = css('--line'); ctx.setLineDash([5, 5]); ctx.beginPath(); ctx.moveTo(SZ/2, 0); ctx.lineTo(SZ/2, SZ); ctx.moveTo(0, SZ/2); ctx.lineTo(SZ, SZ/2); ctx.stroke(); ctx.setLineDash([]);
    if (st.ghost) refs.forEach(r => line(r, 12, css('--line')));
    if (st.anim) st.anim.forEach(r => line(r, 7, css('--mute')));
    st.strokes.forEach(s => line(s.pts, 7, s.q > .6 ? css('--ink') : css('--amber')));
    if (st.snap) line(st.snap.pts, 7, css('--blue'));
    if (st.cur) line(st.cur, 6, css('--blue'));
    if (st.flash) line(st.flash, 6, css('--red'));
  }
  function result(){
    const got = st.strokes.length, tot = refs.length;
    const mean = st.strokes.reduce((s, x) => s + x.q, 0) / tot;
    const score = Math.max(0, Math.round(mean * 100 - Math.min(10, 2 * st.misses)));
    const ok = got === tot && score >= pass();
    res.innerHTML = got < tot ? `<span class="muted">${got} of ${tot} strokes. ${st.msg || ''}</span>`
      : `<b class="${ok ? 'ja-ok' : 'ja-bad'}">${score}% accuracy</b> ${ok ? 'Passed.' : `Below ${pass()}%. Clear and try again.`}`;
    if (got === tot && !st.done) { st.done = true; onScore(score, ok); }
  }
  cv.addEventListener('pointerdown', e => { if (st.snap) return; cv.setPointerCapture(e.pointerId); st.cur = [pt(e)]; st.anim = null; st.t0 = performance.now(); J.lock = true; paint(); });
  cv.addEventListener('pointermove', e => { if (!st.cur) return; st.cur.push(pt(e)); paint(); });
  const end = () => {
    if (!st.cur) return; const raw = st.cur; st.cur = null;
    if (raw.length < 5 || meanDist(resample(raw, 2), [raw[0], raw[0]]) < 3) { paint(); return; }
    const u = resample(raw, SAMPLES), used = new Set(st.strokes.map(s => s.idx));
    let best = -1, bd = 1e9;
    refs.forEach((r, i) => { if (used.has(i)) return; if (!rightWay(u, r)) return; const d = shapeDist(u, r); if (d < bd) { bd = d; best = i; } });
    if (best >= 0 && bd <= SNAP) {
      const next = refs.findIndex((_, i) => !used.has(i));
      let q = quality(bd); st.msg = '';
      if (best !== next) { q *= .95; st.msg = 'Check the stroke order.'; }
      const t0 = performance.now();
      const step = now => {
        const f = Math.min(1, (now - t0) / 220);
        st.snap = {pts: u.map((p, i) => ({x: p.x + (refs[best][i].x - p.x) * f, y: p.y + (refs[best][i].y - p.y) * f}))}; paint();
        if (f < 1) requestAnimationFrame(step); else { st.snap = null; st.strokes.push({idx: best, q, pts: refs[best]}); paint(); result(); }
      };
      requestAnimationFrame(step);
    } else {
      st.misses++; st.msg = 'That stroke did not match; check shape, direction and position.'; st.flash = u; paint();
      setTimeout(() => { st.flash = null; paint(); result(); }, 450);
    }
  };
  cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
  host.addEventListener('click', e => {
    const a = e.target.closest('[data-a]')?.dataset.a; if (!a || st.snap) return;
    if (a === 'clear') { st.strokes = []; st.misses = 0; st.done = false; st.msg = ''; st.t0 = performance.now(); paint(); res.innerHTML = ''; J.lock = false; }
    else if (a === 'ghost') { st.ghost = e.target.checked; paint(); }
    else if (a === 'free') { st.dead = true; freeDraw(host, () => drawer(host, k, onScore), k); }
  });
  /* idle loop: show the stroke order animation whenever nothing has been drawn yet */
  const per = 700, gap = 1400;
  const loop = now => {
    if (st.dead || !cv.isConnected) return;
    if (!st.strokes.length && !st.cur && !st.snap && !st.flash) {
      const total = refs.length * per + gap, t = (now - st.t0) % total, shown = [];
      for (let i = 0; i < refs.length; i++) { const f = Math.min(1, Math.max(0, (t - i * per) / per)); if (f > 0) shown.push(refs[i].slice(0, Math.max(2, Math.round(f * SAMPLES)))); }
      st.anim = shown; paint();
    } else if (st.anim) { st.anim = null; paint(); }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  paint();
}

function freeDraw(host, back, k){
  const W = 560, H = 320; J.lock = true;
  host.innerHTML = `<div class="ja-fwrap" style="position:relative;width:${W}px;max-width:100%"><canvas width="${W}" height="${H}" aria-label="Free drawing area" style="display:block;width:100%;aspect-ratio:${W}/${H};touch-action:none;border:1px solid var(--line);border-radius:12px;background:var(--bg);cursor:crosshair"></canvas>${k ? `<canvas class="ja-hint" width="220" height="220" aria-label="Stroke order of ${esc(k.c)}" style="position:absolute;left:8px;top:8px;width:104px;height:104px;pointer-events:none;border-radius:10px;background:color-mix(in srgb,var(--bg) 80%,transparent)"></canvas>` : ''}</div><div class="ja-row"><button class="btn" data-a="fclear" type="button">Clear</button><button class="btn primary" data-a="fback" type="button">Back to practice</button></div><p class="muted small">Free draw: write anything, nothing is scored.</p>`;
  const cv = host.querySelector('canvas'), ctx = cv.getContext('2d'); let cur = null;
  ctx.lineWidth = 6; ctx.lineCap = ctx.lineJoin = 'round'; ctx.strokeStyle = varColor(cv, '--ink');
  /* small looping stroke-order animation in the top-left corner, on its own canvas so clearing the drawing never touches it */
  const hc = host.querySelector('canvas.ja-hint');
  if (hc && k) {
    const hx = hc.getContext('2d'), refs = refPts(k), HS = 220, hs = HS / 109, per = 700, gap = 1400, t0 = performance.now(), cs = n => varColor(hc, n);
    const seg = (pts, w, col) => { if (pts.length < 2) return; hx.beginPath(); pts.forEach((p, i) => i ? hx.lineTo(p.x * hs, p.y * hs) : hx.moveTo(p.x * hs, p.y * hs)); hx.lineWidth = w; hx.strokeStyle = col; hx.lineCap = hx.lineJoin = 'round'; hx.stroke(); };
    const hloop = now => {
      if (!hc.isConnected) return;
      hx.clearRect(0, 0, HS, HS); refs.forEach(r => seg(r, 12, cs('--line')));
      const t = (now - t0) % (refs.length * per + gap);
      for (let i = 0; i < refs.length; i++) { const f = Math.min(1, Math.max(0, (t - i * per) / per)); if (f > 0) seg(refs[i].slice(0, Math.max(2, Math.round(f * SAMPLES))), 9, cs('--ink')); }
      requestAnimationFrame(hloop);
    };
    requestAnimationFrame(hloop);
  }
  const pt = e => { const r = cv.getBoundingClientRect(); return [(e.clientX - r.left) / r.width * W, (e.clientY - r.top) / r.height * H]; };
  cv.addEventListener('pointerdown', e => { cv.setPointerCapture(e.pointerId); cur = pt(e); ctx.beginPath(); ctx.moveTo(...cur); ctx.lineTo(cur[0] + .1, cur[1]); ctx.stroke(); });
  cv.addEventListener('pointermove', e => { if (!cur) return; const p = pt(e); ctx.beginPath(); ctx.moveTo(...cur); ctx.lineTo(...p); ctx.stroke(); cur = p; });
  const up = () => { cur = null; }; cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
  host.addEventListener('click', e => { const a = e.target.closest('[data-a]')?.dataset.a; if (a === 'fclear') ctx.clearRect(0, 0, W, H); else if (a === 'fback') { J.lock = false; back(); } });
}

/* ---------- quizzes ---------- */
const allWords = () => lessons().flatMap(l => l.words || []);
function distract(correct, pool, key, n = 3){
  return shuffle([...new Set(pool.map(key))].filter(x => x !== key(correct))).slice(0, n);
}
function wordQ(w, dir){
  const pool = allWords();
  if (dir === 'en') { // Japanese word -> meaning
    const ch = shuffle([w.en, ...distract(w, pool, x => x.en)]);
    return {t: 'mc', key: 'w:' + w.jp, prompt: 'What does this mean?', big: w.jp, sub: w.r, rm: 'sub', jp: w.jp, say: w.jp, choices: ch, ans: ch.indexOf(w.en)};
  }
  if (dir === 'listen') {
    const ch = shuffle([w.en, ...distract(w, pool, x => x.en)]);
    return {t: 'mc', key: 'w:' + w.jp, prompt: 'Listen. What does it mean?', big: '?', say: w.jp, auto: true, choices: ch, ans: ch.indexOf(w.en)};
  }
  const fmt = x => `${x.jp} (${x.r})`, os = shuffle([w, ...shuffle(pool.filter(x => x.en !== w.en)).slice(0, 3)]), ch = os.map(fmt);
  return {t: 'mc', key: 'w:' + w.jp, prompt: 'How do you say this in Japanese?', rm: 'ch', big: w.en, choices: ch, csay: os.map(x => x.jp), ans: os.indexOf(w)};
}
/* Romaji for order tiles: a known word uses its stored reading, anything else is converted from kana.
   shortcut: a trailing は/へ/を is read as a particle for any unknown token, so an unknown word that ends in は gets split wrongly; add it to NOPART. */
const ROM = {}; KANA.forEach(k => { ROM[k.c] = k.r; }); ROM['を'] = 'o';
const DK = 'が ga ぎ gi ぐ gu げ ge ご go ざ za じ ji ず zu ぜ ze ぞ zo だ da ぢ ji づ zu で de ど do ば ba び bi ぶ bu べ be ぼ bo ぱ pa ぴ pi ぷ pu ぺ pe ぽ po'.split(' ');
for (let i = 0; i < DK.length; i += 2) ROM[DK[i]] = DK[i + 1];
const SMALL = {'ゃ': 'ya', 'ゅ': 'yu', 'ょ': 'yo'}, PART = {'は': 'wa', 'へ': 'e', 'を': 'o'}, NOPART = ['こんにちは', 'こんばんは'];
function toRomaji(s){
  const cs = [...s]; let out = '', dbl = false;
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i];
    if (c === 'っ') { dbl = true; continue; }
    if (c === 'ー') { out += out.slice(-1); continue; }
    let r = ROM[c]; if (r === undefined) { out += c; continue; }
    const y = SMALL[cs[i + 1]];
    if (y) { r = /(sh|ch|j)i$/.test(r) ? r.slice(0, -1) + y.slice(1) : r.slice(0, -1) + y; i++; }
    if (dbl) { r = (r.startsWith('ch') ? 't' : r[0]) + r; dbl = false; }
    out += r;
  }
  return out;
}
function tokRomaji(t){
  const w = allWords().find(x => x.jp === t); if (w) return w.r.toLowerCase();
  const last = t.slice(-1);
  if (t.length > 1 && PART[last] && !NOPART.includes(t)) return toRomaji(t.slice(0, -1)) + ' ' + PART[last];
  if (t.length > 2 && last === 'か') return toRomaji(t.slice(0, -1)) + ' ka';
  return PART[t] || toRomaji(t);
}
/* Romaji in quizzes would give the answer away, so it is hidden unless the question uses a kana not taught yet (up to today's lesson).
   A per-question button reveals it on demand, and it always shows after answering. */
const learnedKana = () => { const n = Math.max(currentLesson().n, shownDay()); return new Set(lessons().filter(l => l.day <= n).map(l => l.kana)); };
// dakuten and small kana count as learned once their base character is
const SMALL_BASE = {'ゃ': 'や', 'ゅ': 'ゆ', 'ょ': 'よ', 'っ': 'つ'};
const hasUnlearned = s => { const L = learnedKana(); return [...s].some(ch => /[\u3041-\u309f]/.test(ch) && !L.has(SMALL_BASE[ch] || ch.normalize('NFD')[0])); };
const tile = (t, attrs, cls = '', r = true) => `<button class="btn ja-tile ${cls}" ${attrs} type="button"><span class="ja-t-jp">${tip(t)}</span><span class="ja-t-r">${r ? esc(tokRomaji(t)) : '&nbsp;'}</span></button>`;
function sentQ(s){
  if (Array.isArray(s.tokens) && s.tokens.length > 1) return {t: 'order', key: 's:' + s.jp, prompt: 'Put the words in order', rm: 'tile', jp: s.tokens.join(''), big: s.en, tokens: shuffle(s.tokens), answer: s.tokens, say: s.jp};
  const pool = lessons().flatMap(l => l.sentences || []), ch = shuffle([s.en, ...shuffle(pool.filter(x => x.en !== s.en)).slice(0, 3).map(x => x.en)]);
  return {t: 'mc', key: 's:' + s.jp, prompt: 'What does this sentence mean?', big: s.jp, sub: s.r, rm: 'sub', jp: s.jp, say: s.jp, choices: ch, ans: ch.indexOf(s.en)};
}
const kanaQ = ls => ({t: 'match', prompt: 'Match each character to its sound', pairs: ls.map(l => [l.kana, rom(l.kana)])});
const pick = (a, n) => shuffle(a).slice(0, n);
const errKey = k => (J.prog.errors || {})[k] || 0;
function wpick(items, n, key){
  const pool = items.map(x => ({x, w: 1 + 2 * errKey(key(x))})), out = [];
  while (out.length < n && pool.length) {
    let r = Math.random() * pool.reduce((a, p) => a + p.w, 0), i = 0;
    for (; i < pool.length - 1; i++) { r -= pool[i].w; if (r <= 0) break; }
    out.push(pool.splice(i, 1)[0].x);
  }
  return out;
}
function noteErr(key){
  if (!key || J.quiz?.meta.practice) return;
  J.prog.errors = J.prog.errors || {}; J.prog.errors[key] = (J.prog.errors[key] || 0) + 1;
  if (J.prog.streaks) delete J.prog.streaks[key];
  saveProg();
}
/* Decay: three first-try correct answers in a row take one point off an item's error count, so mastered items stop dominating quizzes. */
function noteOk(key){
  const e = J.prog.errors || {}; if (!key || !e[key] || J.quiz?.meta.practice) return;
  const s = J.prog.streaks = J.prog.streaks || {}; s[key] = (s[key] || 0) + 1;
  if (s[key] >= 3) { s[key] = 0; if (--e[key] <= 0) { delete e[key]; delete s[key]; } }
  saveProg();
}
/* Distractors come from the characters learned so far, topped up from the full chart so day 1 still has 4 choices. */
const kanaPool = (chars, n = 4) => { const p = [...new Set(chars)]; return p.length >= n ? p : [...p, ...shuffle(KANA.map(k => k.c).filter(c => !p.includes(c))).slice(0, n - p.length)]; };
function kanaMcQ(c, chars, rev){
  const ds = shuffle(kanaPool(chars).filter(x => x !== c)).slice(0, 3);
  if (rev) { const ch = shuffle([c, ...ds]); return {t: 'mc', key: 'k:' + c, prompt: 'Which character makes this sound?', big: rom(c), choices: ch, csay: ch, ans: ch.indexOf(c)}; }
  const ch = shuffle([rom(c), ...ds.map(rom)]);
  return {t: 'mc', key: 'k:' + c, prompt: 'Which sound is this character?', big: c, say: c, choices: ch, ans: ch.indexOf(rom(c))};
}
function dailyQuiz(l){
  const prev = lessons().filter(x => x.day < l.day);
  const qs = [], known = lessons().filter(x => x.day <= l.day).map(x => x.kana);
  qs.push(kanaMcQ(l.kana, known), kanaMcQ(l.kana, known, true));
  wpick(known.filter(c => c !== l.kana), 2, c => 'k:' + c).forEach(c => qs.push(kanaMcQ(c, known, Math.random() < .5)));
  (l.words || []).forEach(w => qs.push(wordQ(w, 'en')));
  if (l.words?.length) { qs.push(wordQ(pick(l.words, 1)[0], 'jp')); qs.push(wordQ(pick(l.words, 1)[0], 'listen')); }
  (l.sentences || []).forEach(s => qs.push(sentQ(s)));
  wpick(prev.flatMap(x => x.words || []), 2, w => 'w:' + w.jp).forEach(w => qs.push(wordQ(w, Math.random() < .5 ? 'en' : 'jp')));
  (l.quiz || []).forEach((r, i) => { const q = customQ(r, 'x:' + l.day + ':' + i); if (q) qs.push(q); });
  return qs;
}
/* Weekly and big quizzes: normal coverage plus extra questions on items that were answered wrong before (error counts in prog.errors). */
function blockQuiz(ls, wordsPer, sentTotal, extra){
  const qs = [], dir = () => ['en', 'jp', 'listen'][Math.floor(Math.random() * 3)];
  for (let i = 0; i < ls.length; i += 7) qs.push(kanaQ(ls.slice(i, i + 7)));
  ls.forEach(l => wpick(l.words || [], wordsPer, w => 'w:' + w.jp).forEach(w => qs.push(wordQ(w, dir()))));
  wpick(ls.flatMap(l => l.sentences || []), sentTotal, s => 's:' + s.jp).forEach(s => qs.push(sentQ(s)));
  wpick(ls.flatMap(l => l.words || []).filter(w => errKey('w:' + w.jp)), extra, w => 'w:' + w.jp).forEach(w => qs.push(wordQ(w, dir())));
  wpick(ls.map(l => l.kana).filter(c => errKey('k:' + c)), extra, c => 'k:' + c).forEach(c => qs.push(kanaMcQ(c, ls.map(l => l.kana), Math.random() < .5)));
  const custom = ls.flatMap(l => (l.quiz || []).map((r, i) => ({r, key: 'x:' + l.day + ':' + i})));
  wpick(custom, Math.ceil(sentTotal * .8), c => c.key).forEach(c => { const q = customQ(c.r, c.key); if (q) qs.push(q); });
  return qs;
}
function startQuiz(kind, qs, meta){
  J.saved = null;
  J.quiz = {kind, qs, i: 0, pts: 0, total: qs.reduce((a, q) => a + (q.points ?? (q.t === 'match' ? q.pairs.length : 1)), 0), meta, phase: 'ask', placed: [], used: [], pend: null, mist: 0, solved: new Set(), badC: new Set(), bad: new Set(), tried: false, queued: false, near: new Set(), warn: '', nearUsed: false};
  J.lock = true; J.rerender();
}
function requeue(q){
  const Q = J.quiz, c = {...q, retry: true};
  if (c.t === 'mc') { const ix = shuffle(q.choices.map((_, i) => i)); c.choices = ix.map(i => q.choices[i]); if (q.csay) c.csay = ix.map(i => q.csay[i]); if (q.near) c.near = q.near.map(n => ix.indexOf(n)); c.ans = ix.indexOf(q.ans); }
  if (c.t === 'order') c.tokens = shuffle(q.answer);
  Q.qs.splice(Math.min(Q.qs.length, Q.i + 4 + Math.floor(Math.random() * 3)), 0, c);
}
function nextQ(Q){ Q.i++; Q.phase = 'ask'; Q.placed = []; Q.used = []; Q.pend = null; Q.rightOrder = null; Q.bad = new Set(); Q.tried = false; Q.queued = false; Q.solved = new Set(); Q.badC = new Set(); Q.mist = 0; Q.rom = false; Q.nearUsed = false; Q.warn = ''; Q.near = new Set(); }
const SPK = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
const spk = t => t ? `<button class="ja-ic ja-play ja-spk" data-ja="say" data-t="${esc(t)}" type="button" aria-label="Play sound">${SPK}</button>` : '';
const isJa = s => /[\u3040-\u30ff\u4e00-\u9fff]/.test(s || '');
/* Question types are pluggable: TYPES[name] = {render(q, Q, H) -> html for the card body, click(a, b, q, Q, H) -> true when handled}.
   mc, order and match are built in; registerType adds more (see docs). H gives helpers: right(q), wrong(q), next(), say, esc, tip, shuffle, spk. */
const TYPES = {};
const H = {say: (t, s) => say(t, s), esc, tip, shuffle, spk, right: q => { const Q = J.quiz; if (!q.retry && !Q.tried) { Q.pts += q.points ?? 1; noteOk(q.key); } Q.phase = 'fb'; }, wrong: q => { const Q = J.quiz; Q.tried = true; if (!Q.queued) { Q.queued = true; noteErr(q.key); requeue(q); } }, next: () => nextQ(J.quiz)};
/* Edit distance between two token sequences, an adjacent swap counts as one. Used to tell "almost" from "wrong". */
function seqDist(a, b){
  const n = a.length, m = b.length, d = Array.from({length: n + 1}, (_, i) => [i, ...Array(m).fill(0)]);
  for (let j = 1; j <= m; j++) d[0][j] = j;
  for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[n][m];
}
/* Near miss for sentence building: only the first wrong try of a question, and only when the distance is at most 1 for up to 5 tokens, 2 for 6 to 9, 3 beyond. */
const nearLimit = n => n <= 5 ? 1 : n <= 9 ? 2 : 3;
function orderOk(q, placed){ return [q.answer, ...(q.alts || [])].some(a => a.join('|') === placed.join('|')); }
function orderDist(q, placed){ return Math.min(...[q.answer, ...(q.alts || [])].map(a => seqDist(placed, a))); }
const VALID = {
  mc: q => Array.isArray(q.choices) && q.choices.length >= 2 && Number.isInteger(q.ans) && q.ans >= 0 && q.ans < q.choices.length && q.prompt,
  order: q => Array.isArray(q.tokens) && q.tokens.length > 1 && q.prompt,
  match: q => Array.isArray(q.pairs) && q.pairs.length >= 2 && q.pairs.every(p => Array.isArray(p) && p[0] && p[1]) && q.prompt
};
/* Lesson-defined questions (lesson.quiz): normalised into the same shapes the built-in generators make. */
function customQ(raw, key){
  const q = {...raw}, t = q.t || q.type;
  if (!VALID[t] && !TYPES[t]) return null;
  if (t === 'mc') q.ans = raw.ans ?? 0;
  if (VALID[t] && !VALID[t](q)) return null;
  q.t = t; q.key = key;
  if (t === 'order') { q.answer = q.tokens.slice(); q.tokens = shuffle(q.tokens); q.big = q.big ?? q.en ?? ''; q.rm = q.rm ?? 'tile'; q.jp = q.jp ?? q.answer.join(''); q.say = q.say ?? q.jp; }
  if (t === 'mc') {
    const ix = shuffle(q.choices.map((_, i) => i)), csay = q.csay || q.choices.map(c => isJa(c) ? String(c).replace(/ \([^)]*\)$/, '') : '');
    q.big = q.big ?? ''; q.choices = ix.map(i => raw.choices[i]); q.csay = ix.map(i => csay[i]); q.ans = ix.indexOf(raw.ans ?? 0);
    if (raw.near) q.near = raw.near.map(n => ix.indexOf(n));
  }
  return q;
}
function quizHtml(){
  const Q = J.quiz;
  if (Q.i >= Q.qs.length) {
    const pct = Math.round(Q.pts / Q.total * 100);
    return `<div class="card ja-q"><h3>${esc(Q.meta.title)} finished</h3><p class="ja-big">${pct}%</p><p>${Q.pts} of ${Q.total} right on the first try.${Q.meta.practice ? ' Practice run, nothing was saved.' : Q.kind === 'daily' ? (pct >= pass() ? ' Daily quiz passed.' : ` You need ${pass()}% to pass. Try again.`) : ''}</p><button class="btn primary" data-ja="quiz-done" type="button">Continue</button></div>`;
  }
  const q = Q.qs[Q.i], head = `<div class="ja-qh"><span>${esc(Q.meta.title)}${q.retry ? ' (again)' : ''}</span><span>${Q.i + 1} / ${Q.qs.length} <button class="ja-link" data-ja="quiz-exit" type="button">Back to practice</button></span></div>`;
  const fb = Q.phase === 'fb' ? '<div class="ja-fb ja-ok">Correct.</div><button class="btn primary" data-ja="next" type="button">Next</button>' : Q.tried ? '<div class="ja-fb ja-bad">Wrong. Try again.</div>' : '';
  const auto = !!q.rm && hasUnlearned(q.jp ?? q.choices.join('')), showR = !!q.rm && (auto || Q.rom || Q.phase === 'fb');
  const rb = q.rm && !auto && Q.phase === 'ask' ? `<p class="small"><button class="ja-link" data-ja="rom" type="button">${Q.rom ? 'Hide' : 'Show'} romaji</button></p>` : '';
  const snd = spk(q.say);
  const T = TYPES[q.t]; if (T) return `<div class="card ja-q">${head}${T.render(q, Q, H)}</div>`;
  const warn = Q.warn ? `<div class="ja-fb ja-warn">${esc(Q.warn)}</div>` : '';
  if (q.t === 'mc') return `<div class="card ja-q">${head}<p class="muted">${esc(q.prompt)}</p><div class="ja-bigw">${tip(q.big)}</div>${q.sub && showR ? `<p class="muted">${esc(q.sub)}</p>` : ''}<div class="ja-c">${snd}</div>${rb}<div class="ja-ch">${q.choices.map((c, i) => `<div class="ja-opt"><button class="btn ${Q.phase === 'fb' && i === q.ans ? 'ja-right' : Q.near.has(i) ? 'ja-near' : Q.bad.has(i) ? 'ja-wrong' : ''}" data-ja="pick" data-i="${i}" ${Q.phase === 'fb' || Q.bad.has(i) ? 'disabled' : ''} type="button">${tip(q.rm === 'ch' && !showR ? c.replace(/ \([^)]*\)$/, '') : c)}</button>${spk(q.csay?.[i])}</div>`).join('')}</div>${warn || fb}</div>`;
  if (q.t === 'order') return `<div class="card ja-q">${head}<p class="muted">${esc(q.prompt)}</p><div class="ja-bigw">${esc(q.big)}</div>${rb}<div class="ja-built" aria-label="Your answer">${Q.placed.map((t, i) => tile(t, `data-ja="unplace" data-dr="a" data-i="${i}" ${Q.phase === 'fb' ? 'disabled' : ''}`, '', showR)).join('')}</div><div class="ja-bank">${q.tokens.map((t, i) => Q.used.includes(i) ? tile(t, 'disabled tabindex="-1" aria-hidden="true"', 'ja-ph', showR) : tile(t, `data-ja="place" data-dr="b" data-i="${i}" ${Q.phase === 'fb' ? 'disabled' : ''}`, '', showR)).join('')}</div>${warn || fb}${Q.phase === 'fb' ? `<div class="ja-c">${snd}</div>` : `<button class="btn primary" data-ja="check" type="button" ${Q.placed.length === q.tokens.length ? '' : 'disabled'}>Check</button>`}</div>`;
  const left = q.pairs.map(p => p[0]), right = Q.rightOrder || (Q.rightOrder = shuffle(q.pairs.map(p => p[1])));
  const solvedR = new Set(q.pairs.filter(p => Q.solved.has(p[0])).map(p => p[1]));
  return `<div class="card ja-q">${head}<p class="muted">${esc(q.prompt)}</p><div class="ja-match"><div>${left.map(c => `<button class="btn ja-k ${Q.solved.has(c) ? 'ja-right' : Q.pend === c ? 'ja-sel' : ''}" data-ja="ml" data-c="${esc(c)}" ${Q.solved.has(c) ? 'disabled' : ''} type="button">${tip(c)}</button>`).join('')}</div><div>${right.map(r => `<button class="btn ${solvedR.has(r) ? 'ja-right' : ''}" data-ja="mr" data-r="${esc(r)}" ${solvedR.has(r) ? 'disabled' : ''} type="button">${esc(r)}</button>`).join('')}</div></div>${Q.mist ? `<p class="ja-bad small">Wrong match. Keep going.</p>` : ''}</div>`;
}
function quizClick(b){
  const Q = J.quiz, a = b.dataset.ja, q = Q.qs[Q.i];
  if (a === 'say') { say(b.dataset.t); return; }
  if (a === 'quiz-exit') { J.saved = Q; J.quiz = null; J.lock = false; J.mode = Q.kind === 'daily' ? 'today' : Q.kind; J.rerender(); return; }
  if (a === 'quiz-done') { finishQuiz(); return; }
  const T = TYPES[q.t]; if (T && T.click && T.click(a, b, q, Q, H)) { J.rerender(true); return; }
  const wrong = () => { Q.tried = true; if (!Q.queued) { Q.queued = true; noteErr(q.key); requeue(q); } };
  if (a === 'pick') {
    const i = +b.dataset.i;
    if (i === q.ans) { if (!q.retry && !Q.tried) { Q.pts++; noteOk(q.key); } Q.phase = 'fb'; Q.warn = ''; say(q.csay?.[q.ans] || q.say || q.jp); }
    else if (q.near?.includes(i) && !Q.nearUsed && !Q.tried) { Q.nearUsed = true; Q.near.add(i); Q.bad.add(i); Q.warn = 'Almost. One more try.'; }
    else { Q.bad.add(i); Q.warn = ''; wrong(); }
  }
  else if (a === 'place') { Q.used.push(+b.dataset.i); Q.placed.push(q.tokens[+b.dataset.i]); }
  else if (a === 'unplace') { const i = +b.dataset.i; Q.placed.splice(i, 1); Q.used.splice(i, 1); }
  else if (a === 'check') {
    if (orderOk(q, Q.placed)) { if (!q.retry && !Q.tried) { Q.pts++; noteOk(q.key); } Q.phase = 'fb'; Q.warn = ''; say(q.say); }
    else if (!Q.nearUsed && !Q.tried && orderDist(q, Q.placed) <= nearLimit(q.answer.length)) { Q.nearUsed = true; Q.warn = 'Almost. One more try.'; }
    else { Q.warn = ''; wrong(); Q.placed = []; Q.used = []; }
  }
  else if (a === 'ml') { Q.pend = b.dataset.c; }
  else if (a === 'mr') {
    if (!Q.pend) return;
    const c = Q.pend; Q.pend = null;
    const pr = q.pairs.find(p => p[0] === c), mk = q.key || 'k:' + c;
    if (pr && pr[1] === b.dataset.r) { Q.solved.add(c); if (!q.retry && !Q.badC.has(c)) { Q.pts++; noteOk(mk); } const sd = pr[2] || (isJa(c) ? c : ''); if (sd) say(sd); }
    else { Q.mist++; if (!Q.badC.has(c)) { Q.badC.add(c); noteErr(mk); } }
    if (Q.solved.size === q.pairs.length) {
      if (Q.badC.size) {
        const bad = q.pairs.filter(p => Q.badC.has(p[0])), fill = shuffle(q.pairs.filter(p => !Q.badC.has(p[0]))).slice(0, Math.max(0, 3 - bad.length));
        Q.qs.splice(Math.min(Q.qs.length, Q.i + 4), 0, {t: 'match', retry: true, prompt: q.prompt, pairs: [...bad, ...fill]});
      }
      nextQ(Q);
    }
  }
  else if (a === 'rom') Q.rom = !Q.rom;
  else if (a === 'next') nextQ(Q);
  if (J.quiz && J.quiz.i >= J.quiz.qs.length) commitQuiz(J.quiz);
  J.rerender(true);
  const nq = J.quiz?.qs[J.quiz.i]; if (nq?.auto && a === 'next') say(nq.say);
}
function commitQuiz(Q){
  if (Q.committed || Q.meta.practice) return;
  Q.committed = true;
  const pct = Math.round(Q.pts / Q.total * 100), t = iso();
  if (Q.kind === 'daily') {
    const d = J.prog.days[Q.meta.n] = J.prog.days[Q.meta.n] || {};
    d.quizBest = Math.max(d.quizBest || 0, pct); d.quizLast = pct; d.quizDate = t; J.today.quiz = pct; checkDayDone(Q.meta.n);
  } else {
    const rec = J.prog[Q.kind][Q.meta.n] = J.prog[Q.kind][Q.meta.n] || {attempts: 0, best: 0};
    rec.attempts++; rec.best = Math.max(rec.best, pct); rec.last = pct; rec.date = t; saveProg();
  }
}
function finishQuiz(){
  const Q = J.quiz;
  commitQuiz(Q); // normally already saved when the last question was answered
  J.quiz = null; J.lock = false;
  if (!Q.meta.practice && Q.kind !== 'daily') J.mode = 'today';
  J.rerender();
}
function checkDayDone(n){
  const d = J.prog.days[n];
  if (!d.done && (d.quizBest || 0) >= pass()) { d.done = true; d.date = iso(); }
  saveProg();
}

/* ---------- views ---------- */
const sndBtn = (t, l = 'Play') => `<button class="btn ja-snd ja-play" data-ja="say" data-t="${esc(t)}" type="button" aria-label="${esc(l)} sound: ${esc(t)}">&#9654;</button>`;
const sv = (d, fill) => `<svg viewBox="0 0 24 24" width="18" height="18" fill="${fill}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const STAR = '<path d="M12 2l3.1 6.3 6.9 1-5 4.9 1.2 6.8L12 17.8 5.8 21l1.2-6.8-5-4.9 6.9-1z"/>', PEN = '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"/>', BIN = '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/>';
const iconBtn = (a, label, d, attrs, on = false) => `<button class="ja-ic${on ? ' on' : ''}" data-ja="${a}" ${attrs} title="${label}" aria-label="${label}" type="button">${sv(d, on ? 'currentColor' : 'none')}</button>`;
function mnHtml(c){
  const m = mnemonics(c), base = lessons().find(l => l.kana === c)?.mnemonics || [];
  const e = J.mnEdit && J.mnEdit.c === c ? J.mnEdit : null;
  return `<div class="ja-mn"><h3>Memory hints</h3>${m.items.length ? '<ol>' + m.items.map((t, i) => e && e.i === i ? `<li><input id="ja-mn-in" value="${esc(t)}" maxlength="200"><button class="btn primary" data-ja="mn-save" type="button">Save</button><button class="btn" data-ja="mn-cancel" type="button">Cancel</button></li>` : `<li><div class="ja-hrow"><span>${esc(t)}</span><span class="ja-acts">${[['mn-edit', 'Edit hint', PEN], ['mn-del', 'Delete hint', BIN]].map(([a, l, d]) => iconBtn(a, l, d, `data-c="${esc(c)}" data-i="${i}"`)).join('')}${iconBtn('mn-fav', m.fav === i ? 'Main hint (click to unstar)' : 'Make this my main hint', STAR, `data-c="${esc(c)}" data-i="${i}" aria-pressed="${m.fav === i}"`, m.fav === i)}</span></div></li>`).join('') + '</ol>' + (m.fav < 0 ? '<p class="muted small">Star your main hint: it shows when you hover this character in quizzes.</p>' : '') : '<p class="muted">No hints yet. Add your own.</p>'}
  ${e && e.i === 'new' ? `<div class="ja-row"><input id="ja-mn-in" placeholder="Your own memory hint (ezelsbruggetje)" maxlength="200"><button class="btn primary" data-ja="mn-save" type="button">Save</button><button class="btn" data-ja="mn-cancel" type="button">Cancel</button></div>` : `<button class="btn" data-ja="mn-add" data-c="${esc(c)}" type="button">Add my own hint</button>`}
  ${m.custom && base.length ? `<button class="ja-link" data-ja="mn-reset" data-c="${esc(c)}" type="button">Restore original hints</button>` : ''}</div>`;
}
function minHtml(n, kana){
  const prog = J.prog.days[n] || {};
  return `<ul class="ja-min"><li class="${(prog.drawBest || 0) >= pass() ? 'ja-ok' : ''}">Drawing ${esc(kana)}${prog.drawBest ? ` (best ${prog.drawBest}%)` : ''}</li><li class="${(prog.quizBest || 0) >= pass() ? 'ja-ok' : ''}">Pass the word quiz at ${pass()}%${prog.quizBest != null ? ` (best ${prog.quizBest}%)` : ''}</li></ul>`;
}
function todayHtml(){
  const n = shownDay(), l = lessonByDay(n), D = due(), prog = J.prog.days[n] || {}, isDone = dayDone(n), ds = lessons().map(x => x.day), di = ds.indexOf(n);
  const arrow = (a, d, p, dis) => `<button class="ja-ic" data-ja="${a}" aria-label="${d}" ${dis ? 'disabled' : ''} type="button"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${p}"/></svg></button>`;
  if (!l) return '<div class="card"><p>No lessons yet. Lessons are added by the lesson-writing task (see docs/japanese.md).</p></div>';
  const banners = [D.weekly ? `<div class="ja-banner"><b>Weekly quiz is ready.</b> Lessons ${(D.weekly - 1) * 7 + 1} to ${D.weekly * 7}. <button class="btn primary" data-ja="go" data-m="weekly" type="button">Start weekly quiz</button></div>` : '', D.big ? `<div class="ja-banner"><b>Big review quiz is ready.</b> Lessons ${(D.big - 1) * 21 + 1} to ${D.big * 21}. <button class="btn primary" data-ja="go" data-m="big" type="button">Start big quiz</button></div>` : ''].join('');
  const dMin = minHtml(n, l.kana), dqDone = (prog.quizBest || 0) >= pass();
  return `${banners}
  <div class="card"><div class="sec-h"><h2 class="ja-dn">${arrow('dprev', 'Previous day', 'M15 6l-6 6 6 6', di <= 0)}<span>Day ${l.day}</span>${arrow('dnext', 'Next day', 'M9 6l6 6-6 6', di >= ds.length - 1)}${isDone ? ' <span class="ja-ok small">&#10003; Completed</span>' : ''}</h2><span class="muted">Streak ${streak()} day${streak() === 1 ? '' : 's'}</span></div><div class="ja-days">${ds.map(d => `<button class="ja-dc ${d === n ? 'on' : ''} ${dayDone(d) ? 'ja-ok' : ''}" data-ja="dgo" data-d="${d}" aria-label="Day ${d}${dayDone(d) ? ', completed' : ''}" type="button">${d}${dayDone(d) ? ' &#10003;' : ''}</button>`).join('')}</div>${dMin}</div>
  <div class="ja-cols"><div class="card"><h2>Hiragana</h2><div class="ja-kana"><span class="ja-char">${tip(l.kana)}</span><span><b>${esc(rom(l.kana))}</b>${sndBtn(l.kana)}</span></div><div id="ja-draw"></div></div>
  <div class="card">${mnHtml(l.kana)}</div></div>
  <div class="card"><h2>Words</h2><ul class="ja-words">${(l.words || []).map(w => `<li>${sndBtn(w.jp)}<span class="ja-jp">${tip(w.jp)}</span><span class="muted">${esc(w.r)}</span><span>${esc(w.en)}</span></li>`).join('')}</ul>
  <h3>Example sentences</h3><ul class="ja-words">${(l.sentences || []).map(s => `<li>${sndBtn(s.jp)}<span class="ja-jp">${tip(s.jp)}</span><span class="muted">${esc(s.r)}</span><span>${esc(s.en)}</span></li>`).join('')}</ul></div>
  <div class="card"><h2>Daily quiz${dqDone ? ' <span class="ja-ok">&#10003; Completed</span>' : ''}</h2><p class="muted">${dqDone ? `Best ${prog.quizBest}%. Restarting is just for fun: it does not count for anything.` : prog.quizBest != null ? `Best ${prog.quizBest}%, you need ${pass()}%.` : "Today's words and sentences, plus a little review."}</p><button class="btn primary" data-ja="daily" data-p="${dqDone ? 1 : 0}" type="button">${dqDone ? 'Restart daily quiz' : prog.quizBest != null ? 'Try the quiz again' : 'Start daily quiz'}</button></div>`;
}
function charsHtml(){
  const learned = new Set(lessons().filter(l => dayDone(l.day)).map(l => l.kana)), sel = J.charSel && KANA.find(k => k.c === J.charSel);
  const grid = KANA.map(k => `<button class="btn ja-k ${learned.has(k.c) ? 'ja-right' : ''} ${J.charSel === k.c ? 'ja-sel' : ''}" data-ja="char" data-c="${esc(k.c)}" type="button"><span>${tip(k.c)}</span><small>${esc(k.r)}</small></button>`).join('');
  return `<div class="card"><h2>All hiragana</h2><p class="muted small">Green means learned. Tap a character to practise or edit its hints.</p><div class="ja-grid">${grid}</div></div>` +
    (sel ? `<div class="ja-cols"><div class="card"><div class="ja-kana"><span class="ja-char">${tip(sel.c)}</span><span><b>${esc(sel.r)}</b>${sndBtn(sel.c)}</span></div><div id="ja-draw"></div></div><div class="card">${mnHtml(sel.c)}</div></div>` : '');
}
function statsHtml(){
  const ls = lessons(), rows = ls.map(l => { const d = J.prog.days[l.day]; return `<tr><td>${l.day}</td><td class="ja-jp">${esc(l.kana)}</td><td>${d?.drawBest != null ? d.drawBest + '%' : ''}</td><td>${d?.quizBest != null ? d.quizBest + '%' : ''}</td><td>${d?.done ? esc(d.date) : ''}</td></tr>`; }).join('');
  const qrow = (o, n) => Object.entries(o || {}).map(([k, v]) => `<tr><td>${n} ${k}</td><td>best ${v.best}%</td><td>${v.attempts} attempt${v.attempts === 1 ? '' : 's'}</td><td>${esc(v.date || '')}</td></tr>`).join('');
  return `<div class="card"><h2>Progress</h2><p>Lessons done: <b>${doneCount()}</b> of ${ls.length}. Streak: <b>${streak()}</b>.</p>
  <label class="ja-set">Pass mark (percent)<input id="ja-pass" type="number" min="1" max="100" value="${pass()}"></label>
  <table><thead><tr><th>Day</th><th>Kana</th><th>Drawing</th><th>Quiz</th><th>Completed</th></tr></thead><tbody>${rows}</tbody></table>
  ${(Object.keys(J.prog.weekly || {}).length || Object.keys(J.prog.big || {}).length) ? `<h3>Weekly and big quizzes</h3><table><tbody>${qrow(J.prog.weekly, 'Weekly')}${qrow(J.prog.big, 'Big')}</tbody></table>` : ''}</div>`;
}
function resumeHtml(){ const Q = J.saved; return Q ? `<div class="ja-banner"><b>${esc(Q.meta.title)} is paused</b> at question ${Math.min(Q.i + 1, Q.qs.length)} of ${Q.qs.length}. <button class="btn primary" data-ja="resume" type="button">Resume quiz</button></div>` : ''; }
function tabsHtml(){
  const D = due(), t = [['today', 'Today'], ['weekly', 'Weekly quiz' + (D.weekly ? ' (ready)' : '')], ['big', 'Big quiz' + (D.big ? ' (ready)' : '')], ['chars', 'All characters'], ['stats', 'Progress']];
  return `<div class="ja-tabs" role="tablist">${t.map(([k, l]) => `<button class="btn ${J.mode === k ? 'primary' : ''}" data-ja="go" data-m="${k}" type="button">${esc(l)}</button>`).join('')}</div>`;
}
function quizTabHtml(kind){
  const D = due(), c = doneCount(), size = kind === 'weekly' ? 7 : 21, n = D[kind], latest = Math.floor(c / size);
  if (!latest) return `<div class="card"><h2>${kind === 'weekly' ? 'Weekly quiz' : 'Big review quiz'}</h2><p class="muted">Unlocks after ${size} completed lessons. You have ${c}.</p></div>`;
  const k = n || latest, ls = lessons().filter(l => l.day > (k - 1) * size && l.day <= k * size), rec = J.prog[kind][k];
  return `<div class="card"><h2>${kind === 'weekly' ? 'Weekly quiz' : 'Big review quiz'} ${k}</h2><p>Covers lessons ${(k - 1) * size + 1} to ${k * size}: match the characters to their sounds, then words, sentences and listening.</p>${rec ? `<p class="muted">Best ${rec.best}% over ${rec.attempts} attempt${rec.attempts === 1 ? '' : 's'}.</p>` : ''}<button class="btn primary" data-ja="start" data-k="${kind}" data-n="${k}" type="button">${rec ? 'Take it again' : 'Start'}</button></div>`;
}
function render(soft){
  const host = $('#ja'); if (!host) return;
  if (soft && J.lock && !J.quiz) return;
  if (soft && !J.quiz && document.activeElement?.id === 'ja-mn-in') return; // a background sync must not wipe a hint being typed
  if (!J.loaded) { host.innerHTML = '<p class="muted">Loading</p>'; return; }
  if (J.quiz) { host.innerHTML = quizHtml(); return; }
  host.innerHTML = tabsHtml() + resumeHtml() + '<p class="muted small" id="ja-note">' + esc(J.voiceNote || '') + '</p>' + (J.msg ? `<p class="ja-bad">${esc(J.msg)}</p>` : '') + (J.mode === 'today' ? todayHtml() : J.mode === 'weekly' || J.mode === 'big' ? quizTabHtml(J.mode) : J.mode === 'chars' ? charsHtml() : statsHtml());
  const dh = $('#ja-draw'); if (dh) {
    const c = J.mode === 'chars' ? J.charSel : lessonByDay(shownDay())?.kana, k = KANA.find(x => x.c === c);
    if (k) drawer(dh, k, (score) => {
      if (J.mode !== 'today') { J.lock = false; return; }
      const n = shownDay(), d = J.prog.days[n] = J.prog.days[n] || {};
      d.drawBest = Math.max(d.drawBest || 0, score); checkDayDone(n); const m = $('.ja-min'); if (m) m.outerHTML = minHtml(n, c);
    });
  }
  if (!soft) $('#ja-mn-in')?.focus();
  const pi = $('#ja-pass'); if (pi) pi.onchange = () => { J.prog.passPct = Math.min(100, Math.max(1, +pi.value || 70)); saveProg(); render(); };
}
function onClick(e){
  const b = e.target.closest('[data-ja]'); if (!b || !$('#v-japanese').contains(b)) return;
  const a = b.dataset.ja;
  if (J.quiz) { quizClick(b); return; }
  if (a === 'say') say(b.dataset.t);
  else if (a === 'resume') { J.quiz = J.saved; J.saved = null; J.lock = true; J.rerender(); }
  else if (a === 'dprev' || a === 'dnext') { const ds = lessons().map(l => l.day), i = ds.indexOf(shownDay()) + (a === 'dnext' ? 1 : -1); if (ds[i] != null) { J.viewDay = ds[i]; J.lock = false; render(); } }
  else if (a === 'dgo') { J.viewDay = +b.dataset.d; J.lock = false; render(); }
  else if (a === 'go') { J.mode = b.dataset.m; J.msg = ''; J.lock = false; render(); }
  else if (a === 'char') { J.charSel = b.dataset.c; J.lock = false; render(); say(b.dataset.c); }
  else if (a === 'daily') { const n = shownDay(), l = lessonByDay(n); J.prog.days[n] = J.prog.days[n] || {}; const practice = b.dataset.p === '1'; startQuiz('daily', dailyQuiz(l), {title: (practice ? 'Daily quiz (practice), day ' : 'Daily quiz, day ') + n, n, practice}); }
  else if (a === 'start') {
    const kind = b.dataset.k, k = +b.dataset.n, size = kind === 'weekly' ? 7 : 21, ls = lessons().filter(l => l.day > (k - 1) * size && l.day <= k * size);
    startQuiz(kind, kind === 'weekly' ? blockQuiz(ls, 2, 5, 4) : blockQuiz(ls, 1, 10, 8), {title: (kind === 'weekly' ? 'Weekly quiz ' : 'Big quiz ') + k, n: k});
  }
  else if (a.startsWith('mn-')) {
    const c = b.dataset.c || J.mnEdit?.c, m = mnemonics(c), items = m.items.slice(), i = +b.dataset.i;
    if (a === 'mn-add') J.mnEdit = {c, i: 'new'};
    else if (a === 'mn-edit') J.mnEdit = {c, i};
    else if (a === 'mn-cancel') J.mnEdit = null;
    else if (a === 'mn-fav') saveMn(c, items, m.fav === i ? -1 : i);
    else if (a === 'mn-del') { items.splice(i, 1); saveMn(c, items, m.fav === i ? -1 : m.fav > i ? m.fav - 1 : m.fav); }
    else if (a === 'mn-reset') { delete J.mn[uid(c)]; J.db.doc('ja_mnemonics/' + uid(c)).delete(); }
    else if (a === 'mn-save') { const v = $('#ja-mn-in').value.trim(); if (v) { if (J.mnEdit.i === 'new') items.push(v); else items[J.mnEdit.i] = v; saveMn(c, items, m.fav); } J.mnEdit = null; }
    render();
  }
}
function init(db, rerender){
  if (J.db) return; J.db = db; J.rerender = (soft) => { render(soft); rerender && rerender(); };
  const first = new Set();
  const ready = k => { first.add(k); if (first.size >= 3) J.loaded = true; };
  db.collection('ja_lessons').onSnapshot(s => { J.lessons = s.docs.map(d => ({...d.data(), day: +d.data().day || +d.id})).filter(l => l.kana); ready('l'); J.rerender(true); }, () => { ready('l'); J.rerender(true); });
  db.doc('ja_state/progress').onSnapshot(s => { if (J.saving) return; const d = s.exists ? JSON.parse(JSON.stringify(s.data())) : {}; /* a copy: snapshot data is read-only */ J.prog = {passPct: 70, ...d, days: d.days || {}, weekly: d.weekly || {}, big: d.big || {}}; ready('p'); J.rerender(true); }, () => { ready('p'); J.rerender(true); });
  db.collection('ja_mnemonics').onSnapshot(s => { J.mn = {}; s.docs.forEach(d => { J.mn[d.id] = d.data(); }); ready('m'); J.rerender(true); }, () => { ready('m'); J.rerender(true); });
}
document.addEventListener('click', onClick);
document.addEventListener('keydown', e => {
  if (e.target.id !== 'ja-mn-in') return;
  if (e.key === 'Enter') $('[data-ja=mn-save]')?.click(); else if (e.key === 'Escape') $('[data-ja=mn-cancel]')?.click();
});
/* Drag order tiles (mouse and touch). Moving under 6px stays a click. Bank tile -> answer inserts, answer tile -> answer reorders, answer tile -> anywhere else returns it. */
document.addEventListener('click', e => { if (J.noClick) { J.noClick = false; e.stopPropagation(); e.preventDefault(); } }, true);
document.addEventListener('pointerdown', e => {
  const el = e.target.closest('.ja-tile[data-dr]'), Q = J.quiz;
  if (!el || !Q || Q.phase !== 'ask' || el.disabled || e.button) return;
  const x0 = e.clientX, y0 = e.clientY, clear = () => document.querySelectorAll('.ja-ins,.ja-ins-after,.ja-over').forEach(n => n.classList.remove('ja-ins', 'ja-ins-after', 'ja-over'));
  let ghost = null, off = [0, 0];
  const slotAt = (x, y) => {
    const s = document.elementFromPoint(x, y)?.closest('.ja-built'); if (!s) return null;
    const ts = [...s.querySelectorAll('.ja-tile:not(.ja-lift)')]; let idx = ts.length;
    for (let i = 0; i < ts.length; i++) { const r = ts[i].getBoundingClientRect(); if (y < r.top || (y < r.bottom && x < r.left + r.width / 2)) { idx = i; break; } }
    return {s, ts, idx};
  };
  const mv = ev => {
    if (!ghost) {
      if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 6) return;
      const r = el.getBoundingClientRect(); off = [x0 - r.left, y0 - r.top];
      ghost = el.cloneNode(true); ghost.classList.add('ja-drag'); ghost.style.width = r.width + 'px'; ghost.style.height = r.height + 'px';
      $('#ja').appendChild(ghost); el.classList.add('ja-lift');
    }
    ghost.style.left = ev.clientX - off[0] + 'px'; ghost.style.top = ev.clientY - off[1] + 'px';
    clear(); const t = slotAt(ev.clientX, ev.clientY); if (!t) return;
    t.s.classList.add('ja-over');
    if (t.idx < t.ts.length) t.ts[t.idx].classList.add('ja-ins'); else if (t.ts.length) t.ts[t.ts.length - 1].classList.add('ja-ins-after');
  };
  const up = ev => {
    document.removeEventListener('pointermove', mv); document.removeEventListener('pointerup', up); document.removeEventListener('pointercancel', up);
    if (!ghost) return;
    ghost.remove(); clear(); J.noClick = true; setTimeout(() => { J.noClick = false; }, 50);
    if (ev.type === 'pointercancel') { el.classList.remove('ja-lift'); return; }
    const t = slotAt(ev.clientX, ev.clientY), q = Q.qs[Q.i], i = +el.dataset.i;
    if (el.dataset.dr === 'a') {
      const [tok] = Q.placed.splice(i, 1), [u] = Q.used.splice(i, 1);
      if (t) { Q.placed.splice(t.idx, 0, tok); Q.used.splice(t.idx, 0, u); }
    } else if (t) { Q.used.splice(t.idx, 0, i); Q.placed.splice(t.idx, 0, q.tokens[i]); }
    J.rerender(true);
  };
  document.addEventListener('pointermove', mv); document.addEventListener('pointerup', up); document.addEventListener('pointercancel', up);
});
const css = document.createElement('style');
css.textContent = `.ja-play.ja-playing{background:var(--blue);color:light-dark(#fff,#0f1217);animation:ja-pulse .8s ease-in-out infinite}@keyframes ja-pulse{50%{transform:scale(1.12);box-shadow:0 0 0 6px var(--blue-wash)}}@media(prefers-reduced-motion:reduce){.ja-play.ja-playing{animation:none}}
#ja .card{margin-bottom:16px}#ja h2{margin-bottom:10px}.ja-tabs,.ja-row,.ja-ch,.ja-built{display:flex;flex-wrap:wrap;gap:8px;margin-block:12px;align-items:center}
.ja-cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px;margin-bottom:16px}.ja-cols .card{margin:0}
.ja-char,.ja-bigw{font-size:72px;line-height:1.1;font-family:"Noto Sans JP","Yu Gothic",sans-serif}.ja-bigw{font-size:44px;margin:8px 0}.ja-kana{display:flex;align-items:center;gap:16px;margin-bottom:8px}.ja-kana b{font-size:24px;margin-right:10px}
.ja-jp{font-size:22px;font-family:"Noto Sans JP","Yu Gothic",sans-serif}.ja-words{list-style:none;padding:0;margin:0 0 14px}.ja-words li{display:flex;flex-wrap:wrap;align-items:center;gap:6px 14px;padding:8px 0;border-bottom:1px solid var(--line)}
.ja-snd{min-height:36px;padding:2px 10px}.ja-ok{color:var(--ok)}.ja-bad{color:var(--red)}.ja-banner{background:var(--blue-wash);border-radius:12px;padding:12px 16px;margin-bottom:16px;display:flex;flex-wrap:wrap;gap:8px 14px;align-items:center}
.ja-min{margin:8px 0;padding-left:20px}.ja-min li.ja-ok::marker{content:"\\2713  "}.ja-chk{display:flex;align-items:center;gap:10px;font-size:15px;min-height:44px;cursor:pointer}.ja-chk input{appearance:none;-webkit-appearance:none;flex:none;width:48px;height:28px;min-height:0;margin:0;padding:0;border-radius:14px;background:var(--line);border:0;position:relative;cursor:pointer;transition:background .2s}.ja-chk input::before{content:'';position:absolute;left:3px;top:3px;width:22px;height:22px;border-radius:50%;background:var(--panel,#fff);box-shadow:0 1px 3px rgba(0,0,0,.3);transition:transform .2s}.ja-chk input:checked{background:var(--blue)}.ja-chk input:checked::before{transform:translateX(20px)}.ja-chk input:focus-visible{outline:2px solid var(--blue);outline-offset:2px}
.ja-qh{display:flex;justify-content:space-between;color:var(--mute);font-size:14px}.ja-ch .btn{flex:1 1 40%;text-align:left}.ja-q{max-width:640px}.ja-big{font-size:48px;margin:6px 0}
.ja-right{border-color:var(--ok)!important;background:light-dark(#e6f4ea,#14301d)!important}.ja-wrong{border-color:var(--red)!important;background:light-dark(#fdeaea,#3a1619)!important}.ja-sel{border-color:var(--blue)!important;background:var(--blue-wash)!important}
.ja-match{display:grid;grid-template-columns:1fr 1fr;gap:16px}.ja-match>div{display:flex;flex-direction:column;gap:8px}.ja-k{font-size:26px}.ja-fb{margin:12px 0}
.ja-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(64px,1fr));gap:8px}.ja-grid .btn{display:flex;flex-direction:column;align-items:center;padding:6px 0;min-height:60px}.ja-grid small{font-size:12px;color:var(--mute)}
.ja-link{background:none;border:0;color:var(--blue);padding:0 4px;text-decoration:underline;font-size:13px}.ja-mn li{margin-bottom:8px}.ja-mn input{max-width:420px}.ja-set{display:block;max-width:200px;margin:12px 0}
.ja-tip{cursor:help}.ja-hrow{display:flex;justify-content:space-between;align-items:flex-start;gap:12px}.ja-acts{display:flex;flex:none;gap:2px;margin-top:-4px}
.ja-ic{display:inline-flex;align-items:center;justify-content:center;min-width:32px;min-height:32px;padding:6px;border:0;border-radius:8px;background:none;color:var(--mute);cursor:pointer}.ja-ic:hover{color:var(--ink);background:var(--line)}.ja-ic:focus-visible{outline:2px solid var(--blue);outline-offset:1px}.ja-ic.on{color:var(--amber)}
.ja-bank{display:flex;flex-wrap:wrap;gap:8px;margin-block:12px}.ja-built{min-height:88px;padding:10px;border:1px dashed var(--line);border-radius:12px;align-content:flex-start}.ja-built.ja-over{border-color:var(--blue)}
.ja-tile{flex:0 0 auto!important;display:flex;flex-direction:column;align-items:center;gap:2px;min-width:68px;padding:8px 16px;line-height:1.15;text-align:center!important;touch-action:none;user-select:none;-webkit-user-select:none}.ja-t-jp{font-size:24px;font-family:"Noto Sans JP","Yu Gothic",sans-serif}.ja-t-r{font-size:12px;color:var(--mute)}
.ja-ph{background:var(--line)!important;border-color:transparent!important;opacity:.45}.ja-ph *{color:transparent!important}.ja-lift{opacity:.3}.ja-ins{box-shadow:-5px 0 0 -1px var(--blue)}.ja-ins-after{box-shadow:5px 0 0 -1px var(--blue)}
.ja-drag{position:fixed;z-index:1000;pointer-events:none;margin:0;box-shadow:0 8px 20px rgba(0,0,0,.3);transform:scale(1.06)}`;
css.textContent += `.ja-opt{flex:1 1 40%;display:flex;align-items:center;gap:6px}.ja-opt .btn{flex:1}.ja-spk{flex:none}.ja-c{display:flex;justify-content:center}.ja-near{border-color:var(--amber)!important;color:var(--amber)}.ja-warn{color:var(--amber);text-align:center}.ja-q>.btn{display:block;margin:14px auto 0}.ja-q>.ja-fb{text-align:center}.ja-q .ja-row{justify-content:center}.ja-days{display:flex;flex-wrap:wrap;gap:6px;margin:4px 0 10px}.ja-dc{min-width:40px;padding:4px 10px;border:1px solid var(--line);border-radius:999px;background:none;color:var(--mute);font:inherit;font-size:13px;cursor:pointer}.ja-dc.ja-ok{color:var(--ink)}.ja-dc.on{border-color:var(--blue);color:var(--ink);font-weight:600}.ja-dn{display:flex;align-items:center;gap:4px}.ja-dn .ja-ic:disabled{opacity:.3;cursor:default}`;
document.head.appendChild(css);
window.LDJa = {registerType: (name, def) => { TYPES[name] = def; }, init, render: () => render(true),
  attention(){
    if (!J.loaded) return [];
    const out = [], D = due();
    if (D.weekly) out.push({level: 'warn', title: 'Japanese: weekly quiz ready', text: `Lessons ${(D.weekly - 1) * 7 + 1} to ${D.weekly * 7}`, href: '#japanese', sortAt: 1, seenKey: 'ja:weekly:' + D.weekly});
    if (D.big) out.push({level: 'warn', title: 'Japanese: big review quiz ready', text: `Lessons ${(D.big - 1) * 21 + 1} to ${D.big * 21}`, href: '#japanese', sortAt: 1, seenKey: 'ja:big:' + D.big});
    const cur = currentLesson();
    if (!cur.doneToday && !cur.finished && new Date().getHours() >= 17) out.push({level: 'warn', title: 'Japanese: daily lesson not done', text: `Day ${cur.n}`, href: '#japanese', sortAt: 1, seenKey: 'ja:daily:' + iso()});
    return out;
  }};
})();