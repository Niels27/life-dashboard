/* life-dashboard: page logic. Data lives in the artifact's db; see docs/data-model.md. */
{
const TZ = 'Europe/Amsterdam';
const DAY = 864e5;
const DEFAULT_MEAS = [
  {key:'waist', label:'Waist (navel)'}, {key:'chest', label:'Chest'}, {key:'hips', label:'Hips'},
  {key:'biceps', label:'Biceps'}, {key:'thigh', label:'Thigh'}
];
const STATUS_LABEL = {ok:'OK', nothing_new:'Nothing new', warning:'Warning', error:'Failed'};

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const isHttps = u => typeof u === 'string' && /^https:\/\//i.test(u);
const store = {
  get(k, d){ try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v){ try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
};

const S = {
  db: null, tasks: [], runs: [], health: [], goals: [], links: [], garmin: [],
  cfg: {measurements: DEFAULT_MEAS, measureEveryDays: 7, dailyWeigh: true},
  loaded: {}, taskRuns: {}, view: 'overview', taskId: null, runId: null, range: store.get('ld.range', 90)
};
const bootAt = Date.now();
if (!store.get('ld.firstLoad', null)) store.set('ld.firstLoad', new Date().toISOString());
const seen = store.get('ld.seen', {});

/* ---------- dates ---------- */
const pad = n => String(n).padStart(2, '0');
const localISO = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
const dayMs = iso => { const [y,m,d] = iso.split('-').map(Number); return new Date(y, m-1, d, 12).getTime(); };
const fmtDay = (ms, opt) => new Date(ms).toLocaleDateString('en-GB', opt || {day:'numeric', month:'short'});
const fmtTime = ms => new Date(ms).toLocaleTimeString('en-GB', {hour:'2-digit', minute:'2-digit'});
function fmtWhen(ms){
  if (!ms) return '';
  const d = new Date(ms), today = localISO(), dd = localISO(d);
  const y = localISO(new Date(Date.now() - DAY)), tm = localISO(new Date(Date.now() + DAY));
  if (dd === today) return 'today ' + fmtTime(ms);
  if (dd === y) return 'yesterday ' + fmtTime(ms);
  if (dd === tm) return 'tomorrow ' + fmtTime(ms);
  return d.toLocaleDateString('en-GB', {weekday:'short', day:'numeric', month:'short'}) + ' ' + fmtTime(ms);
}
function ago(ms){
  const s = (Date.now() - ms) / 1000;
  if (s < 90) return 'just now';
  if (s < 3600) return Math.round(s/60) + ' min ago';
  if (s < 86400) return Math.round(s/3600) + ' h ago';
  return Math.round(s/86400) + ' days ago';
}

/* ---------- cron (5 fields, evaluated in a time zone) ---------- */
function field(f, min, max){
  const set = new Set();
  for (const part of f.split(',')) {
    const [r, st] = part.split('/'); const step = st ? +st : 1;
    let lo, hi;
    if (r === '*') { lo = min; hi = max; }
    else if (r.includes('-')) { [lo, hi] = r.split('-').map(Number); }
    else { lo = +r; hi = st ? max : lo; }
    for (let v = lo; v <= hi; v += step) set.add(v);
  }
  return set;
}
function parseCron(expr){
  const f = String(expr || '').trim().split(/\s+/);
  if (f.length !== 5) return null;
  try {
    const dow = field(f[4], 0, 7); if (dow.has(7)) dow.add(0);
    return { min:[...field(f[0],0,59)].sort((a,b)=>a-b), hr:[...field(f[1],0,23)].sort((a,b)=>a-b),
      dom:field(f[2],1,31), mon:field(f[3],1,12), dow, domStar:f[2]==='*', dowStar:f[4]==='*' };
  } catch { return null; }
}
const fmts = {};
function tzParts(ms, tz){
  const f = fmts[tz] || (fmts[tz] = new Intl.DateTimeFormat('en-US', {timeZone:tz, hourCycle:'h23', year:'numeric', month:'numeric', day:'numeric', hour:'numeric', minute:'numeric'}));
  const o = {}; for (const p of f.formatToParts(ms)) if (p.type !== 'literal') o[p.type] = +p.value;
  return o;
}
function zoned(y, mo, d, h, mi, tz){
  const want = Date.UTC(y, mo-1, d, h, mi); let g = want;
  for (let i = 0; i < 3; i++) { const p = tzParts(g, tz); g += want - Date.UTC(p.year, p.month-1, p.day, p.hour, p.minute); }
  return g;
}
function cronStep(expr, tz, now, dir){
  const c = parseCron(expr); if (!c) return null;
  const t = tzParts(now, tz);
  const hrs = dir < 0 ? [...c.hr].reverse() : c.hr, mins = dir < 0 ? [...c.min].reverse() : c.min;
  for (let k = 0; k < 400; k++) {
    const cd = new Date(Date.UTC(t.year, t.month-1, t.day + dir*k));
    const y = cd.getUTCFullYear(), mo = cd.getUTCMonth()+1, d = cd.getUTCDate(), w = cd.getUTCDay();
    if (!c.mon.has(mo)) continue;
    const dm = c.dom.has(d), wm = c.dow.has(w);
    const ok = c.domStar && c.dowStar ? true : c.domStar ? wm : c.dowStar ? dm : (dm || wm);
    if (!ok) continue;
    for (const h of hrs) for (const mi of mins) {
      const ms = zoned(y, mo, d, h, mi, tz);
      if (dir < 0 ? ms <= now : ms > now) return ms;
    }
  }
  return null;
}

/* ---------- task state ---------- */
function runsFor(id){
  const map = new Map();
  for (const r of (S.taskRuns[id] || [])) map.set(r.id, r);
  for (const r of S.runs) if (r.taskId === id) map.set(r.id, r);
  return [...map.values()].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
}
function taskState(t, now = Date.now()){
  const runs = runsFor(t.id), last = runs[0];
  const tz = t.tz || TZ, active = t.enabled !== false && t.cron;
  const prev = active ? cronStep(t.cron, tz, now, -1) : null;
  const next = active ? cronStep(t.cron, tz, now, 1) : null;
  const grace = (t.graceMin ?? 90) * 6e4;
  const lastStart = last ? Date.parse(last.startedAt) : 0;
  const lastEnd = last ? Date.parse(last.finishedAt || last.startedAt) : 0;
  const since = t.activeSince ? Date.parse(t.activeSince) : null;
  let s = 'ok', label = '';
  if (!active) { s = 'off'; label = t.note || 'Not scheduled'; }
  else if (since && prev && prev >= since && now > prev + grace && lastStart < prev - 15*6e4) { s = 'missed'; label = 'Missed ' + fmtWhen(prev); }
  else if (last && last.status === 'error') { s = 'error'; label = 'Failed'; }
  else if (last && last.status === 'warning') { s = 'warn'; label = 'Warning'; }
  else if (!last) { s = 'wait'; label = t.note || 'No reports yet'; }
  const seenAt = Date.parse(seen[t.id] || store.get('ld.firstLoad', new Date().toISOString()));
  const isNew = !!last && lastEnd > seenAt;
  return {s, label, last, prev, next, isNew, runs};
}

/* ---------- sound ---------- */
let ac = null, soundOn = store.get('ld.sound', false);
function ensureAudio(){
  try { if (!ac) ac = new (window.AudioContext || window.webkitAudioContext)(); if (ac.state === 'suspended') ac.resume(); } catch { ac = null; }
}
function tone(kind){
  if (!soundOn || !ac || ac.state !== 'running') return;
  const seq = kind === 'bad' ? [[523,0],[392,.2],[523,.4],[392,.6]] : [[660,0],[990,.15]];
  for (const [f, t] of seq) {
    const o = ac.createOscillator(), g = ac.createGain(), at = ac.currentTime + t;
    o.type = 'sine'; o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, at); g.gain.exponentialRampToValueAtTime(0.22, at + .02); g.gain.exponentialRampToValueAtTime(0.0001, at + .22);
    o.connect(g).connect(ac.destination); o.start(at); o.stop(at + .25);
  }
}
function paintSound(){
  const b = $('#sound');
  b.setAttribute('aria-pressed', soundOn);
  b.textContent = !soundOn ? 'Sound off' : (ac && ac.state === 'running' ? 'Sound on' : 'Sound on (click page)');
}
$('#sound').addEventListener('click', () => { soundOn = !soundOn; store.set('ld.sound', soundOn); if (soundOn) { ensureAudio(); setTimeout(() => { paintSound(); tone('good'); }, 80); } paintSound(); });
document.addEventListener('pointerdown', () => { if (soundOn && (!ac || ac.state !== 'running')) { ensureAudio(); setTimeout(paintSound, 80); } }, {capture:true});
paintSound();

/* ---------- health helpers ---------- */
const sortedHealth = () => [...S.health].sort((a, b) => a.date.localeCompare(b.date));
function seriesOf(metric){
  const out = [];
  for (const h of sortedHealth()) {
    const v = metric === 'weight' ? h.weight : metric === 'bodyFat' ? h.bodyFat : metric.startsWith('m:') ? h.m?.[metric.slice(2)] : undefined;
    if (typeof v === 'number' && isFinite(v)) out.push({t: dayMs(h.date), v, date: h.date});
  }
  return out;
}
function avg7(pts){
  return pts.map((p, i) => {
    let s = 0, n = 0;
    for (let j = i; j >= 0 && p.t - pts[j].t < 7*DAY - 1; j--) { s += pts[j].v; n++; }
    return {t: p.t, v: s / n};
  });
}
function metricInfo(metric){
  if (metric === 'weight') return {label:'Weight', unit:'kg', dec:1};
  if (metric === 'bodyFat') return {label:'Body fat', unit:'%', dec:1};
  if (metric === 'runsPerWeek') return {label:'Runs per week', unit:'runs', dec:0, weekly:true};
  if (metric === 'kmPerWeek') return {label:'Running km per week', unit:'km', dec:1, weekly:true};
  if (metric?.startsWith('m:')) { const m = S.cfg.measurements.find(x => x.key === metric.slice(2)); return {label: m ? m.label : metric.slice(2), unit:'cm', dec:1}; }
  return {label: metric, unit:'', dec:1};
}
const fmtV = (v, dec = 1) => (v == null || !isFinite(v)) ? '–' : v.toLocaleString('en-GB', {minimumFractionDigits:dec, maximumFractionDigits:dec});

/* ---------- garmin helpers ---------- */
const isRun = a => /run/i.test(a.type || '');
function allActivities(){ return S.garmin.flatMap(g => Array.isArray(g.activities) ? g.activities : []).filter(a => a && a.date).sort((a,b) => String(a.date).localeCompare(String(b.date))); }
function allDays(){ return S.garmin.flatMap(g => Array.isArray(g.days) ? g.days : []).filter(d => d && d.date).sort((a,b) => String(a.date).localeCompare(String(b.date))); }
function weekStart(ms){ const d = new Date(ms); const w = (d.getDay() + 6) % 7; return new Date(d.getFullYear(), d.getMonth(), d.getDate() - w, 12).getTime(); }
function weekly(nWeeks){
  const runs = allActivities().filter(isRun), ws0 = weekStart(Date.now()), out = [];
  for (let i = nWeeks - 1; i >= 0; i--) {
    const ws = new Date(ws0); ws.setDate(ws.getDate() - 7*i); const a = ws.getTime(), b = a + 7*DAY;
    const rs = runs.filter(r => { const t = dayMs(String(r.date).slice(0,10)); return t >= a && t < b; });
    out.push({t: a, km: rs.reduce((s, r) => s + (+r.distanceKm || 0), 0), n: rs.length});
  }
  return out;
}

/* ---------- goals ---------- */
function goalEval(g){
  const info = metricInfo(g.metric), target = +g.target;
  if (info.weekly) {
    const wk = weekly(1)[0];
    if (!S.garmin.length) return {info, cur:null, text:'Waiting for Garmin data', tag:'No data', off:false, prog:0};
    const cur = g.metric === 'runsPerWeek' ? wk.n : wk.km;
    const dayIdx = (new Date().getDay() + 6) % 7, daysLeft = 7 - dayIdx;
    const reached = cur >= target;
    const behind = !reached && (g.metric === 'runsPerWeek' ? (target - cur) > Math.ceil(daysLeft / 2) : cur < target * (dayIdx / 7) * 0.8);
    return {info, cur, prog: Math.min(1, cur / (target || 1)), off: behind,
      text: `${fmtV(cur, info.dec)} of ${fmtV(target, info.dec)} ${info.unit} this week`, tag: reached ? 'Reached' : behind ? 'Behind' : 'On track'};
  }
  const pts = seriesOf(g.metric);
  if (!pts.length) return {info, cur:null, text:'No entries yet', tag:'No data', off:false, prog:0};
  const smooth = g.metric === 'weight' ? avg7(pts) : pts;
  const cur = smooth[smooth.length - 1].v;
  const start = g.startValue != null ? +g.startValue : pts[0].v;
  const dir = target < start ? -1 : 1;
  const reached = dir < 0 ? cur <= target : cur >= target;
  const prog = start === target ? 1 : Math.max(0, Math.min(1, (cur - start) / (target - start)));
  let off = false, tag = reached ? 'Reached' : '';
  if (!reached && g.deadline && g.startDate) {
    const a = dayMs(g.startDate), b = dayMs(g.deadline), f = Math.max(0, Math.min(1, (Date.now() - a) / ((b - a) || 1)));
    const expected = start + (target - start) * f, tol = Math.max(Math.abs(target - start) * 0.05, 0.1);
    off = dir < 0 ? cur > expected + tol : cur < expected - tol;
    tag = off ? 'Behind' : 'On track';
  }
  const left = Math.abs(target - cur);
  const avgNote = g.metric === 'weight' ? ' (7-day avg)' : '';
  return {info, cur, prog, off, tag, text: `${fmtV(cur, info.dec)} ${info.unit} now${avgNote}${reached ? '' : `, ${fmtV(left, info.dec)} to go`}`};
}

/* ---------- header strip ---------- */
const alerted = new Set(); let baselineDone = false;
function renderStrip(){
  const now = Date.now(), chips = [];
  if (!S.db && S.loaded.failed) { $('#strip').innerHTML = '<div class="chip alert"><b>Data unavailable</b><span>The dashboard database could not be reached.</span></div>'; return; }
  let bad = 0, newCount = 0;
  for (const t of S.tasks) {
    const st = taskState(t, now);
    if (st.isNew) newCount++;
    if (st.s === 'error' || st.s === 'missed') {
      bad++;
      const key = t.id + '@' + (st.s === 'missed' ? st.prev : st.last?.id);
      if (baselineDone && !alerted.has(key)) tone('bad');
      alerted.add(key);
      chips.push(`<button class="chip alert" type="button" data-task="${esc(t.id)}"><b>${esc(t.name)}</b><span>${esc(st.s === 'missed' ? st.label : 'Last run failed ' + fmtWhen(Date.parse(st.last.finishedAt || st.last.startedAt)))}</span></button>`);
    }
  }
  if (S.loaded.tasks && S.loaded.runs) baselineDone = true;
  if (S.loaded.health) {
    const today = localISO();
    const hasToday = S.health.some(h => h.date === today && typeof h.weight === 'number');
    if (S.cfg.dailyWeigh !== false && !hasToday) chips.push('<button class="chip remind" type="button" data-act="weigh"><b>Weigh-in not logged</b><span>Nothing saved for today yet</span></button>');
    const every = S.cfg.measureEveryDays;
    if (every && S.cfg.measurements.length) {
      const lastM = sortedHealth().filter(h => h.m && Object.keys(h.m).length).pop();
      const days = lastM ? Math.floor((dayMs(today) - dayMs(lastM.date)) / DAY) : null;
      if (days == null || days >= every) chips.push(`<button class="chip remind" type="button" data-act="measure"><b>Measurements due</b><span>${days == null ? 'None logged yet' : 'Last logged ' + days + ' days ago'}, every ${every} days</span></button>`);
    }
  }
  for (const g of [...S.goals].filter(g => g.active !== false).sort((a,b) => (a.order ?? 0) - (b.order ?? 0))) {
    const e = goalEval(g);
    const head = g.label || (g.metric === 'runsPerWeek' ? `${fmtV(+g.target, 0)} ${+g.target === 1 ? 'run' : 'runs'} per week` : g.metric === 'kmPerWeek' ? `${fmtV(+g.target, 1)} km per week` : `${e.info.label} ${fmtV(+g.target, e.info.dec)} ${e.info.unit}`);
    const by = g.deadline ? ' by ' + fmtDay(dayMs(g.deadline), {day:'numeric', month:'short', year:'numeric'}) : '';
    chips.push(`<button class="chip" type="button" data-goal="${esc(g.id)}"><span class="tag${e.off ? ' off' : ''}">${esc(e.tag || '')}</span><b>${esc(head + by)}</b><div class="bar"><i style="width:${Math.round(e.prog*100)}%"></i></div><span>${esc(e.text)}</span></button>`);
  }
  if (S.loaded.goals) chips.push('<button class="chip" type="button" data-act="add-goal"><b>Add a goal</b><span>Weight, body fat, a measurement, runs or km per week</span></button>');
  if (S.loaded.tasks && !bad && S.tasks.length) chips.unshift(`<div class="chip"><b>Tasks fine</b><span>${S.tasks.filter(t => t.enabled !== false).length} scheduled, none failed or missed</span></div>`);
  $('#strip').innerHTML = chips.join('') || '<div class="chip"><b>Loading</b><span>Connecting to your data</span></div>';
  document.title = (bad + newCount ? `(${bad + newCount}) ` : '') + 'Life dashboard';
}
$('#strip').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.task) location.hash = 'task-' + b.dataset.task;
  else if (b.dataset.goal) goalDialog(S.goals.find(g => g.id === b.dataset.goal));
  else if (b.dataset.act === 'add-goal') goalDialog(null);
  else if (b.dataset.act === 'weigh' || b.dataset.act === 'measure') {
    location.hash = 'overview'; $('#q-date').value = localISO(); fillQuick(true);
    if (b.dataset.act === 'measure') { $('#q-mdet').open = true; $('#q-meas input')?.focus(); } else $('#q-weight').focus();
  }
});

/* ---------- tasks list ---------- */
function renderTasks(){
  const el = $('#tasks');
  if (!S.loaded.tasks) { el.innerHTML = `<li class="empty">${S.loaded.failed ? 'Tasks unavailable without the database.' : 'Loading tasks'}</li>`; return; }
  if (!S.tasks.length) { el.innerHTML = '<li class="empty">No tasks registered yet.</li>'; return; }
  const now = Date.now();
  el.innerHTML = [...S.tasks].sort((a, b) => (a.order ?? 99) - (b.order ?? 99)).map(t => {
    const st = taskState(t, now), last = st.last;
    const lastTxt = last ? 'Last ' + fmtWhen(Date.parse(last.finishedAt || last.startedAt)) : '';
    const nextTxt = st.next ? 'Next ' + fmtWhen(st.next) : '';
    const sum = st.s === 'missed' ? `No report for the run due ${fmtWhen(st.prev)}.` : last ? (last.summary || last.title || '') : (t.note || 'No reports yet');
    const badge = (st.isNew ? '<span class="badge new">New</span>' : '') + (st.s !== 'ok' ? `<span class="badge st">${esc(st.label)}</span>` : '');
    return `<li><a class="task s-${st.s}" href="#task-${esc(t.id)}"><span class="dot" aria-hidden="true"></span><span><span class="name">${esc(t.name)}</span>${badge}</span><span class="when">${esc(lastTxt)}${lastTxt && nextTxt ? '<br>' : ''}${esc(nextTxt)}</span><span class="sum">${esc(sum)}</span></a></li>`;
  }).join('');
  const live = S.tasks.filter(t => t.activeSince).length;
  $('#tasks-note').textContent = live < S.tasks.length ? `${live} of ${S.tasks.length} reporting here` : '';
}

/* ---------- task detail ---------- */
let mdReady = false;
function setupMd(){
  if (mdReady || !window.DOMPurify) return; mdReady = true;
  DOMPurify.addHook('uponSanitizeElement', (node, data) => {
    if (data.tagName === 'input' && !(node.getAttribute && node.getAttribute('type') === 'checkbox')) node.remove();
  });
  DOMPurify.addHook('afterSanitizeAttributes', node => {
    if (node.tagName === 'A') {
      const h = node.getAttribute('href');
      if (!isHttps(h)) node.removeAttribute('href'); else { node.setAttribute('target', '_blank'); node.setAttribute('rel', 'noopener noreferrer'); }
    }
    if (node.tagName === 'INPUT') node.setAttribute('disabled', '');
  });
}
const REPORT_CSS = `:host{display:block;color:var(--ink);font:16px/1.6 Inter,system-ui,sans-serif}
h1,h2,h3,h4{font-family:Literata,Georgia,serif;line-height:1.2;margin:1.4em 0 .5em}h1{font-size:24px}h2{font-size:20px}h3{font-size:17px}
:first-child{margin-top:0}p,ul,ol{margin:.6em 0}li{margin:.2em 0}a{color:var(--blue)}
table{border-collapse:collapse;display:block;overflow-x:auto;font-size:14px;margin:1em 0}th,td{border-bottom:1px solid var(--line);padding:6px 10px;text-align:left;vertical-align:top}th{color:var(--mute)}
code{background:var(--panel);padding:1px 5px;border-radius:4px;font-size:.92em;overflow-wrap:anywhere}pre{background:var(--panel);padding:12px;border-radius:8px;overflow-x:auto}pre code{background:none;padding:0}
blockquote{margin:1em 0;padding-left:14px;border-left:3px solid var(--line);color:var(--mute)}hr{border:0;border-top:1px solid var(--line);margin:1.5em 0}img{display:none}`;
function renderReport(run){
  const host = $('#tr-host');
  const root = host.shadowRoot || host.attachShadow({mode:'open'});
  const body = String(run?.body || '');
  let html = '';
  if (body && window.marked && window.DOMPurify) {
    setupMd();
    html = DOMPurify.sanitize(marked.parse(body, {gfm:true}), {FORBID_TAGS:['style','form','button','select','textarea','option','iframe','img','video','audio','script'], FORBID_ATTR:['style','color','bgcolor','class','id']});
  } else if (body) {
    html = '<pre style="white-space:pre-wrap">' + esc(body) + '</pre>';
  } else {
    html = '<p style="color:var(--mute)">This run saved no full report.' + (run?.error ? '' : '') + '</p>';
  }
  if (run?.error) html = '<p style="color:var(--red)"><strong>Error:</strong> ' + esc(run.error) + '</p>' + html;
  root.innerHTML = `<style>${REPORT_CSS}</style>` + html;
}
async function loadTaskHistory(id){
  if (!S.db || S.taskRuns[id]) return;
  try {
    const snap = await S.db.collection('runs').where('taskId', '==', id).orderBy('startedAt', 'desc').limit(300).get();
    S.taskRuns[id] = snap.docs.map(d => ({id: d.id, ...d.data()}));
    if (S.view === 'task' && S.taskId === id) renderTaskDetail();
  } catch (e) { S.taskRuns[id] = []; }
}
function renderTaskDetail(){
  const t = S.tasks.find(x => x.id === S.taskId);
  if (!t) { $('#td-title').textContent = S.loaded.tasks ? 'Task not found' : 'Loading'; $('#td-runs').innerHTML = ''; return; }
  const st = taskState(t);
  $('#td-title').textContent = t.name;
  $('#td-sched').textContent = [t.scheduleText, st.next ? 'next ' + fmtWhen(st.next) : ''].filter(Boolean).join(', ');
  const runs = st.runs;
  if (!runs.find(r => r.id === S.runId)) S.runId = runs[0]?.id || null;
  $('#td-runs').innerHTML = runs.length ? runs.map(r => {
    const cls = r.status === 'error' ? 's-error' : r.status === 'warning' ? 's-warn' : r.status === 'nothing_new' ? 's-wait' : 's-ok';
    return `<li><button type="button" data-run="${esc(r.id)}" aria-current="${r.id === S.runId}"><span class="dot ${cls}"></span><span class="t">${esc(fmtWhen(Date.parse(r.startedAt)))}</span><span class="s">${esc(r.summary || r.title || STATUS_LABEL[r.status] || '')}</span></button></li>`;
  }).join('') : `<li class="empty">${esc(t.note || 'No runs reported yet.')}</li>`;
  const run = runs.find(r => r.id === S.runId);
  $('#tr-title').textContent = run ? (run.title || t.name) : '';
  if (run) {
    const s = Date.parse(run.startedAt), f = Date.parse(run.finishedAt);
    const meta = [`<span>${esc(STATUS_LABEL[run.status] || run.status || '')}</span>`, `<span>${esc(fmtWhen(s))}</span>`];
    if (f && s) meta.push(`<span>took ${Math.max(1, Math.round((f - s) / 6e4))} min</span>`);
    if (run.file) meta.push(`<span>OneDrive: ${esc(run.file)}</span>`);
    for (const l of (Array.isArray(run.links) ? run.links : [])) if (isHttps(l?.url)) meta.push(`<a href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${esc(l.label || 'Link')}</a>`);
    $('#tr-meta').innerHTML = meta.join('');
    renderReport(run);
    const end = run.finishedAt || run.startedAt;
    if (runs[0] && run.id === runs[0].id && (!seen[t.id] || seen[t.id] < end)) { seen[t.id] = end; store.set('ld.seen', seen); renderTasks(); renderStrip(); }
  } else { $('#tr-meta').innerHTML = ''; renderReport(null); }
}
$('#td-runs').addEventListener('click', e => { const b = e.target.closest('button[data-run]'); if (!b) return; S.runId = b.dataset.run; renderTaskDetail(); });

/* ---------- quick entry ---------- */
let dirty = false;
function buildMeasInputs(){
  const cur = [...document.querySelectorAll('#q-meas input')].map(i => i.dataset.k).join(',');
  if (cur === S.cfg.measurements.map(m => m.key).join(',')) return;
  $('#q-meas').innerHTML = S.cfg.measurements.map(m => `<label>${esc(m.label)}<input type="number" step="0.1" min="5" max="250" inputmode="decimal" data-k="${esc(m.key)}"></label>`).join('');
}
function fillQuick(force){
  if (dirty && !force) return;
  buildMeasInputs();
  const date = $('#q-date').value || localISO();
  const h = S.health.find(x => x.date === date) || {};
  $('#q-weight').value = h.weight ?? ''; $('#q-fat').value = h.bodyFat ?? ''; $('#q-note').value = h.note ?? '';
  for (const i of document.querySelectorAll('#q-meas input')) i.value = h.m?.[i.dataset.k] ?? '';
  dirty = false;
}
$('#q-date').value = localISO();
$('#q-date').addEventListener('change', () => { dirty = false; fillQuick(true); });
$('#f-quick').addEventListener('input', e => { if (e.target.id !== 'q-date') dirty = true; });
$('#f-quick').addEventListener('submit', async e => {
  e.preventDefault();
  const msg = $('#q-msg'); msg.className = 'msg';
  if (!S.db) { msg.className = 'msg err'; msg.textContent = 'Not connected to the database.'; return; }
  if (!S.loaded.health) { msg.className = 'msg err'; msg.textContent = 'Still loading saved entries, try again in a moment.'; return; }
  const date = $('#q-date').value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { msg.className = 'msg err'; msg.textContent = 'Pick a date.'; return; }
  const old = S.health.find(x => x.date === date);
  const num = v => v === '' ? null : Number(v);
  const data = {date, updatedAt: new Date().toISOString()};
  const w = num($('#q-weight').value), f = num($('#q-fat').value), note = $('#q-note').value.trim();
  if (w != null && isFinite(w)) data.weight = Math.round(w * 10) / 10;
  if (f != null && isFinite(f)) data.bodyFat = Math.round(f * 10) / 10;
  if (note) data.note = note;
  const m = {};
  const known = new Set(S.cfg.measurements.map(x => x.key));
  for (const [k, v] of Object.entries(old?.m || {})) if (!known.has(k)) m[k] = v;
  for (const i of document.querySelectorAll('#q-meas input')) { const v = num(i.value); if (v != null && isFinite(v)) m[i.dataset.k] = Math.round(v * 10) / 10; }
  if (Object.keys(m).length) data.m = m;
  if (Object.keys(data).length <= 2) { msg.textContent = old ? 'All fields empty. Use Delete in Health history to remove the day.' : 'Nothing to save.'; return; }
  msg.textContent = 'Saving';
  try { await S.db.doc('health/' + date).set(data); dirty = false; msg.textContent = 'Saved ' + fmtDay(dayMs(date)); }
  catch (err) { msg.className = 'msg err'; msg.textContent = 'Could not save: ' + (err?.code === 'quota_exceeded' ? 'database full' : (err?.message || err?.code || 'error')); }
});

/* ---------- stats on overview ---------- */
function renderStats(){
  const el = $('#stats');
  const tile = (label, v, unit, d, sparkPts) => `<div class="card stat"><div class="small muted">${esc(label)}</div><div class="v num">${esc(v)} <small>${esc(unit)}</small></div><div class="d">${esc(d)}</div>${sparkPts ? spark(sparkPts) : ''}</div>`;
  const w = seriesOf('weight'), bf = seriesOf('bodyFat');
  if (!w.length && !bf.length) { el.innerHTML = `<div class="card stat" style="grid-column:1/-1"><div class="small muted">${S.loaded.failed ? 'Entries unavailable without the database.' : S.loaded.health ? 'No entries yet. Log your first weigh-in below.' : 'Loading entries'}</div></div>`; return; }
  const a = avg7(w), lastA = a[a.length - 1];
  const prevA = a.filter(p => p.t <= (lastA?.t ?? 0) - 7*DAY + 1).pop();
  const delta = lastA && prevA ? lastA.v - prevA.v : null;
  const lastW = w[w.length - 1], lastF = bf[bf.length - 1];
  const prevF = bf.filter(p => p.t <= (lastF?.t ?? 0) - 28*DAY).pop();
  const since = p => p ? (p.date === localISO() ? 'today' : ago(p.t).replace('just now', 'today')) : '';
  el.innerHTML =
    tile('Weight, 7-day average', lastA ? fmtV(lastA.v) : '–', 'kg', delta != null ? `${delta > 0 ? '+' : ''}${fmtV(delta)} kg vs a week earlier` : (lastW ? `last weigh-in ${fmtV(lastW.v)} kg ${since(lastW)}` : ''), a.filter(p => p.t > Date.now() - 60*DAY)) +
    tile('Body fat', lastF ? fmtV(lastF.v) : '–', '%', lastF ? (prevF ? `${lastF.v - prevF.v > 0 ? '+' : ''}${fmtV(lastF.v - prevF.v)} pts vs 4 weeks earlier` : 'logged ' + since(lastF)) : 'not logged yet', bf.filter(p => p.t > Date.now() - 120*DAY));
}
function spark(pts){
  if (pts.length < 2) return '';
  const W = 200, H = 36, xs = pts.map(p => p.t), ys = pts.map(p => p.v);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const X = t => 2 + (W - 4) * (t - x0) / ((x1 - x0) || 1), Y = v => H - 3 - (H - 6) * (v - y0) / ((y1 - y0) || 1);
  const d = pts.map((p, i) => (i ? 'L' : 'M') + X(p.t).toFixed(1) + ' ' + Y(p.v).toFixed(1)).join('');
  const l = pts[pts.length - 1];
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"><path d="${d}" fill="none" stroke="var(--blue)" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"/><circle cx="${X(l.t)}" cy="${Y(l.v)}" r="3" fill="var(--blue)"/></svg>`;
}

/* ---------- links ---------- */
function renderLinks(){
  const el = $('#links');
  const ls = [...S.links].sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
  el.innerHTML = ls.length ? ls.map(l => `<li>${isHttps(l.url) ? `<a href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${esc(l.label)}</a>` : `<b>${esc(l.label)}</b>`}${l.note ? `<div class="small muted">${esc(l.note)}</div>` : ''}</li>`).join('') : `<li class="muted small">${S.loaded.links ? 'No pages linked yet.' : 'Loading'}</li>`;
}

/* ---------- charts ---------- */
function niceTicks(lo, hi, n = 4){
  if (!(hi > lo)) { lo -= 1; hi += 1; }
  const raw = (hi - lo) / n, p = 10 ** Math.floor(Math.log10(raw)), e = raw / p;
  const step = (e <= 1 ? 1 : e <= 2 ? 2 : e <= 2.5 ? 2.5 : e <= 5 ? 5 : 10) * p;
  const a = Math.floor(lo / step) * step, b = Math.ceil(hi / step) * step, list = [];
  for (let v = a; v <= b + step / 2; v += step) list.push(+v.toFixed(6));
  return {lo: a, hi: b, list, step};
}
function lineChart(el, o){
  if (el._ro) { el._ro.disconnect(); el._ro = null; }
  const pts = o.points || [];
  if (!pts.length) { el.innerHTML = `<div class="empty">${esc(o.empty || 'No data yet.')}</div>`; return; }
  el.innerHTML = '<svg role="img"></svg><div class="tip"></div>';
  const svg = el.querySelector('svg'), tip = el.querySelector('.tip');
  svg.setAttribute('aria-label', o.label || 'Chart');
  const line = o.line || null;
  const draw = () => {
    const W = el.clientWidth || 600, H = o.h || 220, m = {l: 44, r: o.goal != null ? 74 : 14, t: 10, b: 26};
    const x0 = o.from ?? pts[0].t, x1 = Math.max(o.to ?? pts[pts.length - 1].t, x0 + DAY);
    const vis = pts.filter(p => p.t >= x0 - DAY);
    const vals = vis.map(p => p.v).concat(line ? line.filter(p => p.t >= x0).map(p => p.v) : []);
    if (o.goal != null) vals.push(o.goal);
    if (!vals.length) vals.push(pts[pts.length - 1].v);
    const tk = niceTicks(Math.min(...vals), Math.max(...vals), 4);
    const X = t => m.l + (W - m.l - m.r) * (t - x0) / (x1 - x0), Y = v => m.t + (H - m.t - m.b) * (1 - (v - tk.lo) / ((tk.hi - tk.lo) || 1));
    let s = '';
    for (const v of tk.list) s += `<line x1="${m.l}" x2="${W - m.r}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--grid)"/><text x="${m.l - 8}" y="${Y(v) + 4}" text-anchor="end" font-size="12" fill="var(--mute)">${esc(o.fmtTick ? o.fmtTick(v) : fmtV(v, tk.step < 1 ? 1 : 0))}</text>`;
    const nx = Math.max(2, Math.min(6, Math.floor((W - m.l - m.r) / 90)));
    for (let i = 0; i <= nx; i++) { const t = x0 + (x1 - x0) * i / nx; s += `<text x="${X(t)}" y="${H - 6}" text-anchor="${i === 0 ? 'start' : i === nx ? 'end' : 'middle'}" font-size="12" fill="var(--mute)">${esc(fmtDay(t, (x1 - x0) > 300*DAY ? {month:'short', year:'2-digit'} : undefined))}</text>`; }
    s += `<line x1="${m.l}" x2="${W - m.r}" y1="${H - m.b}" y2="${H - m.b}" stroke="var(--axis)"/>`;
    if (o.goal != null) s += `<line x1="${m.l}" x2="${W - m.r}" y1="${Y(o.goal)}" y2="${Y(o.goal)}" stroke="var(--mute)" stroke-width="1.5" stroke-dasharray="6 4"/><text x="${W - m.r + 6}" y="${Y(o.goal) + 4}" font-size="12" fill="var(--mute)">Goal ${esc(fmtV(o.goal, 1))}</text>`;
    const path = arr => arr.filter(p => p.t >= x0 - DAY).map((p, i) => (i ? 'L' : 'M') + X(Math.max(p.t, x0)).toFixed(1) + ' ' + Y(p.v).toFixed(1)).join('');
    if (line) {
      s += vis.map(p => `<circle cx="${X(p.t)}" cy="${Y(p.v)}" r="3.5" fill="var(--blue)" opacity=".4"/>`).join('');
      s += `<path d="${path(line)}" fill="none" stroke="var(--blue)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
      const l = line[line.length - 1]; s += `<circle cx="${X(l.t)}" cy="${Y(l.v)}" r="4.5" fill="var(--blue)" stroke="var(--bg)" stroke-width="2"/>`;
    } else {
      s += `<path d="${path(vis)}" fill="none" stroke="var(--blue)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
      if (vis.length <= 40) s += vis.map(p => `<circle cx="${X(p.t)}" cy="${Y(p.v)}" r="4" fill="var(--blue)" stroke="var(--bg)" stroke-width="2"/>`).join('');
    }
    s += `<line class="xh" x1="0" x2="0" y1="${m.t}" y2="${H - m.b}" stroke="var(--axis)" visibility="hidden"/><rect x="${m.l}" y="0" width="${Math.max(0, W - m.l - m.r)}" height="${H}" fill="transparent" class="hit"/>`;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('height', H); svg.innerHTML = s;
    const xh = svg.querySelector('.xh');
    const move = ev => {
      const r = svg.getBoundingClientRect(), px = ev.clientX - r.left;
      let best = null; for (const p of vis) if (!best || Math.abs(X(p.t) - px) < Math.abs(X(best.t) - px)) best = p;
      if (!best) return;
      xh.setAttribute('x1', X(best.t)); xh.setAttribute('x2', X(best.t)); xh.setAttribute('visibility', 'visible');
      const lv = line ? line.find(p => p.t === best.t) : null;
      tip.innerHTML = `<b>${esc(o.fmtTick ? o.fmtTick(best.v) : fmtV(best.v, o.dec ?? 1))} ${esc(o.unit || '')}</b>${lv ? `<br>7-day avg ${esc(fmtV(lv.v, 1))}` : ''}<br><span class="muted">${esc(fmtDay(best.t, {weekday:'short', day:'numeric', month:'short', year:'numeric'}))}</span>${best.tip ? '<br>' + esc(best.tip) : ''}`;
      tip.style.display = 'block';
      const left = Math.min(Math.max(0, X(best.t) + 12), W - tip.offsetWidth);
      tip.style.left = left + 'px'; tip.style.top = Math.max(0, Y(best.v) - 50) + 'px';
    };
    const hit = svg.querySelector('.hit');
    hit.addEventListener('pointermove', move); hit.addEventListener('pointerdown', move);
    hit.addEventListener('pointerleave', () => { tip.style.display = 'none'; xh.setAttribute('visibility', 'hidden'); });
  };
  const ro = new ResizeObserver(() => draw()); ro.observe(el); el._ro = ro;
}
function barChart(el, o){
  if (el._ro) { el._ro.disconnect(); el._ro = null; }
  const bars = o.bars || [];
  if (!bars.length || bars.every(b => !b.v)) { el.innerHTML = `<div class="empty">${esc(o.empty || 'No data yet.')}</div>`; return; }
  el.innerHTML = '<svg role="img"></svg><div class="tip"></div>';
  const svg = el.querySelector('svg'), tip = el.querySelector('.tip');
  svg.setAttribute('aria-label', o.label || 'Chart');
  const draw = () => {
    const W = el.clientWidth || 600, H = o.h || 200, m = {l: 40, r: 10, t: 18, b: 26};
    const tk = niceTicks(0, Math.max(...bars.map(b => b.v), o.goal || 0, 1), 4);
    const bw = (W - m.l - m.r) / bars.length, th = Math.min(24, bw - 4);
    const Y = v => m.t + (H - m.t - m.b) * (1 - v / (tk.hi || 1));
    let s = '';
    for (const v of tk.list) s += `<line x1="${m.l}" x2="${W - m.r}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--grid)"/><text x="${m.l - 8}" y="${Y(v) + 4}" text-anchor="end" font-size="12" fill="var(--mute)">${esc(fmtV(v, 0))}</text>`;
    if (o.goal) s += `<line x1="${m.l}" x2="${W - m.r}" y1="${Y(o.goal)}" y2="${Y(o.goal)}" stroke="var(--mute)" stroke-width="1.5" stroke-dasharray="6 4"/>`;
    const maxI = bars.reduce((bi, b, i) => b.v > bars[bi].v ? i : bi, 0), every = Math.ceil(bars.length / Math.max(2, Math.floor((W - m.l) / 70)));
    bars.forEach((b, i) => {
      const cx = m.l + bw * i + bw / 2, x = cx - th / 2, y = Y(b.v), h = H - m.b - y, r = Math.min(4, h, th / 2);
      if (b.v > 0) s += `<path d="M${x} ${H - m.b}V${y + r}Q${x} ${y} ${x + r} ${y}H${x + th - r}Q${x + th} ${y} ${x + th} ${y + r}V${H - m.b}Z" fill="var(--blue)" data-i="${i}"/>`;
      if ((i === maxI || i === bars.length - 1) && b.v > 0) s += `<text x="${cx}" y="${y - 5}" text-anchor="middle" font-size="12" fill="var(--ink)">${esc(fmtV(b.v, o.dec ?? 0))}</text>`;
      if (i % every === 0 || i === bars.length - 1) s += `<text x="${cx}" y="${H - 6}" text-anchor="middle" font-size="12" fill="var(--mute)">${esc(b.label)}</text>`;
      s += `<rect x="${m.l + bw * i}" y="${m.t}" width="${bw}" height="${H - m.t - m.b}" fill="transparent" data-i="${i}" class="hb"/>`;
    });
    s += `<line x1="${m.l}" x2="${W - m.r}" y1="${H - m.b}" y2="${H - m.b}" stroke="var(--axis)"/>`;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('height', H); svg.innerHTML = s;
    const show = ev => {
      const i = ev.target.dataset?.i; if (i == null) return; const b = bars[+i];
      tip.innerHTML = `<b>${esc(fmtV(b.v, o.dec ?? 0))} ${esc(o.unit || '')}</b><br><span class="muted">${esc(b.tip || b.label)}</span>`;
      tip.style.display = 'block';
      tip.style.left = Math.min(Math.max(0, m.l + bw * +i + bw / 2 + 10), W - tip.offsetWidth) + 'px'; tip.style.top = Math.max(0, Y(b.v) - 46) + 'px';
    };
    svg.addEventListener('pointermove', show); svg.addEventListener('pointerdown', show);
    svg.addEventListener('pointerleave', () => { tip.style.display = 'none'; });
  };
  const ro = new ResizeObserver(() => draw()); ro.observe(el); el._ro = ro;
}

/* ---------- health view ---------- */
function goalFor(metric){ const g = S.goals.find(g => g.metric === metric && g.active !== false); return g ? +g.target : null; }
function renderHealth(){
  for (const b of document.querySelectorAll('#ranges button')) b.setAttribute('aria-pressed', String(+b.dataset.r === S.range));
  const from = S.range ? Date.now() - S.range * DAY : null;
  const w = seriesOf('weight');
  const visFrom = pts => pts.length ? Math.max(from ?? 0, pts[0].t - 2*DAY) : null;
  lineChart($('#c-weight'), {points: w, line: avg7(w), goal: goalFor('weight'), unit: 'kg', from: visFrom(w), to: Date.now(), h: 260, label: 'Weight over time', empty: 'No weigh-ins yet. Log one on the overview.'});
  const bf = seriesOf('bodyFat');
  lineChart($('#c-fat'), {points: bf, goal: goalFor('bodyFat'), unit: '%', from: visFrom(bf), to: Date.now(), h: 200, label: 'Body fat over time', empty: 'No body fat entries yet.'});
  const mEl = $('#c-meas');
  for (const c of mEl.querySelectorAll('.chart')) if (c._ro) c._ro.disconnect();
  mEl.innerHTML = S.cfg.measurements.map(m => `<div><h3>${esc(m.label)}</h3><div class="chart" data-m="${esc(m.key)}"></div></div>`).join('') || '<div class="empty">No measurements configured.</div>';
  for (const c of mEl.querySelectorAll('.chart')) {
    const pts = seriesOf('m:' + c.dataset.m);
    lineChart(c, {points: pts, goal: goalFor('m:' + c.dataset.m), unit: 'cm', from: pts.length ? Math.min(visFrom(pts), pts[pts.length - 1].t - 14*DAY) : null, to: Date.now(), h: 150, label: 'Measurement over time', empty: 'No entries yet.'});
  }
  // table
  const rows = sortedHealth().reverse();
  const mk = S.cfg.measurements.filter(m => rows.some(r => r.m?.[m.key] != null));
  $('#h-table').innerHTML = rows.length ? `<div class="scroll"><table class="stack"><thead><tr><th>Date</th><th class="n">Weight</th><th class="n">Body fat</th>${mk.map(m => `<th class="n">${esc(m.label)}</th>`).join('')}<th>Note</th><th></th></tr></thead><tbody>${rows.slice(0, 400).map(r => `<tr><td>${esc(fmtDay(dayMs(r.date), {weekday:'short', day:'numeric', month:'short', year:'numeric'}))}</td><td class="n">${r.weight != null ? esc(fmtV(r.weight)) + ' kg' : ''}</td><td class="n">${r.bodyFat != null ? esc(fmtV(r.bodyFat)) + ' %' : ''}</td>${mk.map(m => `<td class="n">${r.m?.[m.key] != null ? esc(fmtV(r.m[m.key])) : ''}</td>`).join('')}<td>${esc(r.note || '')}</td><td><button class="btn" type="button" data-edit="${esc(r.date)}">Edit</button> <button class="btn danger" type="button" data-del="${esc(r.date)}">Delete</button></td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">No entries yet.</div>';
}
$('#ranges').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; S.range = +b.dataset.r; store.set('ld.range', S.range); renderHealth(); });
$('#h-table').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.edit) { $('#q-date').value = b.dataset.edit; fillQuick(true); location.hash = 'overview'; $('#q-weight').focus(); return; }
  if (b.dataset.del) {
    if (b.dataset.armed !== '1') { b.dataset.armed = '1'; b.textContent = 'Confirm delete'; setTimeout(() => { if (b.isConnected) { b.dataset.armed = ''; b.textContent = 'Delete'; } }, 4000); return; }
    try { await S.db.doc('health/' + b.dataset.del).delete(); } catch (err) { b.textContent = 'Failed'; }
  }
});

/* ---------- fitness view ---------- */
function fmtPace(sec){ if (!sec || !isFinite(sec)) return '–'; const m = Math.floor(sec / 60), s = Math.round(sec % 60); return `${m}:${pad(s === 60 ? 0 : s)}`; }
function renderFitness(){
  const el = $('#fit');
  for (const c of el.querySelectorAll('.chart')) if (c._ro) c._ro.disconnect();
  if (!S.loaded.garmin) { el.innerHTML = '<div class="empty">Loading</div>'; return; }
  if (!S.garmin.length) {
    el.innerHTML = `<h2>Fitness</h2><div class="empty" style="margin-top:12px"><p style="margin-top:0"><strong>No Garmin data here yet.</strong></p><p>Your Garmin sync currently runs as a Windows task on your PC and writes to local files. Once it also sends its daily summaries to this dashboard, this tab shows weekly running distance, runs per week, pace per run, resting heart rate and your recent activities.</p><p style="margin-bottom:0">Ask Claude in this project to connect the Garmin sync to the dashboard.</p></div>`;
    return;
  }
  const wk = weekly(16), runs = allActivities().filter(isRun), days = allDays();
  const thisW = wk[wk.length - 1], last4 = wk.slice(-5, -1), avg4 = last4.reduce((s, w) => s + w.km, 0) / (last4.length || 1);
  const r30 = runs.filter(r => dayMs(String(r.date).slice(0,10)) > Date.now() - 30*DAY && r.paceSecPerKm);
  const p30 = r30.length ? r30.reduce((s, r) => s + r.paceSecPerKm, 0) / r30.length : null;
  const hr = days.filter(d => typeof d.restingHr === 'number');
  const hr7 = hr.slice(-7), hrAvg = hr7.length ? hr7.reduce((s, d) => s + d.restingHr, 0) / hr7.length : null;
  const tile = (l, v, u, d) => `<div class="card stat"><div class="small muted">${esc(l)}</div><div class="v num">${esc(v)} <small>${esc(u)}</small></div><div class="d">${esc(d)}</div></div>`;
  el.innerHTML = `<div class="sec-h"><h2>Fitness</h2><span class="small muted">From Garmin, last synced ${esc(S.garmin.map(g => g.updatedAt).filter(Boolean).sort().pop() ? fmtWhen(Date.parse(S.garmin.map(g => g.updatedAt).filter(Boolean).sort().pop())) : 'unknown')}</span></div>
  <div class="stats" style="grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr))">${tile('Runs this week', thisW.n, thisW.n === 1 ? 'run' : 'runs', fmtV(thisW.km) + ' km so far')}${tile('Average per week', fmtV(avg4), 'km', 'previous 4 weeks')}${tile('Average pace', fmtPace(p30), 'min/km', 'runs in the last 30 days')}${tile('Resting heart rate', hrAvg ? fmtV(hrAvg, 0) : '–', 'bpm', '7-day average')}</div>
  <div class="sec-h" style="margin-top:28px"><h2>Running distance per week</h2></div><div class="chart" id="c-wk"></div>
  <div class="sec-h" style="margin-top:28px"><h2>Pace per run</h2><span class="small muted">minutes per km, lower is faster</span></div><div class="chart" id="c-pace"></div>
  <div class="sec-h" style="margin-top:28px"><h2>Resting heart rate</h2></div><div class="chart" id="c-hr"></div>
  <div class="sec-h" style="margin-top:28px"><h2>Recent runs</h2></div>
  <div class="scroll"><table class="stack"><thead><tr><th>Date</th><th class="n">Distance</th><th class="n">Time</th><th class="n">Pace</th><th class="n">Avg HR</th></tr></thead><tbody>${runs.slice(-20).reverse().map(r => `<tr><td>${esc(fmtDay(dayMs(String(r.date).slice(0,10)), {weekday:'short', day:'numeric', month:'short'}))}</td><td class="n">${esc(fmtV(+r.distanceKm || 0, 2))} km</td><td class="n">${r.durationMin ? esc(fmtV(+r.durationMin, 0)) + ' min' : ''}</td><td class="n">${esc(fmtPace(r.paceSecPerKm))}</td><td class="n">${r.avgHr ? esc(fmtV(+r.avgHr, 0)) : ''}</td></tr>`).join('')}</tbody></table></div>`;
  barChart($('#c-wk'), {bars: wk.map(w => ({v: w.km, label: fmtDay(w.t), tip: `Week of ${fmtDay(w.t)}, ${w.n} ${w.n === 1 ? 'run' : 'runs'}`})), unit: 'km', dec: 1, goal: goalFor('kmPerWeek'), label: 'Running km per week', empty: 'No runs in the last 16 weeks.'});
  const paceP = runs.filter(r => r.paceSecPerKm).map(r => ({t: dayMs(String(r.date).slice(0,10)), v: r.paceSecPerKm / 60, tip: fmtV(+r.distanceKm || 0, 2) + ' km'}));
  lineChart($('#c-pace'), {points: paceP, unit: 'min/km', dec: 2, fmtTick: v => fmtPace(v * 60), from: paceP.length ? Math.max(Date.now() - 180*DAY, paceP[0].t - 3*DAY) : null, to: Date.now(), h: 200, label: 'Pace per run', empty: 'No runs with pace data.'});
  const hrP = hr.map(d => ({t: dayMs(String(d.date).slice(0,10)), v: d.restingHr}));
  lineChart($('#c-hr'), {points: hrP, unit: 'bpm', dec: 0, from: hrP.length ? Math.max(Date.now() - 90*DAY, hrP[0].t - 3*DAY) : null, to: Date.now(), h: 180, label: 'Resting heart rate', empty: 'No resting heart rate data.'});
}

/* ---------- dialogs ---------- */
function openDialog(html, bind){ const ov = $('#ov'); $('#dlg').innerHTML = html; ov.hidden = false; bind($('#dlg')); $('#dlg').querySelector('input,select,button')?.focus(); }
function closeDialog(){ $('#ov').hidden = true; $('#dlg').innerHTML = ''; }
$('#ov').addEventListener('click', e => { if (e.target.id === 'ov') closeDialog(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#ov').hidden) closeDialog(); });

function goalDialog(g){
  const metrics = [['weight', 'Weight (kg)'], ['bodyFat', 'Body fat (%)'], ...S.cfg.measurements.map(m => ['m:' + m.key, m.label + ' (cm)']), ['runsPerWeek', 'Runs per week'], ['kmPerWeek', 'Running km per week']];
  const cur = g || {metric: 'weight', startDate: localISO()};
  openDialog(`<h2 id="dlg-h">${g ? 'Edit goal' : 'Add a goal'}</h2><form id="gf" autocomplete="off">
    <label>What<select id="g-metric">${metrics.map(([k, l]) => `<option value="${esc(k)}"${k === cur.metric ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
    <div class="row" style="margin-top:10px"><label>Target<input id="g-target" type="number" step="0.1" required value="${esc(cur.target ?? '')}"></label><label>Target date (optional)<input id="g-deadline" type="date" value="${esc(cur.deadline ?? '')}"></label></div>
    <div class="row" style="margin-top:10px" id="g-startrow"><label>Starting value<input id="g-start" type="number" step="0.1" value="${esc(cur.startValue ?? '')}"></label><label>Start date<input id="g-sdate" type="date" value="${esc(cur.startDate ?? localISO())}"></label></div>
    <label style="margin-top:10px">Name (optional)<input id="g-label" type="text" maxlength="60" value="${esc(cur.label ?? '')}"></label>
    <div class="actions"><button class="btn primary" type="submit">Save</button><button class="btn" type="button" id="g-cancel">Cancel</button>${g ? '<button class="btn danger" type="button" id="g-del">Delete</button>' : ''}<span class="msg" id="g-msg" role="status"></span></div></form>`, d => {
    const syncStart = () => {
      const m = d.querySelector('#g-metric').value, info = metricInfo(m);
      d.querySelector('#g-startrow').hidden = !!info.weekly;
      const s = d.querySelector('#g-start');
      if (!info.weekly && !g && s.dataset.touched !== '1') { const pts = seriesOf(m); const sm = m === 'weight' ? avg7(pts) : pts; s.value = sm.length ? (Math.round(sm[sm.length - 1].v * 10) / 10) : ''; }
    };
    d.querySelector('#g-start').addEventListener('input', e => { e.target.dataset.touched = '1'; });
    d.querySelector('#g-metric').addEventListener('change', syncStart); syncStart();
    d.querySelector('#g-cancel').addEventListener('click', closeDialog);
    d.querySelector('#g-del')?.addEventListener('click', async e => {
      const b = e.target; if (b.dataset.armed !== '1') { b.dataset.armed = '1'; b.textContent = 'Confirm delete'; return; }
      try { await S.db.doc('goals/' + g.id).delete(); closeDialog(); } catch (err) { d.querySelector('#g-msg').textContent = 'Could not delete.'; }
    });
    d.querySelector('#gf').addEventListener('submit', async e => {
      e.preventDefault();
      const msg = d.querySelector('#g-msg');
      if (!S.db) { msg.textContent = 'Not connected.'; return; }
      const metric = d.querySelector('#g-metric').value, info = metricInfo(metric);
      const target = Number(d.querySelector('#g-target').value);
      if (!isFinite(target)) { msg.textContent = 'Enter a target.'; return; }
      const data = {metric, target, active: true, order: g?.order ?? S.goals.length, updatedAt: new Date().toISOString()};
      const dl = d.querySelector('#g-deadline').value; if (dl) data.deadline = dl;
      const lb = d.querySelector('#g-label').value.trim(); if (lb) data.label = lb;
      if (!info.weekly) {
        const sv = d.querySelector('#g-start').value; if (sv !== '') data.startValue = Number(sv);
        data.startDate = d.querySelector('#g-sdate').value || localISO();
      }
      const id = g?.id || ('g' + Date.now().toString(36));
      msg.textContent = 'Saving';
      try { await S.db.doc('goals/' + id).set(data); closeDialog(); } catch (err) { msg.textContent = 'Could not save: ' + (err?.message || err?.code || 'error'); }
    });
  });
}

function measDialog(){
  let list = S.cfg.measurements.map(m => ({...m}));
  const rows = () => list.map((m, i) => `<div style="display:flex;gap:8px;align-items:end;margin-top:8px"><label style="flex:1">Name<input data-i="${i}" class="m-l" type="text" maxlength="40" value="${esc(m.label)}"></label><button class="btn" type="button" data-rm="${i}">Remove</button></div>`).join('');
  openDialog(`<h2 id="dlg-h">Body measurements</h2><p class="small muted">Removing a measurement hides it; values already saved are kept.</p><div id="m-rows">${rows()}</div>
    <div class="actions"><button class="btn" type="button" id="m-add">Add measurement</button></div>
    <label style="margin-top:12px">Remind me to measure every (days, 0 = never)<input id="m-every" type="number" min="0" max="90" step="1" value="${esc(S.cfg.measureEveryDays ?? 7)}"></label>
    <div class="actions"><button class="btn primary" type="button" id="m-save">Save</button><button class="btn" type="button" id="m-cancel">Cancel</button><span class="msg" id="m-msg"></span></div>`, d => {
    const sync = () => { for (const i of d.querySelectorAll('.m-l')) list[+i.dataset.i].label = i.value; };
    const redraw = () => { d.querySelector('#m-rows').innerHTML = rows(); };
    d.querySelector('#m-rows').addEventListener('click', e => { const b = e.target.closest('[data-rm]'); if (!b) return; sync(); list.splice(+b.dataset.rm, 1); redraw(); });
    d.querySelector('#m-add').addEventListener('click', () => { sync(); list.push({key: '', label: ''}); redraw(); d.querySelector('#m-rows .m-l:last-of-type')?.focus(); });
    d.querySelector('#m-cancel').addEventListener('click', closeDialog);
    d.querySelector('#m-save').addEventListener('click', async () => {
      sync();
      const used = new Set(), out = [];
      for (const m of list) {
        const label = m.label.trim(); if (!label) continue;
        let key = m.key || label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'm';
        while (used.has(key)) key += '2';
        used.add(key); out.push({key, label});
      }
      const every = Math.max(0, Math.min(90, Math.round(Number(d.querySelector('#m-every').value) || 0)));
      try { await S.db.doc('config/health').set({...S.cfg, measurements: out, measureEveryDays: every, updatedAt: new Date().toISOString()}); closeDialog(); }
      catch (err) { d.querySelector('#m-msg').textContent = 'Could not save.'; }
    });
  });
}
$('#edit-meas').addEventListener('click', measDialog);

/* ---------- routing ---------- */
function route(){
  const h = location.hash.slice(1) || 'overview';
  let v = 'overview';
  if (h === 'health' || h === 'fitness') v = h;
  else if (h.startsWith('task-')) { v = 'task'; const id = h.slice(5); if (id !== S.taskId) { S.taskId = id; S.runId = null; } loadTaskHistory(S.taskId); }
  S.view = v;
  for (const s of document.querySelectorAll('.view')) s.hidden = s.id !== 'v-' + v;
  for (const a of document.querySelectorAll('nav a')) { if (a.dataset.v === v) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); }
  renderView();
  if (v !== 'overview') window.scrollTo(0, 0);
}
function renderView(){
  if (S.view === 'task') renderTaskDetail();
  else if (S.view === 'health') renderHealth();
  else if (S.view === 'fitness') renderFitness();
}
function renderAll(){ renderStrip(); renderTasks(); renderStats(); renderLinks(); renderView(); }
window.addEventListener('hashchange', route);
$('#today').textContent = new Date().toLocaleDateString('en-GB', {weekday:'long', day:'numeric', month:'long'});

/* ---------- data ---------- */
function banner(text){ const b = $('#banner'); b.textContent = text || ''; b.hidden = !text; }
function sub(ref, key, onData){
  ref.onSnapshot(snap => {
    onData(snap);
    if (!snap.metadata || !snap.metadata.fromCache) S.loaded[key] = true;
    else if (!S.loaded[key] && (snap.docs ? snap.docs.length : snap.exists)) S.loaded[key] = true;
    pending.delete(key); if (!pending.size) { clearTimeout(slowTimer); banner(''); }
    renderAll();
  }, err => {
    pending.delete(key); S.loaded[key] = true;
    banner('Part of your data could not be loaded (' + (err?.code || 'error') + '). Reload the page to try again.');
    renderAll();
  });
}
const pending = new Set(['tasks', 'runs', 'health', 'goals', 'links', 'cfg', 'garmin']);
let slowTimer = null;
const docs = snap => snap.docs.map(d => ({id: d.id, ...d.data()}));
async function start(){
  renderAll(); route();
  if (!window.claude || typeof window.claude.use !== 'function') { S.loaded.failed = true; banner('This page needs to be opened on claude.ai to load your data.'); renderAll(); return; }
  slowTimer = setTimeout(() => banner('Your data can’t be reached yet. It will appear when the connection comes back.'), 10000);
  let db = null;
  try { db = await window.claude.use('db'); } catch { db = null; }
  if (!db) { clearTimeout(slowTimer); S.loaded.failed = true; banner('The dashboard database is not available in this view. Open it on claude.ai while signed in.'); renderAll(); return; }
  S.db = db;
  sub(db.collection('tasks'), 'tasks', s => { S.tasks = docs(s); });
  sub(db.collection('runs').orderBy('startedAt', 'desc').limit(500), 'runs', s => {
    for (const ch of (s.docChanges ? s.docChanges() : [])) {
      if (ch.type === 'removed') continue;
      const r = ch.doc.data(); const end = Date.parse(r.finishedAt || r.startedAt);
      if (end > bootAt && !alerted.has('run:' + ch.doc.id)) { alerted.add('run:' + ch.doc.id); tone(r.status === 'error' ? 'bad' : 'good'); }
    }
    S.runs = docs(s);
  });
  sub(db.collection('health'), 'health', s => { S.health = docs(s).filter(h => /^\d{4}-\d{2}-\d{2}$/.test(h.date || '')); fillQuick(false); });
  sub(db.collection('goals'), 'goals', s => { S.goals = docs(s); });
  sub(db.collection('links'), 'links', s => { S.links = docs(s); });
  sub(db.doc('config/health'), 'cfg', s => {
    const d = s.exists ? s.data() : {};
    S.cfg = {measurements: Array.isArray(d.measurements) && d.measurements.length ? d.measurements : DEFAULT_MEAS, measureEveryDays: d.measureEveryDays ?? 7, dailyWeigh: d.dailyWeigh !== false};
    fillQuick(false);
  });
  sub(db.collection('garmin'), 'garmin', s => { S.garmin = docs(s); });
}
setInterval(() => { renderStrip(); renderTasks(); if (S.view === 'task') renderTaskDetail(); }, 60000);
buildMeasInputs();
start();
}
