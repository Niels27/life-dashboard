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
  db: null, mcp: null, tasks: [], runs: [], health: [], goals: [], links: [], acts: [], days: [], plan: null, ticks: {}, src: {},
  cfg: {measurements: DEFAULT_MEAS, measureEveryDays: 7, dailyWeigh: true},
  loaded: {}, taskRuns: {}, cache: {}, done: {}, garminTrigger: null, view: 'overview', taskId: null, runId: null, range: store.get('ld.range', 90)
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
const RC = 'Claude Code Remote';
S.trig = {};   // trigger id -> {enabled, cron, next_run_at}, from list_triggers
// The scheduler is leading; the stored copy only counts until it has been read.
const isPaused = t => { const live = t.triggerId && S.trig[t.triggerId]; return live ? !live.enabled : t.enabled === false || t.paused === true; };
function runsFor(id){
  const map = new Map();
  for (const r of (S.taskRuns[id] || [])) map.set(r.id, r);
  for (const r of S.runs) if (r.taskId === id) map.set(r.id, r);
  return [...map.values()].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
}
const runWhen = r => !r ? '' : r.dateOnly ? fmtDay(Date.parse(r.startedAt), {weekday: 'short', day: 'numeric', month: 'short'}) : fmtWhen(Date.parse(r.finishedAt || r.startedAt));
function taskState(t, now = Date.now()){
  const runs = runsFor(t.id), last = runs[0];
  const tz = t.tz || TZ, paused = isPaused(t), active = !paused && t.cron;
  const prev = active ? cronStep(t.cron, tz, now, -1) : null;
  const next = active ? cronStep(t.cron, tz, now, 1) : null;
  const grace = (t.graceMin ?? 90) * 6e4;
  const lastStart = last ? Date.parse(last.startedAt) : 0;
  const lastEnd = last ? Date.parse(last.finishedAt || last.startedAt) : 0;
  const since = t.activeSince ? Date.parse(t.activeSince) : null;
  let s = 'ok', label = '';
  if (!active) { s = 'off'; label = paused ? 'Paused' : (t.note || 'Not scheduled'); }
  else if (since && prev && prev >= since && now > prev + grace && lastStart < prev - 15*6e4) { s = 'missed'; label = 'Missed ' + fmtWhen(prev); }
  else if (last && last.status === 'error') { s = 'error'; label = 'Failed'; }
  else if (last && last.status === 'warning') { s = 'warn'; label = 'Warning'; }
  else if (!last) { s = 'wait'; label = t.note || 'No reports yet'; }
  const seenAt = Date.parse(seen[t.id] || store.get('ld.firstLoad', new Date().toISOString()));
  const isNew = !!last && lastEnd > seenAt;
  if (t.local) {
    const L = S.local[t.id], age = L?.date ? (now - Date.parse(L.date + 'T12:00:00')) / DAY : null;
    if (!L) { s = 'wait'; label = L === undefined && S.mcp ? 'Reading OneDrive' : 'Needs the OneDrive connector'; }
    else if (L.error) { s = 'wait'; label = 'OneDrive not readable'; }
    else if (!L.date) { s = 'wait'; label = 'No report yet'; }
    else if (age > (t.staleDays ?? 5)) { s = 'warn'; label = `Report ${Math.floor(age)} days old`; }
    else { s = 'ok'; label = ''; }
    return {s, label, last, prev: null, next: null, isNew, runs};
  }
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
const ICON_ON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4z" fill="currentColor"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
const ICON_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4z" fill="currentColor"/><path d="M16 9l6 6"/><path d="M22 9l-6 6"/></svg>';
function paintSound(){
  const b = $('#sound');
  const label = !soundOn ? 'Sound off: click to turn on' : (ac && ac.state === 'running' ? 'Sound on: click to turn off' : 'Sound on, click anywhere on the page to allow it');
  b.setAttribute('aria-pressed', soundOn); b.setAttribute('aria-label', label); b.title = label;
  b.innerHTML = soundOn ? ICON_ON : ICON_OFF;
  b.style.opacity = soundOn && !(ac && ac.state === 'running') ? '.6' : '';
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

/* ---------- garmin helpers (data: OneDrive logs/cardio.csv and logs/daily.csv, cached in db) ---------- */
const isRun = a => /run/i.test(a.type || '');
const allActivities = () => S.acts;
const allDays = () => S.days;
function weekStart(ms){ const d = new Date(ms); const w = (d.getDay() + 6) % 7; return new Date(d.getFullYear(), d.getMonth(), d.getDate() - w, 12).getTime(); }
function weekly(nWeeks){
  const runs = S.acts.filter(isRun), ws0 = weekStart(Date.now()), out = [];
  for (let i = nWeeks - 1; i >= 0; i--) {
    const ws = new Date(ws0); ws.setDate(ws.getDate() - 7*i); const a = ws.getTime(), b = a + 7*DAY;
    const rs = runs.filter(r => { const t = dayMs(r.date); return t >= a && t < b; });
    out.push({t: a, km: rs.reduce((s, r) => s + (r.km || 0), 0), n: rs.length});
  }
  return out;
}
function parseCsv(text){
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i+1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i+1] === '\n') i++; row.push(f); f = ''; if (row.some(x => x !== '')) rows.push(row); row = []; }
    else f += c;
  }
  row.push(f); if (row.some(x => x !== '')) rows.push(row);
  return rows;
}
const numOr = v => { const n = parseFloat(v); return isFinite(n) ? n : null; };
function actsFromRows(cols, rows){
  const ix = k => cols.indexOf(k);
  const I = {d: ix('date'), t: ix('time'), a: ix('activity'), km: ix('distance_km'), min: ix('duration_min'), kmh: ix('avg_speed_kmh'), hr: ix('avg_hr'), mx: ix('max_hr'), kc: ix('calories'), n: ix('notes')};
  return rows.filter(r => /^\d{4}-\d{2}-\d{2}$/.test(r[I.d] || '')).map(r => {
    const km = numOr(r[I.km]), min = numOr(r[I.min]);
    return {date: r[I.d], time: r[I.t] || '', type: r[I.a] || '', km, min, kmh: numOr(r[I.kmh]), hr: numOr(r[I.hr]), maxHr: numOr(r[I.mx]), kcal: numOr(r[I.kc]), notes: r[I.n] || '', pace: km && min ? min * 60 / km : null};
  }).sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
}
function daysFromRows(cols, rows){
  const ix = k => cols.indexOf(k);
  const I = {d: ix('date'), st: ix('steps'), hr: ix('resting_hr'), mod: ix('intensity_moderate_min'), vig: ix('intensity_vigorous_min'), sl: ix('sleep_h')};
  return rows.filter(r => /^\d{4}-\d{2}-\d{2}$/.test(r[I.d] || '')).map(r => ({date: r[I.d], steps: numOr(r[I.st]), restingHr: numOr(r[I.hr]), mod: numOr(r[I.mod]), vig: numOr(r[I.vig]), sleep: numOr(r[I.sl])})).sort((a, b) => a.date.localeCompare(b.date));
}

/* ---------- goals ---------- */
function goalUrgency(g, e){
  if (e.tag === 'Reached') return null;
  const lvl = n => n <= 0 ? 'red' : n <= 2 ? 'orange' : 'yellow';
  if (e.info.weekly) {
    const left = 6 - (new Date().getDay() + 6) % 7;
    if (left > 4) return null;
    return {lvl: lvl(left), text: left === 0 ? 'Last day of the week' : left === 1 ? '1 day left this week' : left + ' days left this week'};
  }
  if (!g.deadline) return null;
  const left = Math.ceil((dayMs(g.deadline) - dayMs(localISO())) / DAY);
  if (left < 0) return {lvl: 'red', text: 'Deadline passed'};
  if (left > 30) return null;
  const l = left <= 1 ? 'red' : left <= 7 ? 'orange' : 'yellow';
  return {lvl: l, text: left === 0 ? 'Last day' : left === 1 ? '1 day left' : left + ' days left'};
}
function goalEval(g){
  const info = metricInfo(g.metric), target = +g.target;
  if (info.weekly) {
    const wk = weekly(1)[0];
    if (!S.acts.length) return {info, cur:null, text: S.loaded.garmin ? 'No Garmin activities found' : 'Loading Garmin data', tag:'No data', off:false, prog:0};
    const cur = g.metric === 'runsPerWeek' ? wk.n : wk.km;
    const dayIdx = (new Date().getDay() + 6) % 7, daysLeft = 7 - dayIdx;
    const reached = cur >= target;
    const behind = !reached && (g.metric === 'runsPerWeek' ? (target - cur) > Math.ceil(daysLeft / 2) : cur < target * (dayIdx / 7) * 0.8);
    return {info, cur, prog: Math.min(1, cur / (target || 1)), off: behind,
      text: g.metric === 'runsPerWeek' && cur > target ? `${fmtV(cur, 0)} runs this week: minimum met, plus ${fmtV(cur - target, 0)} bonus` : `${fmtV(cur, info.dec)} of ${fmtV(target, info.dec)} ${info.unit} this week`, tag: reached ? 'Reached' : behind ? 'Behind' : 'On track'};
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
const goalIcon = g => { const m = String(g.metric || ''); return /runsPerWeek/.test(m) ? 'run' : /km/i.test(m) ? 'route' : /bodyFat|fat/i.test(m) ? 'drop' : /weight/i.test(m) ? 'scale' : 'tape'; };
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
    const every = S.cfg.measureEveryDays;
    if (every && S.cfg.measurements.length) {
      const lastM = sortedHealth().filter(h => h.m && Object.keys(h.m).length).pop();
      const days = lastM ? Math.floor((dayMs(today) - dayMs(lastM.date)) / DAY) : null;
      if (days == null || days >= every) chips.push(`<button class="chip remind" type="button" data-act="measure"><b>${icon('tape', 'gi')}Measurements due</b><span>${days == null ? 'None logged yet' : 'Last logged ' + days + ' days ago'}, every ${every} days</span></button>`);
    }
  }
  const mn = minimumsToday();
  if (mn) chips.push(`<button class="chip" type="button" data-go="fitness"><span class="tag${mn.left.length ? '' : ' off0'}">${mn.left.length ? mn.left.length + ' left' : 'Done'}</span><b>${icon('tick', 'gi')}${mn.done} of ${mn.total} minimums met today</b><div class="bar"><i style="width:${Math.round(mn.done / mn.total * 100)}%"></i></div>${mn.left.length ? `<span class="mn-left">${esc(mn.left.join(', '))}</span>` : ''}</button>`);
  for (const g of [...S.goals].filter(g => g.active !== false).sort((a,b) => (a.order ?? 0) - (b.order ?? 0))) {
    const e = goalEval(g);
    const head = g.label || (g.metric === 'runsPerWeek' ? `${fmtV(+g.target, 0)} ${+g.target === 1 ? 'run' : 'runs'} per week` : g.metric === 'kmPerWeek' ? `${fmtV(+g.target, 1)} km per week` : `${e.info.label} ${fmtV(+g.target, e.info.dec)} ${e.info.unit}`);
    const by = g.deadline ? ' by ' + fmtDay(dayMs(g.deadline), {day:'numeric', month:'short', year:'numeric'}) : '';
    const urg = goalUrgency(g, e);
    chips.push(`<button class="chip${urg ? ' urg-' + urg.lvl : ''}" type="button" data-goal="${esc(g.id)}"><span class="tag${e.off ? ' off' : ''}">${esc(e.tag || '')}</span><b>${icon(goalIcon(g), 'gi')}${esc(head + by)}</b><div class="bar"><i style="width:${Math.round(e.prog*100)}%"></i></div><span>${esc(e.text)}</span>${urg ? `<span class="urg">${icon('warn', 'gi')}${esc(urg.text)}</span>` : ''}</button>`);
  }
  if (S.loaded.goals) chips.push(`<button class="chip" type="button" data-act="add-goal"><b>${icon('target', 'gi')}Add a goal</b><span>Weight, body fat, a measurement, runs or km per week</span></button>`);
  if (S.loaded.tasks && !bad && S.tasks.length) chips.unshift(`<div class="chip"><b>Tasks fine</b><span>${S.tasks.filter(t => !isPaused(t)).length} scheduled, none failed or missed</span></div>`);
  $('#strip').innerHTML = chips.join('') || '<div class="chip"><b>Loading</b><span>Connecting to your data</span></div>';
  document.title = (bad + newCount ? `(${bad + newCount}) ` : '') + 'Life dashboard';
}
$('#strip').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.task) location.hash = 'task-' + b.dataset.task;
  else if (b.dataset.go) location.hash = b.dataset.go;
  else if (b.dataset.goal) goalDialog(S.goals.find(g => g.id === b.dataset.goal));
  else if (b.dataset.act === 'add-goal') goalDialog(null);
  else if (b.dataset.act === 'weigh' || b.dataset.act === 'measure') {
    location.hash = 'overview'; $('#q-date').value = localISO(); fillQuick(true);
    if (b.dataset.act === 'measure') { $('#q-mdet').open = true; $('#q-meas input')?.focus(); } else $('#q-weight').focus();
  }
});

const minSlug = h => String(h).toLowerCase().replace(/[^a-z0-9]+/g, '-');
function minimumsToday(){
  const P = S.plan; if (!P || !Array.isArray(P.daily_minimums)) return null;
  const key = DKEYS[new Date().getDay()], list = P.daily_minimums.filter(m => !Array.isArray(m.days) || m.days.includes(key));
  if (!list.length) return null;
  const tk = S.ticks[localISO()] || {}, left = list.filter(m => !tk[minSlug(m.habit)]).map(m => m.habit);
  return {total: list.length, done: list.length - left.length, left};
}

/* ---------- tasks list ---------- */
function stBadge(st){
  if (st.s === 'ok') return '';
  if (st.s === 'off' && st.label === 'Paused') return `<span class="badge st ico" title="Paused" aria-label="Paused">${icon('pause', 'gi')}</span>`;
  if (st.s === 'warn') return `<span class="badge st ico" title="${esc(st.label)}" aria-label="${esc(st.label)}">${icon('warn', 'gi')}${st.label === 'Warning' ? '' : esc(st.label)}</span>`;
  return `<span class="badge st">${esc(st.label)}</span>`;
}
function renderTasks(){
  const el = $('#tasks');
  if (!S.loaded.tasks) { el.innerHTML = `<li class="empty">${S.loaded.failed ? 'Tasks unavailable without the database.' : 'Loading tasks'}</li>`; return; }
  if (!S.tasks.length) { el.innerHTML = '<li class="empty">No tasks registered yet.</li>'; return; }
  const now = Date.now();
  const lastAt = t => { const s = taskState(t, now); if (t.local) { const L = S.local[t.id]; return L?.date ? Date.parse(L.date + 'T12:00:00') : 0; } return s.last ? Date.parse(s.last.finishedAt || s.last.startedAt) || 0 : 0; };
  const stamp = new Map(S.tasks.map(t => [t.id, lastAt(t)]));
  el.innerHTML = [...S.tasks].sort((a, b) => (stamp.get(b.id) - stamp.get(a.id)) || ((a.order ?? 99) - (b.order ?? 99))).map(t => {
    const st = taskState(t, now), last = st.last;
    const lastTxt = last ? (t.local ? 'Report ' : 'Last ') + runWhen(last) : '';
    const nextTxt = st.next ? 'Next ' + fmtWhen(st.next) : '';
    const sum = t.local && st.s !== 'ok' ? localHint(t, st) : st.s === 'missed' ? `No report for the run due ${fmtWhen(st.prev)}.` : last ? (last.summary || last.title || '') : (t.note || 'No reports yet');
    const badge = (st.isNew ? '<span class="badge new">New</span>' : '') + stBadge(st);
    const ct = costText(t);
    return `<li class="trow"><a class="task s-${st.s}" href="#task-${esc(t.id)}"><span class="dot" aria-hidden="true"></span><span><span class="name">${esc(t.name)}</span><span class="where" title="${t.local ? 'Runs on your PC' : 'Runs in the Claude cloud'}" aria-label="${t.local ? 'Runs on your PC' : 'Runs in the Claude cloud'}">${icon(t.local ? 'pc' : 'cloud', 'gi')}</span>${badge}</span><span class="when">${esc(lastTxt)}${lastTxt && nextTxt ? '<br>' : ''}${esc(nextTxt)}</span><span class="sum">${esc(sum)}${ct ? `<span class="cost">${esc(ct)}</span>` : ''}</span></a>${t.local ? '' : `<button type="button" class="task-cog" data-ctl-open="${esc(t.id)}" aria-haspopup="true" aria-label="Run, pause or change the schedule of ${esc(t.name)}">${icon('cog', 'gi')}</button>`}</li>`;
  }).join('');
  const live = S.tasks.filter(t => t.activeSince || t.local).length;
  const wk = S.tasks.reduce((s, t) => s + (costOf(t)?.week || 0), 0);
  $('#tasks-note').textContent = [S.trigErr ? 'Scheduler not reachable, task state may be out of date' : '', live < S.tasks.length ? `${live} of ${S.tasks.length} reporting here` : '', wk ? `about ${usd(wk)} a week in total` : ''].filter(Boolean).join(', ');
}

/* ---------- task cost (config/costs, written by the coordinator from session usage) ---------- */
const usd = v => '$' + (v >= 10 ? v.toFixed(0) : v >= 1 ? v.toFixed(2) : v.toFixed(v >= 0.1 ? 2 : 3));
const fmtTok = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(Math.round(n));
function runsPerWeek(t){
  if (!t.cron || isPaused(t)) return 0;
  let n = 0, at = Date.now(); const end = at + 28 * DAY;
  for (let k = 0; k < 400; k++) { const nx = cronStep(t.cron, t.tz || TZ, at, 1); if (!nx || nx > end) break; n++; at = nx; }
  return n / 4;
}
function costOf(t){
  const c = S.costs?.tasks?.[t.id];
  if (!c || !(typeof c.avgUsd === 'number' && isFinite(c.avgUsd))) return null;
  return {...c, week: c.avgUsd * runsPerWeek(t)};
}
function costText(t){
  const c = costOf(t); if (!c) return '';
  return `≈ ${usd(c.avgUsd)} a run${c.week ? `, ${usd(c.week)} a week` : ''}`;
}


/* ---------- local tasks: no run records, the newest dated report is read from OneDrive ---------- */
S.local = {};
const localHint = (t, st) => { const L = S.local[t.id]; return !L ? st.label : L.error ? 'Could not read OneDrive. It may still be syncing, try again later.' : !L.date ? 'No report found yet, OneDrive may still be syncing.' : `Newest report is from ${L.date}. OneDrive may still be syncing.`; };
const stripEmoji = x => x.replace(/[\u{1F300}-\u{1FAFF}\u2600-\u27BF\uFE0F]/gu, '').replace(/\s+/g, ' ').trim();
let localBusy = false;
async function loadLocalTasks(){
  if (!S.mcp || localBusy) return; localBusy = true;
  for (const t of S.tasks.filter(x => x.local && typeof x.localFolder === 'string' && /^[\w .-]+(\/[\w .-]+)*$/.test(x.localFolder) && !x.localFolder.includes('..'))) {
    try {
      const base = 'file:///17DCB4DD624545F0/' + t.localFolder;
      const r = await S.mcp.callTool(MS, 'read_resource', {uri: base}, {cache: false});
      const list = (r.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
      const dates = [...list.matchAll(/(\d{4}-\d{2}-\d{2})\.md \(file/g)].map(m => m[1]).sort();
      const date = dates[dates.length - 1];
      if (!date) { S.local[t.id] = {date: null}; S.taskRuns[t.id] = []; continue; }
      const body = await readUri(base + '/' + date + '.md');
      const title = (/^# (.+)$/m.exec(body) || [])[1] || t.name;
      const head = stripEmoji((/^## (.+)$/m.exec(body) || [])[1] || '');
      S.local[t.id] = {date};
      S.taskRuns[t.id] = [{id: date, taskId: t.id, startedAt: date + 'T12:00:00', finishedAt: date + 'T12:00:00', dateOnly: true, status: 'ok', title: stripEmoji(title), summary: head, body, file: t.localFolder + '/' + date + '.md'}];
    } catch (e) { S.local[t.id] = {error: true}; }
  }
  localBusy = false; renderTasks(); renderStrip(); if (S.view === 'task') renderTaskDetail();
}

/* ---------- task controls: run now, pause/resume, change schedule (the viewer's own Claude Code Remote connection) ---------- */
let ctlMsg = {}, ctlArmed = null;
const CRON_TZ = 'Europe/Amsterdam';
const DOWS = [['Mon', 1], ['Tue', 2], ['Wed', 3], ['Thu', 4], ['Fri', 5], ['Sat', 6], ['Sun', 0]];
const DOW_FULL = {Mon: 'Monday', Tue: 'Tuesday', Wed: 'Wednesday', Thu: 'Thursday', Fri: 'Friday', Sat: 'Saturday', Sun: 'Sunday'};
const ord = n => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({1: 'st', 2: 'nd', 3: 'rd'})[n % 10] || 'th');
function cronModel(expr){
  const f = String(expr || '').trim().split(/\s+/); if (f.length !== 5) return null;
  const c = parseCron(expr); if (!c || c.min.length !== 1 || f[3] !== '*') return null;
  const times = c.hr.map(h => pad(h) + ':' + pad(c.min[0]));
  if (f[2] === '*' && f[4] === '*') return {kind: 'daily', times};
  const m = /^\*\/(\d+)$/.exec(f[2]);
  if (m && f[4] === '*') return {kind: 'every', n: +m[1], times};
  if (f[2] === '*') { const d = [...c.dow].filter(x => x < 7); return d.sort().join() === '1,2,3,4,5' ? {kind: 'weekdays', times} : {kind: 'days', days: d, times}; }
  return null;
}
function buildCron(m){
  const hrs = [...new Set(m.times.map(t => +t.slice(0, 2)))].sort((a, b) => a - b), min = +m.times[0].slice(3);
  const dom = m.kind === 'every' ? '*/' + m.n : '*';
  const dow = m.kind === 'weekdays' ? '1-5' : m.kind === 'days' ? [...m.days].sort().join(',') : '*';
  return `${min} ${hrs.join(',')} ${dom} * ${dow}`;
}
function scheduleLabel(m){
  const at = m.times.join(' and ');
  if (m.kind === 'daily') return 'Daily ' + at;
  if (m.kind === 'weekdays') return 'Mon-Fri ' + at;
  if (m.kind === 'every') return `Every ${m.n === 1 ? '' : ord(m.n) + ' '}day ${at}`.replace('Every day', 'Daily');
  const names = DOWS.filter(([, v]) => m.days.includes(v)).map(([n]) => n);
  return (names.length === 1 ? DOW_FULL[names[0]] : names.join(', ')) + ' ' + at;
}
function parseTimes(s){
  const out = [];
  for (const p of String(s).split(/[,; ]+/).filter(Boolean)) {
    const m = /^(\d{1,2})[:.](\d{2})$/.exec(p); if (!m || +m[1] > 23 || +m[2] > 59) return null;
    out.push(pad(+m[1]) + ':' + m[2]);
  }
  if (!out.length || out.length > 4) return null;
  if (new Set(out.map(t => t.slice(3))).size > 1) return {error: 'All times need the same minutes (for example 08:47 and 19:47).'};
  return out;
}
const ctlErr = e => {
  const c = e?.code || '', m = String(e?.message || '');
  if (c === 'not_in_manifest' || c === 'approval_required' || c === 'consent_required') return 'The page is not allowed to change scheduled tasks.';
  if (c === 'blocked_by_policy' || /cannot be changed|can't be changed|not allowed|refused/i.test(m)) return 'Claude does not allow changing this scheduled task from a page: ' + (m.slice(0, 160) || 'blocked');
  if (c === 'server_not_connected') return 'Claude Code is not connected in claude.ai Settings, Connectors.';
  return 'It did not work (' + (c || 'error') + (m ? ': ' + m.slice(0, 120) : '') + ').';
};
// Copy the scheduler's on/paused state and schedule into the stored tasks. Call only right after a fresh read.
function syncTasks(){
  if (!S.db || !S.tasks.length) return;
  S.unsynced = false;
  for (const t of S.tasks) {
    const live = t.triggerId && S.trig[t.triggerId]; if (!live) continue;
    const upd = {};
    if ((t.enabled !== false) !== live.enabled || t.paused === true) { upd.enabled = live.enabled; upd.paused = false; }
    const m = /^CRON_TZ=(\S+) (.+)$/.exec(live.cron || '');
    if (m && (m[2] !== t.cron || m[1] !== (t.tz || TZ))) { upd.cron = m[2]; upd.tz = m[1]; upd.scheduleText = cronModel(m[2]) ? scheduleLabel(cronModel(m[2])) : m[2]; }
    if (!Object.keys(upd).length) continue;
    if (live.enabled) upd.activeSince = new Date().toISOString();
    S.db.doc('tasks/' + t.id).update(upd).catch(() => {});
  }
}
let trigAt = 0, trigSeq = 0;
async function loadTriggers(){
  if (!S.mcp) return;
  trigAt = Date.now();
  const seq = ++trigSeq;
  try {
    const map = {}; let cursor = null;
    for (let i = 0; i < 4; i++) {
      const r = await S.mcp.callTool(RC, 'list_triggers', {limit: 100, ...(cursor ? {cursor} : {})}, {cache: false});
      const txt = (r.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
      const j = r.payload && typeof r.payload === 'object' ? r.payload : JSON.parse(txt);
      for (const x of (j.data || [])) map[x.id] = {enabled: x.enabled !== false && !x.ended_reason, cron: x.cron_expression, next: x.next_run_at};
      if (!j.has_more || !j.next_cursor) break; cursor = j.next_cursor;
    }
    if (seq !== trigSeq) return;   // a newer read is on its way
    S.trig = map; S.trigErr = false; S.unsynced = true; syncTasks(); renderTasks(); renderStrip(); if (S.view === 'task') renderTaskDetail();
    if (ctlOpenId) { const t = S.tasks.find(x => x.id === ctlOpenId); if (t) renderTaskCtl(t); }
  } catch { if (seq === trigSeq) { S.trigErr = true; renderTasks(); } /* the page still works from its own data */ }
}
let ctlOpenId = null, ctlTimer = null;
/* The cogwheel menu: opens at the pointer on hover (tap or Enter too) and closes when the pointer leaves. */
const ctlMenu = document.createElement('div');
ctlMenu.className = 'task-menu'; ctlMenu.hidden = true; ctlMenu.innerHTML = '<div id="td-ctl" class="task-ctl"></div>';
document.body.append(ctlMenu);
function openCtl(id, x, y){
  const t = S.tasks.find(v => v.id === id); if (!t) return;
  clearTimeout(ctlTimer);
  if (ctlOpenId === id && !ctlMenu.hidden) return;
  ctlOpenId = id; ctlArmed = null; delete ctlMsg[id];
  ctlMenu.hidden = false; renderTaskCtl(t);
  const w = ctlMenu.offsetWidth, h = ctlMenu.offsetHeight, vw = document.documentElement.clientWidth;
  ctlMenu.style.left = Math.max(8, Math.min(x - 14, vw - w - 8)) + 'px';
  ctlMenu.style.top = Math.max(8, Math.min(y - 10, innerHeight - h - 8)) + 'px';
}
function closeCtl(){ clearTimeout(ctlTimer); ctlMenu.hidden = true; ctlArmed = null; }
const laterCloseCtl = () => { clearTimeout(ctlTimer); ctlTimer = setTimeout(closeCtl, 250); };
document.addEventListener('pointerover', e => {
  if (e.pointerType !== 'mouse') return;
  const o = e.target.closest('[data-ctl-open]');
  if (o) openCtl(o.dataset.ctlOpen, e.clientX, e.clientY);
});
document.addEventListener('pointerout', e => {
  if (e.pointerType !== 'mouse' || ctlMenu.hidden) return;
  const inside = n => n?.closest?.('.task-menu, [data-ctl-open]');
  if (inside(e.target) && !inside(e.relatedTarget)) laterCloseCtl();
});
ctlMenu.addEventListener('pointerenter', () => clearTimeout(ctlTimer));
window.addEventListener('scroll', closeCtl, {passive: true});
window.addEventListener('hashchange', closeCtl);
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeCtl(); });
function renderTaskCtl(t){
  t = S.tasks.find(x => x.id === t.id) || t;
  const el = $('#td-ctl'); if (!el || ctlOpenId !== t.id) return;
  const can = !!S.mcp && !!S.db && !!t.triggerId, paused = isPaused(t), m = ctlMsg[t.id];
  el.innerHTML = `<button type="button" class="btn" data-ctl="run"${can ? '' : ' disabled'}>${ctlArmed === t.id ? 'Confirm: run now' : 'Run now'}</button><button type="button" class="btn" data-ctl="pause"${can ? '' : ' disabled'}>${paused ? 'Resume' : 'Pause'}</button><button type="button" class="btn" data-ctl="schedule"${can ? '' : ' disabled'}>Change schedule</button><span class="small ctl-msg ${m?.cls || 'muted'}" role="status">${esc(m?.text || (can && S.trigErr ? 'Could not read the scheduler. The state shown may be old.' : can ? '' : S.mcp ? 'This task has no scheduled-task id on the dashboard.' : 'Needs the Claude Code connector.'))}</span>`;
}
function setCtl(t, text, cls){ ctlMsg[t.id] = {text, cls}; renderTaskCtl(t); }
async function ctlRun(t, b){
  if (ctlArmed !== t.id) {
    ctlArmed = t.id; renderTaskCtl(t);
    setTimeout(() => { if (ctlArmed === t.id) { ctlArmed = null; renderTaskCtl(t); } }, 6000); return;
  }
  ctlArmed = null; setCtl(t, 'Starting', 'muted'); const bb = $('#td-ctl [data-ctl=run]'); if (bb) bb.disabled = true;
  try { await S.mcp.callTool(RC, 'fire_trigger', {trigger_id: t.triggerId}); setCtl(t, 'Started at ' + fmtTime(Date.now()), 'ok'); loadTriggers(); }
  catch (e) { setCtl(t, ctlErr(e), 'err'); }
}
async function ctlPause(t){
  const pause = !isPaused(t);
  setCtl(t, pause ? 'Pausing' : 'Resuming', 'muted');
  try {
    await S.mcp.callTool(RC, 'update_trigger', {trigger_id: t.triggerId, enabled: !pause});
    await S.db.doc('tasks/' + t.id).update(pause ? {enabled: false} : {enabled: true, activeSince: new Date().toISOString()});
    S.trig[t.triggerId] = {...(S.trig[t.triggerId] || {}), enabled: !pause};
    setCtl(t, pause ? 'Paused' : 'Resumed', 'ok');
    loadTriggers();
  } catch (e) { setCtl(t, ctlErr(e), 'err'); }
}
function scheduleDialog(t){
  const cur = cronModel(t.cron) || {kind: 'daily', times: ['08:00']};
  const odd = !cronModel(t.cron);
  openDialog(`<h2 id="dlg-h">Schedule: ${esc(t.name)}</h2>
    <p class="small muted">Times are Amsterdam time. Now: ${esc(t.scheduleText || t.cron || 'not set')}.${odd ? ' This schedule has a shape the editor does not know; saving replaces it.' : ''}</p>
    <label>Repeat<select id="sc-kind"><option value="daily">Every day</option><option value="weekdays">Weekdays (Mon-Fri)</option><option value="days">On chosen days</option><option value="every">Every N days (restarts each month)</option></select></label>
    <div id="sc-days" class="sc-days" style="margin-top:10px">${DOWS.map(([n, v]) => `<label class="sc-day"><input type="checkbox" value="${v}"${(cur.days || []).includes(v) ? ' checked' : ''}>${n}</label>`).join('')}</div>
    <label id="sc-n-wrap" style="margin-top:10px">Every how many days<input id="sc-n" type="number" min="2" max="28" step="1" value="${esc(cur.n || 3)}"></label>
    <label style="margin-top:10px">Time (24h; two times like 08:47, 19:47)<input id="sc-times" type="text" inputmode="numeric" value="${esc(cur.times.join(', '))}" autocomplete="off"></label>
    <p class="small" id="sc-prev" style="margin:10px 0 0"></p>
    <div class="actions"><button class="btn primary" type="button" id="sc-save">Save schedule</button><button class="btn" type="button" id="sc-cancel">Cancel</button><span class="msg" id="sc-msg" role="status"></span></div>`, d => {
    const kind = d.querySelector('#sc-kind'); kind.value = odd ? 'daily' : cur.kind;
    const read = () => {
      const times = parseTimes(d.querySelector('#sc-times').value);
      if (!times) return {error: 'Enter a time like 08:47.'}; if (times.error) return times;
      const m = {kind: kind.value, times};
      if (m.kind === 'days') { m.days = [...d.querySelectorAll('#sc-days input:checked')].map(i => +i.value); if (!m.days.length) return {error: 'Pick at least one day.'}; }
      if (m.kind === 'every') { m.n = Math.round(Number(d.querySelector('#sc-n').value)); if (!(m.n >= 2 && m.n <= 28)) return {error: 'Use 2 to 28 days.'}; }
      return m;
    };
    const sync = () => {
      d.querySelector('#sc-days').hidden = kind.value !== 'days'; d.querySelector('#sc-n-wrap').hidden = kind.value !== 'every';
      const m = read(), p = d.querySelector('#sc-prev');
      if (m.error) { p.textContent = m.error; p.className = 'small err'; return; }
      const cr = buildCron(m), runs = []; let at = Date.now();
      for (let i = 0; i < 3; i++) { const n = cronStep(cr, CRON_TZ, at, 1); if (!n) break; runs.push(fmtWhen(n)); at = n; }
      p.className = 'small'; p.textContent = scheduleLabel(m) + '. Next: ' + (runs.join(', ') || 'none') + '.';
    };
    d.addEventListener('input', sync); d.addEventListener('change', sync); sync();
    d.querySelector('#sc-cancel').addEventListener('click', () => closeDialog());
    d.querySelector('#sc-save').addEventListener('click', async () => {
      const m = read(), msg = d.querySelector('#sc-msg'); if (m.error) { msg.className = 'msg err'; msg.textContent = m.error; return; }
      const cr = buildCron(m); msg.className = 'msg'; msg.textContent = 'Saving'; d.querySelector('#sc-save').disabled = true;
      try {
        await S.mcp.callTool(RC, 'update_trigger', {trigger_id: t.triggerId, cron_expression: `CRON_TZ=${CRON_TZ} ${cr}`});
        await S.db.doc('tasks/' + t.id).update({cron: cr, tz: CRON_TZ, scheduleText: scheduleLabel(m), activeSince: new Date().toISOString()});
        closeDialog(); loadTriggers();
      } catch (e) { d.querySelector('#sc-save').disabled = false; msg.className = 'msg err'; msg.textContent = ctlErr(e); }
    });
  });
}
document.addEventListener('click', e => {
  const o = e.target.closest('[data-ctl-open]');
  if (o) { const r = o.getBoundingClientRect(); openCtl(o.dataset.ctlOpen, e.clientX || r.left, e.clientY || r.top); return; }
  if (!e.target.closest('.task-menu')) { closeCtl(); return; }
  const b = e.target.closest('#td-ctl button[data-ctl]'); if (!b || b.disabled) return;
  const t = S.tasks.find(x => x.id === ctlOpenId); if (!t) return;
  if (b.dataset.ctl === 'run') ctlRun(t, b); else if (b.dataset.ctl === 'pause') ctlPause(t); else { closeCtl(); scheduleDialog(t); }
});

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
    html = run ? '<p style="color:var(--mute)">' + (run.status === 'nothing_new' ? 'Nothing new in this run.' : 'This run saved no full report.') + '</p>' : '';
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
/* ---------- to-do items (run.items) with Done ---------- */
/* A run may list action items: [{id, title, action?, url?, due?}]. Done state lives in db done/<taskId>--<itemId>,
   which the task reads on its next run to leave those items out. */
const itemKey = (taskId, id) => taskId + '--' + String(id).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 100);
function runItems(run){
  return (Array.isArray(run?.items) ? run.items : []).filter(x => x && typeof x.id === 'string' && x.id && typeof x.title === 'string').slice(0, 30);
}
const dueText = d => /^\d{4}-\d{2}-\d{2}$/.test(d || '') ? 'due ' + fmtDay(dayMs(d), {weekday: 'short', day: 'numeric', month: 'short'}) : '';
function renderTodo(t){
  const el = $('#td-todo'); if (!el) return;
  const last = runsFor(t.id)[0], items = runItems(last);
  if (!items.length) { el.innerHTML = ''; el.hidden = true; return; }
  el.hidden = false;
  const open = items.filter(x => !S.done[itemKey(t.id, x.id)]), done = items.filter(x => S.done[itemKey(t.id, x.id)]);
  const li = (x, isDone) => `<li class="${isDone ? 'is-done' : ''}"><div class="tx"><b>${esc(x.title)}</b>${x.action ? `<div class="small">${esc(x.action)}</div>` : ''}<div class="small muted">${[dueText(x.due) && esc(dueText(x.due)), isHttps(x.url) ? `<a href="${esc(x.url)}" target="_blank" rel="noopener noreferrer">Open</a>` : ''].filter(Boolean).join(' · ')}</div></div><button type="button" class="btn ${isDone ? '' : 'primary'}" data-item="${esc(x.id)}" data-done="${isDone ? '1' : ''}">${isDone ? 'Undo' : 'Got it'}</button></li>`;
  el.innerHTML = `<div class="sec-h"><h3>To do</h3><span class="small muted">From ${esc(fmtWhen(Date.parse(last.startedAt)))}. Items you mark Got it are left out of the next report.</span></div>`
    + (open.length ? `<ul class="todo">${open.map(x => li(x, false)).join('')}</ul>` : '<div class="empty">Nothing left to do.</div>')
    + (done.length ? `<details class="todo-done"><summary class="small muted">Got it (${done.length})</summary><ul class="todo">${done.map(x => li(x, true)).join('')}</ul></details>` : '');
}
async function setDone(taskId, item, on){
  if (!S.db) return;
  const key = itemKey(taskId, item.id), prev = S.done[key];
  if (on) S.done[key] = {taskId, itemId: item.id, title: item.title, doneAt: new Date().toISOString()}; else delete S.done[key];
  renderView(); renderBell();
  try {
    if (on) await S.db.doc('done/' + key).set({...S.done[key]}); else await S.db.doc('done/' + key).delete();
  } catch {
    if (prev) S.done[key] = prev; else delete S.done[key];
    renderView(); renderBell();
    banner('Could not save that change. Try again.');
  }
}
function itemClick(e){
  const b = e.target.closest('button[data-item]'); if (!b) return;
  e.stopPropagation();
  const taskId = b.dataset.task || S.taskId, item = runItems(runsFor(taskId)[0]).find(x => x.id === b.dataset.item);
  if (item) setDone(taskId, item, !b.dataset.done);
}
$('#td-todo').addEventListener('click', itemClick);

function renderTaskDetail(){
  const t = S.tasks.find(x => x.id === S.taskId);
  if (!t) { $('#td-title').textContent = S.loaded.tasks ? 'Task not found' : 'Loading'; $('#td-runs').innerHTML = ''; $('#td-todo').hidden = true; return; }
  const st = taskState(t);
  $('#td-title').textContent = t.name;
  renderTodo(t);
  $('#td-sched').innerHTML = esc([t.scheduleText, st.next ? 'next ' + fmtWhen(st.next) : '', costText(t) ? costText(t) + (S.costs?.updatedAt ? ' (from ' + (costOf(t).runs || '?') + ' runs, updated ' + fmtWhen(Date.parse(S.costs.updatedAt)) + ')' : '') : ''].filter(Boolean).join(', ')) + (t.page && isHttps(t.page.url) && !(String(st.runs[0]?.body || '').length > 1500) ? ` · <a href="${esc(t.page.url)}" target="_blank" rel="noopener noreferrer">${esc(t.page.label || 'Open page')}</a>` : '');
  renderNewsSel();
  let runs = st.runs;
  if (S.newsTab && NEWS[t.id]) {
    loadNewsArchive(t.id);
    const have = new Set(runs.map(r => localISO(new Date(Date.parse(r.startedAt)))));
    const extra = (S.newsArch[t.id] || []).filter(a => !have.has(a.date)).map(a => ({id: 'od-' + a.name, taskId: t.id, status: 'ok', startedAt: a.date + 'T12:00:00', finishedAt: a.date + 'T12:00:00', dateOnly: true, title: t.name + ', ' + fmtDay(dayMs(a.date), {day: 'numeric', month: 'long'}), summary: 'Saved report from OneDrive', odUri: a.uri, file: 'Claude Reports/' + NEWS[t.id].dir + '/' + a.name}));
    runs = [...runs, ...extra].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  }
  if (!runs.find(r => r.id === S.runId)) S.runId = runs[0]?.id || null;
  $('#td-runs').innerHTML = runs.length ? runs.map(r => {
    const cls = r.status === 'error' ? 's-error' : r.status === 'warning' ? 's-warn' : r.status === 'nothing_new' ? 's-wait' : 's-ok';
    return `<li><button type="button" data-run="${esc(r.id)}" aria-current="${r.id === S.runId}"><span class="dot ${cls}"></span><span class="t">${esc(runWhen(r))}</span><span class="s">${esc(r.summary || r.title || STATUS_LABEL[r.status] || '')}</span></button></li>`;
  }).join('') : `<li class="empty">${esc(t.note || 'No runs reported yet.')}</li>`;
  let run = runs.find(r => r.id === S.runId);
  if (run?.odUri && !run.body) { loadOdBody(run.odUri); const b = S.odBody[run.odUri]; run = {...run, body: b === '__error__' ? 'The saved report could not be read from OneDrive.' : b || 'Loading the report from OneDrive.'}; }
  $('#tr-title').textContent = run ? (run.title || t.name) : '';
  if (run) {
    const s = Date.parse(run.startedAt), f = Date.parse(run.finishedAt);
    const meta = [`<span>${esc(STATUS_LABEL[run.status] || run.status || '')}</span>`, `<span>${esc(run.dateOnly ? runWhen(run) : fmtWhen(s))}</span>`];
    if (f && s && !run.dateOnly) meta.push(`<span>took ${Math.max(1, Math.round((f - s) / 6e4))} min</span>`);
    if (run.file) meta.push(`<span>OneDrive: ${esc(run.file)}</span>`);
    const fullBody = String(run.body || '').length > 1500;
    for (const l of (Array.isArray(run.links) ? run.links : [])) if (isHttps(l?.url) && !(fullBody && /claude\.ai\/artifact\//.test(l.url))) meta.push(`<a href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${esc(l.label || 'Link')}</a>`);
    $('#tr-meta').innerHTML = meta.join('');
    renderReport(run);
    const end = run.finishedAt || run.startedAt;
    if (runs[0] && run.id === runs[0].id && (!seen[t.id] || seen[t.id] < end)) { markSeen({[t.id]: end}); renderTasks(); renderStrip(); }
  } else { $('#tr-meta').innerHTML = ''; renderReport(null); }
}
$('#td-runs').addEventListener('click', e => { const b = e.target.closest('button[data-run]'); if (!b) return; S.runId = b.dataset.run; renderTaskDetail(); });

/* ---------- quick entry ---------- */
let dirty = false, prefilledFrom = null;
function buildMeasInputs(){
  const cur = [...document.querySelectorAll('#q-meas input')].map(i => i.dataset.k).join(',');
  if (cur === S.cfg.measurements.map(m => m.key).join(',')) return;
  $('#q-meas').innerHTML = S.cfg.measurements.map(m => `<label>${esc(m.label)}<input type="number" step="0.1" min="5" max="250" inputmode="decimal" data-k="${esc(m.key)}"></label>`).join('');
}
function fillQuick(force){
  if (dirty && !force) { quickState(); return; }
  buildMeasInputs();
  const date = $('#q-date').value || localISO();
  const found = S.health.find(x => x.date === date), h = found || {};
  /* A day with no entry starts from the latest earlier values (per field, measurements are not taken daily); the note stays empty. */
  const prev = {m: {}}; prefilledFrom = null;
  if (!found) {
    for (const x of [...S.health].filter(x => x.date < date).sort((a, b) => b.date.localeCompare(a.date))) {
      if (prev.weight == null && typeof x.weight === 'number') { prev.weight = x.weight; prefilledFrom = prefilledFrom || x.date; }
      if (prev.bodyFat == null && typeof x.bodyFat === 'number') { prev.bodyFat = x.bodyFat; prefilledFrom = prefilledFrom || x.date; }
      for (const [k, v] of Object.entries(x.m || {})) if (!(k in prev.m) && typeof v === 'number') { prev.m[k] = v; prefilledFrom = prefilledFrom || x.date; }
    }
  }
  if (!found) { if (prev.weight != null) prev.weight = r1(prev.weight); if (prev.bodyFat != null) prev.bodyFat = r1(prev.bodyFat); for (const k of Object.keys(prev.m)) prev.m[k] = r1(prev.m[k]); }
  const src = found ? h : prev;
  $('#q-weight').value = src.weight ?? ''; $('#q-fat').value = src.bodyFat ?? ''; $('#q-note').value = h.note ?? '';
  for (const i of document.querySelectorAll('#q-meas input')) i.value = src.m?.[i.dataset.k] ?? '';
  dirty = false;
  quickState();
}
/* Save shows "Saved" (disabled) while the form matches what is stored for that date. */
let qErr = false;
const r1 = v => Math.round(v * 10) / 10;
function quickVals(){
  const num = v => { if (v === '') return null; const n = Number(v); return isFinite(n) ? r1(n) : null; };
  const m = {};
  for (const i of document.querySelectorAll('#q-meas input')) { const v = num(i.value); if (v != null) m[i.dataset.k] = v; }
  return {w: num($('#q-weight').value), f: num($('#q-fat').value), n: $('#q-note').value.trim(), m};
}
function storedVals(h){
  const m = {};
  for (const x of S.cfg.measurements) { const v = h?.m?.[x.key]; if (typeof v === 'number' && isFinite(v)) m[x.key] = r1(v); }
  return {w: typeof h?.weight === 'number' ? r1(h.weight) : null, f: typeof h?.bodyFat === 'number' ? r1(h.bodyFat) : null, n: (h?.note || '').trim(), m};
}
const valSig = v => JSON.stringify([v.w, v.f, v.n, Object.keys(v.m).sort().map(k => [k, v.m[k]])]);
function quickState(){
  const btn = $('#q-save'), msg = $('#q-msg');
  const h = S.health.find(x => x.date === $('#q-date').value);
  const cur = quickVals();
  const empty = cur.w == null && cur.f == null && !cur.n && !Object.keys(cur.m).length;
  const same = h ? valSig(cur) === valSig(storedVals(h)) : empty;
  const saved = !!h && same;
  btn.textContent = saved ? 'Saved' : 'Save';
  btn.classList.toggle('saved', saved); btn.classList.toggle('primary', !saved);
  btn.disabled = same;
  if (qErr) return;
  msg.className = 'msg';
  const at = h?.updatedAt && Date.parse(h.updatedAt);
  msg.textContent = !h && prefilledFrom && !empty ? 'Filled in from your last entries (latest ' + fmtDay(dayMs(prefilledFrom)) + '). Change what differs, then Save.' : at ? 'Last saved ' + fmtDay(at) + ', ' + fmtTime(at) + (same ? '' : '. Unsaved changes') : (empty ? '' : 'Not saved yet');
}
$('#q-date').value = localISO();
$('#q-date').addEventListener('change', () => { dirty = false; fillQuick(true); });
$('#f-quick').addEventListener('input', e => { if (e.target.id !== 'q-date') dirty = true; qErr = false; quickState(); });
$('#f-quick').addEventListener('submit', async e => {
  e.preventDefault();
  const msg = $('#q-msg'); msg.className = 'msg'; qErr = true;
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
  msg.textContent = 'Saving'; $('#q-save').disabled = true;
  try {
    await S.db.doc('health/' + date).set(data); dirty = false; qErr = false;
    const i = S.health.findIndex(x => x.date === date); if (i >= 0) S.health[i] = data; else S.health.push(data);
    quickState();
  }
  catch (err) { $('#q-save').disabled = false; msg.className = 'msg err'; msg.textContent = 'Could not save: ' + (err?.code === 'quota_exceeded' ? 'database full' : (err?.message || err?.code || 'error')); }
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
    for (const v of tk.list) s += `<line x1="${m.l}" x2="${W - m.r}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--grid)"/><text x="${m.l - 8}" y="${Y(v) + 4}" text-anchor="end" font-size="12" fill="var(--mute)">${esc(o.fmtTick ? o.fmtTick(v) : fmtV(v, Number.isInteger(tk.step) ? 0 : 1))}</text>`;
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
    for (const v of tk.list) s += `<line x1="${m.l}" x2="${W - m.r}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--grid)"/><text x="${m.l - 8}" y="${Y(v) + 4}" text-anchor="end" font-size="12" fill="var(--mute)">${esc(fmtV(v, Number.isInteger(tk.step) ? 0 : 1))}</text>`;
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
  if (S.hEdit) { renderHEdit(false); return; }
  $('#h-hint').textContent = 'Every entry you saved. Use ' + (document.documentElement.dataset.skin === 'classic' ? 'the cogwheel' : 'the Edit menu') + ' to add past days or correct values.';
  $('#h-edit-btn').hidden = false;
  const rows = sortedHealth().reverse();
  const mk = S.cfg.measurements.filter(m => rows.some(r => r.m?.[m.key] != null));
  $('#h-table').innerHTML = rows.length ? `<div class="scroll"><table class="stack"><thead><tr><th>Date</th><th class="n">Weight</th><th class="n">Body fat</th>${mk.map(m => `<th class="n">${esc(m.label)}</th>`).join('')}<th>Note</th><th></th></tr></thead><tbody>${rows.slice(0, 400).map(r => `<tr><td>${esc(fmtDay(dayMs(r.date), {weekday:'short', day:'numeric', month:'short', year:'numeric'}))}</td><td class="n">${r.weight != null ? esc(fmtV(r.weight)) + ' kg' : ''}</td><td class="n">${r.bodyFat != null ? esc(fmtV(r.bodyFat)) + ' %' : ''}</td>${mk.map(m => `<td class="n">${r.m?.[m.key] != null ? esc(fmtV(r.m[m.key])) : ''}</td>`).join('')}<td>${esc(r.note || '')}</td><td><button class="btn" type="button" data-edit="${esc(r.date)}">Edit</button> <button class="btn danger" type="button" data-del="${esc(r.date)}">Delete</button></td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">No entries yet.</div>';
}
/* History editor: every saved day as editable cells, plus adding any past day. Changes are saved together. */
S.hEdit = false;
let hDraft = new Map(), hDel = new Set(), hExtra = [], hMsg = null;
const H_LIMITS = {weight: [20, 300], bodyFat: [2, 70], m: [5, 250]};
const hFields = () => [{f: 'weight', label: 'Weight (kg)'}, {f: 'bodyFat', label: 'Body fat (%)'}, ...S.cfg.measurements.map(m => ({f: 'm:' + m.key, label: m.label + ' (cm)'})), {f: 'note', label: 'Note'}];
function hStored(date, f){
  const r = S.health.find(x => x.date === date); if (!r) return '';
  const v = f === 'note' ? r.note : f.startsWith('m:') ? r.m?.[f.slice(2)] : r[f];
  return v == null ? '' : String(v);
}
function hVal(date, f){ const d = hDraft.get(date); return d && f in d ? d[f] : hStored(date, f); }
function hBad(f, v){
  if (f === 'note' || v === '') return false;
  const n = Number(v), [lo, hi] = f.startsWith('m:') ? H_LIMITS.m : H_LIMITS[f];
  return !isFinite(n) || n < lo || n > hi;
}
function hBadCount(){ let n = 0; for (const o of hDraft.values()) for (const [f, v] of Object.entries(o)) if (hBad(f, v)) n++; return n; }
function hChanged(){ const s = new Set(hDel); for (const [d, o] of hDraft) for (const f of Object.keys(o)) if (o[f] !== hStored(d, f)) s.add(d); return s; }
function hBarHtml(){
  const n = hChanged().size, bad = hBadCount();
  return `<div class="h-bar" role="status"><span>${n ? `<b>${n} ${n === 1 ? 'day' : 'days'} changed</b>` : 'No changes yet'}</span>${bad ? `<span class="err">${bad} ${bad === 1 ? 'value is' : 'values are'} out of range</span>` : ''}${hMsg ? `<span class="${hMsg.cls || ''}">${esc(hMsg.text)}</span>` : ''}<span class="pb-btns"><button type="button" class="btn" id="h-cancel">${n ? 'Discard' : 'Close'}</button><button type="button" class="btn primary" id="h-save"${n && !bad ? '' : ' disabled'}>Save changes</button></span></div>`;
}
function renderHEdit(force){
  const el = $('#h-table');
  if (!force && el.querySelector('.h-ed')) { const b = el.querySelector('#h-bar-host'); if (b) b.innerHTML = hBarHtml(); return; }
  $('#h-hint').textContent = 'Change any value; clear a value to remove it. Add a past day with the date picker. Nothing is saved until you press Save changes.';
  $('#h-edit-btn').hidden = true;
  const fs = hFields();
  const dates = [...new Set([...hExtra, ...S.health.map(h => h.date)])].sort().reverse();
  const cell = (date, f) => { const v = hVal(date, f), chg = v !== hStored(date, f); return `<td><input class="${f === 'note' ? 'note' : ''}${chg ? ' chg' : ''}${hBad(f, v) ? ' bad' : ''}" ${f === 'note' ? 'type="text" maxlength="200"' : 'type="text" inputmode="decimal"'} data-date="${esc(date)}" data-f="${esc(f)}" value="${esc(v)}" aria-label="${esc(fs.find(x => x.f === f).label)}, ${esc(date)}"></td>`; };
  el.innerHTML = `<div class="scroll"><table class="h-ed"><thead><tr><th>Date</th>${fs.map(x => `<th class="${x.f === 'note' ? '' : 'n'}">${esc(x.label)}</th>`).join('')}<th></th></tr></thead><tbody>
    <tr class="add"><td><input type="date" id="h-new-date" max="${localISO()}" aria-label="Date to add"></td><td colspan="${fs.length}"><button type="button" class="btn" id="h-add">Add this day</button> <span class="small muted" id="h-add-msg">Pick a past date, then fill in its values in the new row.</span></td><td></td></tr>
    ${dates.map(d => `<tr data-date="${esc(d)}" class="${hDel.has(d) ? 'del' : ''}"><td style="white-space:nowrap">${esc(fmtDay(dayMs(d), {weekday:'short', day:'numeric', month:'short', year:'numeric'}))}${S.health.some(h => h.date === d) ? '' : ' <span class="small muted">(new)</span>'}</td>${fs.map(x => cell(d, x.f)).join('')}<td>${S.health.some(h => h.date === d) ? `<button type="button" class="btn ${hDel.has(d) ? '' : 'danger'}" data-hdel="${esc(d)}">${hDel.has(d) ? 'Keep' : 'Delete'}</button>` : ''}</td></tr>`).join('')}
  </tbody></table></div><div id="h-bar-host">${hBarHtml()}</div>`;
}
function hOpen(){ S.hEdit = true; hMsg = null; renderHEdit(true); $('#h-hist').scrollIntoView({block: 'start'}); }
function hClose(){ S.hEdit = false; hDraft = new Map(); hDel = new Set(); hExtra = []; hMsg = null; renderHealth(); }
document.addEventListener('click', e => { if (e.target.closest('[data-hedit]')) hOpen(); });
$('#h-table').addEventListener('input', e => {
  const i = e.target.closest('input[data-date]'); if (!i) return;
  const d = i.dataset.date, f = i.dataset.f, v = i.value.trim().replace(',', '.');
  const o = hDraft.get(d) || {}; o[f] = f === 'note' ? i.value.trim() : v; hDraft.set(d, o);
  i.classList.toggle('chg', o[f] !== hStored(d, f)); i.classList.toggle('bad', hBad(f, o[f]));
  hMsg = null; $('#h-bar-host').innerHTML = hBarHtml();
});
async function hSave(){
  if (!S.db) return;
  const changed = [...hChanged()];
  if (hBadCount()) return;
  hMsg = {text: 'Saving'}; $('#h-bar-host').innerHTML = hBarHtml();
  const known = new Set(S.cfg.measurements.map(x => x.key)), now = new Date().toISOString();
  let saved = 0, removed = 0; const failed = [];
  for (const d of changed) {
    try {
      if (hDel.has(d)) { await S.db.doc('health/' + d).delete(); removed++; continue; }
      const old = S.health.find(x => x.date === d), val = f => hVal(d, f), num = v => Math.round(Number(v) * 10) / 10;
      const data = {date: d, updatedAt: now};
      if (val('weight') !== '') data.weight = num(val('weight'));
      if (val('bodyFat') !== '') data.bodyFat = num(val('bodyFat'));
      if (val('note')) data.note = val('note');
      const m = {};
      for (const [k, v] of Object.entries(old?.m || {})) if (!known.has(k)) m[k] = v;
      for (const k of known) if (val('m:' + k) !== '') m[k] = num(val('m:' + k));
      if (Object.keys(m).length) data.m = m;
      if (Object.keys(data).length <= 2) { if (old) { await S.db.doc('health/' + d).delete(); removed++; } continue; }
      await S.db.doc('health/' + d).set(data); saved++;
      const ix = S.health.findIndex(x => x.date === d); if (ix >= 0) S.health[ix] = data; else S.health.push(data);
    } catch { failed.push(d); }
  }
  if (failed.length) {
    for (const d of [...hDraft.keys()]) if (!failed.includes(d)) hDraft.delete(d);
    hDel = new Set([...hDel].filter(d => failed.includes(d)));
    hMsg = {cls: 'err', text: `Could not save ${failed.length} ${failed.length === 1 ? 'day' : 'days'}; they are still marked. Try again.`};
    renderHEdit(true); return;
  }
  S.health = S.health.filter(h => !hDel.has(h.date));
  hClose(); fillQuick(false); renderStats(); renderStrip();
  const t = $('#h-hint'); if (t) t.textContent = `Saved: ${saved} ${saved === 1 ? 'day' : 'days'} updated${removed ? `, ${removed} removed` : ''}.`;
}
$('#h-table').addEventListener('click', e => {
  if (e.target.closest('#h-save')) { hSave(); return; }
  if (e.target.closest('#h-cancel')) { hClose(); return; }
  const del = e.target.closest('[data-hdel]');
  if (del) { const d = del.dataset.hdel; if (hDel.has(d)) hDel.delete(d); else hDel.add(d); renderHEdit(true); return; }
  if (e.target.closest('#h-add')) {
    const d = $('#h-new-date').value, msg = $('#h-add-msg');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) { msg.textContent = 'Pick a date first.'; return; }
    if (d > localISO()) { msg.textContent = 'That date is in the future.'; return; }
    if (!S.health.some(h => h.date === d) && !hExtra.includes(d)) hExtra.push(d);
    renderHEdit(true);
    const first = document.querySelector(`#h-table tr[data-date="${CSS.escape(d)}"] input`); if (first) { first.focus(); first.closest('tr').scrollIntoView({block: 'center'}); }
  }
});
$('#ranges').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; S.range = +b.dataset.r; store.set('ld.range', S.range); renderHealth(); });
$('#h-table').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.edit) { $('#q-date').value = b.dataset.edit; fillQuick(true); location.hash = 'overview'; $('#q-weight').focus(); return; }
  if (b.dataset.del) {
    if (b.dataset.armed !== '1') { b.dataset.armed = '1'; b.textContent = 'Confirm delete'; setTimeout(() => { if (b.isConnected) { b.dataset.armed = ''; b.textContent = 'Delete'; } }, 4000); return; }
    try { await S.db.doc('health/' + b.dataset.del).delete(); } catch (err) { b.textContent = 'Failed'; }
  }
});

/* ---------- activity (Garmin) section in the health view ---------- */
function fmtPace(sec){ if (!sec || !isFinite(sec)) return '–'; let m = Math.floor(sec / 60), s = Math.round(sec % 60); if (s === 60) { m++; s = 0; } return `${m}:${pad(s)}`; }
function lastRead(key){ const c = S.src[key] || {}; return [c.readAt ? 'Last refreshed ' + fmtWhen(Date.parse(c.readAt)) : '', c.err || ''].filter(Boolean).join(', '); }
function srcLine(key, label){
  const c = S.src[key] || {};
  const when = c.readAt ? 'read ' + fmtWhen(Date.parse(c.readAt)) : '';
  return [label, when, c.err ? c.err : ''].filter(Boolean).join(', ');
}
function renderActivity(){
  const el = $('#g-body');
  for (const c of el.querySelectorAll('.chart')) if (c._ro) c._ro.disconnect();
  $('#g-src').textContent = srcLine('cardio', 'From OneDrive health/logs');
  const syncBtn = $('#g-sync'); syncBtn.hidden = !S.garminTrigger || !S.mcp;
  if (!S.loaded.garmin) { el.innerHTML = '<div class="empty">Loading</div>'; return; }
  if (!S.acts.length && !S.days.length) {
    el.innerHTML = `<div class="empty">No Garmin data loaded yet. ${S.src.cardio?.err ? 'Reason: ' + esc(S.src.cardio.err) + '.' : 'The page reads it from your OneDrive health folder through the Microsoft 365 connector.'}</div>`;
    return;
  }
  const wk = weekly(16), runs = S.acts.filter(isRun), days = S.days;
  const thisW = wk[wk.length - 1], prev8 = wk.slice(-9, -1);
  const avgN = prev8.reduce((s, w) => s + w.n, 0) / (prev8.length || 1), avgKm = prev8.reduce((s, w) => s + w.km, 0) / (prev8.length || 1);
  const r30 = runs.filter(r => dayMs(r.date) > Date.now() - 30*DAY && r.pace);
  const p30 = r30.length ? r30.reduce((s, r) => s + r.pace, 0) / r30.length : null;
  const hr = days.filter(d => typeof d.restingHr === 'number');
  const hr7 = hr.filter(d => dayMs(d.date) > Date.now() - 7*DAY), hrAvg = hr7.length ? hr7.reduce((s, d) => s + d.restingHr, 0) / hr7.length : null;
  const st = days.filter(d => typeof d.steps === 'number' && d.steps > 0 && dayMs(d.date) > Date.now() - 7*DAY), stAvg = st.length ? st.reduce((s, d) => s + d.steps, 0) / st.length : null;
  const tile = (l, v, u, d) => `<div class="card stat"><div class="small muted">${esc(l)}</div><div class="v num">${esc(v)} <small>${esc(u)}</small></div><div class="d">${esc(d)}</div></div>`;
  const lastRun = runs[runs.length - 1];
  el.innerHTML = `<div class="stats" style="grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr))">
    ${tile('Runs this week', thisW.n, thisW.n === 1 ? 'run' : 'runs', `${fmtV(thisW.km)} km. Last 8 weeks: ${fmtV(avgN)} runs, ${fmtV(avgKm)} km a week`)}
    ${tile('Average pace', fmtPace(p30), 'min/km', r30.length ? `${r30.length} ${r30.length === 1 ? 'run' : 'runs'} in the last 30 days` : 'no runs in the last 30 days')}
    ${tile('Last run', lastRun ? fmtV(lastRun.km, 1) : '–', 'km', lastRun ? `${fmtDay(dayMs(lastRun.date), {weekday:'short', day:'numeric', month:'short'})}, ${fmtPace(lastRun.pace)} min/km${lastRun.hr ? ', HR ' + fmtV(lastRun.hr, 0) : ''}` : '')}
    ${tile('Resting heart rate', hrAvg ? fmtV(hrAvg, 0) : '–', 'bpm', '7-day average, reads high (see note)')}
    ${tile('Steps', stAvg ? Math.round(stAvg).toLocaleString('en-GB') : '–', 'a day', '7-day average from the watch')}
  </div>
  <p class="small muted" style="margin:10px 0 0">The watch is worn for activities and on work days only, so steps are undercounted by roughly 2,000 a day, daytime resting heart rate reads high and sleep is mostly missing.</p>
  <div class="cols2" style="margin-top:28px">
    <div><div class="sec-h"><h3>Running distance per week</h3></div><div class="chart" id="c-wk"></div></div>
    <div><div class="sec-h"><h3>Pace per run</h3><span class="small muted">min/km, lower is faster</span></div><div class="chart" id="c-pace"></div></div>
  </div>
  <div class="cols2" style="margin-top:28px">
    <div><div class="sec-h"><h3>Resting heart rate</h3></div><div class="chart" id="c-hr"></div></div>
    <div><div class="sec-h"><h3>Recent activities</h3></div>
    <div class="scroll"><table class="stack"><thead><tr><th>Date</th><th>Activity</th><th class="n">Distance</th><th class="n">Time</th><th class="n">Pace or speed</th><th class="n">Avg HR</th></tr></thead><tbody>${S.acts.slice(-12).reverse().map(a => `<tr><td>${esc(fmtDay(dayMs(a.date), {weekday:'short', day:'numeric', month:'short'}))}</td><td>${esc(a.type)}</td><td class="n">${a.km != null ? esc(fmtV(a.km, 1)) + ' km' : ''}</td><td class="n">${a.min != null ? esc(fmtV(a.min, 0)) + ' min' : ''}</td><td class="n">${isRun(a) ? esc(fmtPace(a.pace)) + ' /km' : a.kmh ? esc(fmtV(a.kmh, 1)) + ' km/h' : ''}</td><td class="n">${a.hr ? esc(fmtV(a.hr, 0)) : ''}</td></tr>`).join('')}</tbody></table></div></div>
  </div>`;
  barChart($('#c-wk'), {bars: wk.map(w => ({v: w.km, label: fmtDay(w.t), tip: `Week of ${fmtDay(w.t)}, ${w.n} ${w.n === 1 ? 'run' : 'runs'}`})), unit: 'km', dec: 1, goal: goalFor('kmPerWeek'), label: 'Running km per week', empty: 'No runs in the last 16 weeks.'});
  const paceP = runs.filter(r => r.pace && dayMs(r.date) > Date.now() - 365*DAY).map(r => ({t: dayMs(r.date), v: r.pace / 60, tip: fmtV(r.km || 0, 1) + ' km' + (r.hr ? ', HR ' + fmtV(r.hr, 0) : '')}));
  lineChart($('#c-pace'), {points: paceP, unit: 'min/km', dec: 2, fmtTick: v => fmtPace(v * 60), from: paceP.length ? Math.max(Date.now() - 180*DAY, paceP[0].t - 3*DAY) : null, to: Date.now(), h: 200, label: 'Pace per run', empty: 'No runs with pace data in the last year.'});
  const hrP = hr.filter(d => dayMs(d.date) > Date.now() - 120*DAY).map(d => ({t: dayMs(d.date), v: d.restingHr}));
  lineChart($('#c-hr'), {points: hrP, unit: 'bpm', dec: 0, from: hrP.length ? Math.max(Date.now() - 90*DAY, hrP[0].t - 3*DAY) : null, to: Date.now(), h: 200, label: 'Resting heart rate', empty: 'No resting heart rate data in the last 4 months.'});
}
$('#g-refresh').addEventListener('click', () => loadOneDrive(true));

/* ---------- fitness plan view (OneDrive health/workouts.json) ---------- */
const DKEYS = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
const DNAMES = {Mon:'Monday', Tue:'Tuesday', Wed:'Wednesday', Thu:'Thursday', Fri:'Friday', Sat:'Saturday', Sun:'Sunday'};
let planDay = null;
const figOk = k => !!(window.Figures && k && window.Figures.keys().includes(k));
const figThumb = (k, cls) => figOk(k) ? window.Figures.thumb(k, cls || 'fig') : '';
const runLevel = ph => (parseInt(String(ph?.name || ''), 10) || 0) + 1;
function curPhase(P){
  const ph = Array.isArray(P.run_phases) ? P.run_phases : []; const t = localISO();
  return ph.find(p => p.start <= t && t <= p.end) || (ph.length && t < ph[0].start ? ph[0] : ph[ph.length - 1]) || null;
}
/* ---------- fitness look: type icons and muscle icons ---------- */
const IC = {
  pause: '<rect x="7" y="5" width="3.6" height="14" rx="1"/><rect x="13.4" y="5" width="3.6" height="14" rx="1"/>',
  warn: '<path d="M12 4 3 19.5h18z"/><path d="M12 10v4.5M12 17v.3"/>',
  cloud: '<path d="M7 18a4 4 0 0 1-.6-7.95A5.5 5.5 0 0 1 17.3 8.7 4.6 4.6 0 0 1 17 18z"/>',
  pc: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  cog: '<circle cx="12" cy="12" r="3.2"/><circle cx="12" cy="12" r="7"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1"/>',
  eye: '<path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  pencil: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
  strength: '<path d="M6.5 7v10M3.5 9.5v5M17.5 7v10M20.5 9.5v5M6.5 12h11"/>',
  push: '<circle cx="12.6" cy="5.4" r="1.9"/><path d="M4.5 20.5l3.6-6.3 3.4-4.4M11.5 9.8l7.6.6M20.6 4.5v15"/><path d="M8.1 14.2l3.2 1.2 1.4 5"/>',
  pull: '<circle cx="7.2" cy="6.4" r="1.9"/><path d="M7.4 9.4l.8 6.4h9.4M9 11.2l2.6 1.6M11.6 12.8H21M21 6.5v12M4.5 18.6h8"/>',
  legs: '<path d="M9.5 3.5L9 11l1.5 9M14.5 3.5L15 11l-1.5 9M7.5 20.5h4M12.5 20.5h4"/>',
  abs: '<rect x="6" y="3" width="12" height="18" rx="4.5"/><path d="M12 3v18M6 9h12M6 15h12"/>',
  joint: '<rect x="2.5" y="8.2" width="19" height="7.6" rx="3.8" transform="rotate(-38 12 12)"/><path d="M10.2 12.2h.01M12 12h.01M13.8 11.8h.01" stroke-width="2.6"/>',
  run: '<circle cx="14.5" cy="4.8" r="1.9"/><path d="M8.5 21l3-6.5-3-2.5 3-4.5 4 3 3 1M8.5 11.5l-3.5 1.5"/>',
  boulder: '<rect x="3.5" y="3" width="17" height="18" rx="2.5"/><path d="M7.5 8.2c0-1.6 2.4-1.8 2.6-.3.2 1.3-2.6 1.9-2.6.3zM14 6.8c1.3-.8 3 .4 2.3 1.6-.7 1.1-2.8.3-2.3-1.6zM12.6 12.6c.9-1.3 3.2-.9 3.1.8-.1 1.4-2.8 1.5-3.1-.8zM6.8 15.2c.8-1 2.6-.5 2.4.9-.2 1.2-2.7 1-2.4-.9zM13.2 17.8c.7-.8 2.3-.4 2.1.8-.2 1-2.2.8-2.1-.8z"/>',
  skate: '<path d="M7.5 3h5v7.5l5 2.3A2.8 2.8 0 0120 15.4V17H7.5z"/><path d="M4 20.5h17M9.5 17v3.5M17 17v3.5"/>',
  sport: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c3.2 3 3.2 14 0 17M12 3.5c-3.2 3-3.2 14 0 17"/>',
  rest: '<path d="M20 14.5A8 8 0 119.5 4a6.5 6.5 0 0010.5 10.5z"/>',
  cal: '<rect x="4" y="5.5" width="16" height="14.5" rx="3"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4"/>',
  pushup: '<path d="M2.5 19.6h19"/><path d="M3.3 18.6L16.6 14.2"/><path d="M16.6 14.2V19.4"/><circle cx="20" cy="12.6" r="1.9"/>',
  chinup: '<path d="M3 6.5h18"/><path d="M7.2 6.5l1.3 4.2L12 8.7l3.5 2 1.3-4.2"/><circle cx="12" cy="3.7" r="1.8"/><path d="M12 8.7V16M12 16l-2.4 4.8M12 16l2.4 4.8"/>',
  hang: '<path d="M3 3.5h18"/><path d="M8.3 3.5L10.9 9.2M15.7 3.5L13.1 9.2"/><circle cx="12" cy="11.4" r="1.8"/><path d="M12 13.2V19M12 19l-1.7 2.6M12 19l1.7 2.6"/>',
  steps: '<path d="M3 17v-5c0-.6.4-1 1-1.1l3.4-.7 2.1 2.4 3.4-1.7 3.4 3.6c1.7.3 4.7.9 4.7 2.6v1.4a1 1 0 01-1 1H4a1 1 0 01-1-1z"/><path d="M3 18.6h18M10.2 13.6l1.4-1M13 15l1.3-1"/>',
  egg: '<path d="M14.6 4.2c2.8-1.2 5.9 1.6 4.8 4.6-.6 1.6-2 2.7-3.6 3.3L12.4 15.5 8.5 11.6l3.4-3.3c.6-1.6 1.7-3.4 2.7-4.1z"/><path d="M10.4 13.6L6 18"/><circle cx="4.8" cy="17.6" r="1.6"/><circle cx="6.6" cy="19.4" r="1.6"/>',
  jar: '<path d="M8 3h8M9 3v4M15 3v4M7 7h10v13a1 1 0 01-1 1H8a1 1 0 01-1-1z"/><path d="M7 12h10"/>',
  tick: '<circle cx="12" cy="12" r="8.5"/><path d="M8 12.2l2.7 2.7L16 9.5"/>',
  scale: '<rect x="3.5" y="3.5" width="17" height="17" rx="4"/><path d="M8 9.5a4 4 0 018 0M12 9.5l2-2"/>',
  tape: '<rect x="2.5" y="8" width="19" height="8.5" rx="1.5"/><path d="M6.5 8v3M10 8v4.5M13.5 8v3M17 8v4.5"/>',
  drop: '<path d="M12 3.2c3.5 4.2 6 7.2 6 10.3a6 6 0 01-12 0c0-3.1 2.5-6.1 6-10.3z"/>',
  route: '<circle cx="6" cy="18" r="2"/><circle cx="18" cy="6" r="2"/><path d="M8 18h6.5a3 3 0 000-6h-5a3 3 0 010-6H16"/>',
  flag: '<path d="M6 21V4M6 5h11l-2.5 3.5L17 12H6"/>',
  target: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r=".6" fill="currentColor"/>',
  cal: '<rect x="4" y="5.5" width="16" height="14.5" rx="3"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4"/>',
};
const icon = (k, cls) => `<svg viewBox="0 0 24 24" class="${cls || 'ic'}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${IC[k] || IC.strength}</svg>`;
/* Plan items get a type (colour and icon): strength sessions by what the title says. */
const sportType = t => /boulder|climb/i.test(t) ? 'boulder' : /skat/i.test(t) ? 'skate' : 'sport';
const dispTitle = t => String(t).replace(/^Prehab\b/i, 'Joint care');
function itemType(P, it){
  if (it.type === 'run') return 'run';
  if (it.type === 'sport') return sportType(it.text || '');
  if (it.type === 'session') {
    const t = String(P.sessions?.[it.ref]?.title || it.ref).toLowerCase();
    return /prehab|mobility|ankle|wrist|joint/.test(t) ? 'joint' : /push/.test(t) ? 'push' : /pull/.test(t) ? 'pull' : /leg|squat/.test(t) ? 'legs' : /core|abs/.test(t) ? 'abs' : 'strength';
  }
  return 'rest';
}
function shortLabel(P, it){
  if (it.type === 'session') return dispTitle(String(P.sessions?.[it.ref]?.title || it.ref).replace(/\s*\(.*$/, ''));
  if (it.type === 'run') return it.kind === 'quality' ? 'Faster run' : 'Easy run';
  if (it.type === 'sport') return String(it.text || 'Sport').replace(/\s+[\d.,]+\s*(h|hr|hours?|min)\b.*$/i, '');
  return 'Rest';
}
/* ---------- run analysis: the latest run is analysed, older runs expand for their own numbers ---------- */
const rngNums = s => (String(s || '').match(/\d+(?:[.,]\d+)?/g) || []).map(x => parseFloat(x.replace(',', '.')));
const median = a => { const s = [...a].sort((x, y) => x - y), n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; };
const fmtDur = min => { if (min == null || !isFinite(min)) return '–'; const t = Math.round(min * 60), h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), s = t % 60; return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`; };
const secOf = t => { const m = /^(\d+):(\d{2})$/.exec(String(t || '')); return m ? +m[1] * 60 + +m[2] : null; };
const MILES4 = 6.437;
function runZones(P){
  const z = n => (P?.run_paces || []).find(x => new RegExp(n, 'i').test(x.zone || ''));
  const e = z('easy'), t = z('tempo'), r = z('race');
  return {easyKmh: rngNums(e?.kmh), easyHr: rngNums(e?.hr)[0] || 150, tempoKmh: rngNums(t?.kmh), tempoHr: rngNums(t?.hr), raceKmh: rngNums(r?.kmh)[0] || 11};
}
const runSpeed = r => r.kmh || (r.km && r.min ? r.km / r.min * 60 : null);
const runKey = r => r.date + ' ' + (r.time || '');
function analyzeRun(r, P){
  const Z = runZones(P), speed = runSpeed(r), hr = r.hr || null;
  const kind = speed != null && speed >= 9.5 ? 'tempo' : 'easy';
  const ei = speed && hr ? speed / hr * 100 : null;
  const base = S.acts.filter(a => isRun(a) && runKey(a) < runKey(r) && dayMs(a.date) > dayMs(r.date) - 120 * DAY && a.km >= 2 && a.hr && runSpeed(a) && (runSpeed(a) >= 9.5 ? 'tempo' : 'easy') === kind);
  const eiBase = median(base.map(a => runSpeed(a) / a.hr * 100)), eiDelta = ei && eiBase ? (ei / eiBase - 1) * 100 : null;
  const prev = S.acts.filter(a => isRun(a) && runKey(a) < runKey(r) && a.km >= 2).pop() || null;
  const out = {r, Z, speed, hr, kind, ei, eiBase, eiDelta, nBase: base.length, prev, pctRace: speed ? speed / Z.raceKmh * 100 : null};
  let score = 3, hrState = null;
  if (hr) {
    if (kind === 'easy') { hrState = hr <= Z.easyHr ? 'good' : hr <= Z.easyHr + 8 ? 'warm' : 'high'; score += hrState === 'good' ? 1 : hrState === 'high' ? -1 : 0; }
    else { const lo = Z.tempoHr[0] || 165, hi = Z.tempoHr[1] || 175; hrState = hr > hi + 5 ? 'high' : hr >= lo - 3 ? 'good' : 'low'; score += hrState === 'good' ? 1 : hrState === 'high' ? -1 : 0; }
  }
  if (eiDelta != null && base.length >= 3) score += eiDelta >= 3 ? 1 : eiDelta <= -3 ? -1 : 0;
  out.hrState = hrState; out.score = Math.max(1, Math.min(5, score)); out.label = ['', 'Rough', 'Mixed', 'Solid', 'Good', 'Excellent'][out.score];
  const L = [];
  const pace = r.pace ? fmtPace(r.pace) : '–';
  L.push(`${fmtV(r.km, 1)} km in ${fmtDur(r.min)}, ${pace} min/km (${fmtV(speed, 1)} km/h)${hr ? `, average heart rate ${fmtV(hr, 0)}${r.maxHr ? `, highest ${fmtV(r.maxHr, 0)}` : ''}` : ', no heart rate recorded'}. ` +
    (kind === 'easy' ? `That is an easy-run effort (the plan's easy range is ${Z.easyKmh.join(' to ')} km/h, heart rate under ${Z.easyHr}).` : `That pace is in tempo territory (the plan's tempo range is ${Z.tempoKmh.join(' to ')} km/h, heart rate about ${Z.tempoHr.join(' to ')}).`));
  if (hrState === 'good' && kind === 'easy') L.push(`Heart rate stayed under the easy limit of ${Z.easyHr}. ${speed > (Z.easyKmh[1] || 8.8) + 0.4 ? 'You were also faster than the plan\'s easy range while doing so, which points to better aerobic fitness.' : 'Keep it there; this is what builds the base.'}`);
  if (hrState === 'warm' && kind === 'easy') L.push(`Heart rate averaged ${fmtV(hr, 0)}, a little above the ${Z.easyHr} easy limit.`);
  if (hrState === 'high' && kind === 'easy') L.push(`Heart rate averaged ${fmtV(hr, 0)}, clearly above the ${Z.easyHr} easy limit, so this was harder than an easy run should be.`);
  if (kind === 'tempo' && hrState) L.push(hrState === 'good' ? 'Heart rate matches a tempo effort.' : hrState === 'high' ? 'Heart rate was above the tempo band, so this was a hard effort.' : 'Heart rate was below the tempo band, so you may have had more in the tank.');
  if (eiDelta != null && base.length >= 3) L.push(`Speed per heartbeat is ${fmtV(Math.abs(eiDelta), 1)}% ${eiDelta >= 0 ? 'better' : 'worse'} than your median of the last ${base.length} ${kind} runs (4 months). ${eiDelta >= 3 ? 'That is a real sign of progress.' : eiDelta <= -3 ? 'A dip like this usually means fatigue, heat or illness, not lost fitness.' : 'That is steady.'}`);
  else if (hr) L.push('There are too few earlier runs of this type with heart rate to compare yet.');
  if (prev && prev !== r && prev.pace && r.pace) { const d = r.pace - prev.pace; L.push(`Previous run: ${fmtV(prev.km, 1)} km at ${fmtPace(prev.pace)}${prev.hr ? `, heart rate ${fmtV(prev.hr, 0)}` : ''} (${fmtDay(dayMs(prev.date), {day: 'numeric', month: 'short'})}${todayTag(prev.date)}). This one was ${Math.abs(Math.round(d))} s/km ${d <= 0 ? 'faster' : 'slower'}.`); }
  out.how = L;
  const W = [], ph = curPhase(P), pk = rngNums(ph?.easy || '')[0];
  if (kind === 'easy' && hrState === 'high') W.push(`Slow down by 20 to 30 s/km until your heart rate holds under ${Z.easyHr}. Walking breaks are fine.`);
  else if (kind === 'easy' && hrState === 'warm') W.push(`Ease off slightly so the average stays under ${Z.easyHr}.`);
  if (kind === 'easy' && pk && r.km && r.km < pk * 0.9) W.push(`The plan asks for about ${pk} km easy at this stage; this run was ${fmtV(r.km, 1)} km.`);
  if (r.maxHr && r.maxHr >= 185 && kind === 'easy') W.push(`Highest heart rate was ${fmtV(r.maxHr, 0)}. Hills or surges push it up; keep the effort even.`);
  const wk = weekly(1)[0];
  if (wk && dayMs(r.date) >= wk.t - 6 * 3600e3) W.push(wk.n >= 2 ? `This week: ${wk.n} runs. The minimum of 1 is met and the second is a bonus.` : 'This week: 1 run, so the minimum is met. A second run is optional.');
  if (eiDelta != null && eiDelta <= -3 && base.length >= 3) W.push('Check sleep, recovery and the weather before reading this as a drop in fitness.');
  if (!W.length) W.push('Nothing to fix. Repeat it and keep the easy runs easy.');
  out.work = W;
  return out;
}
const todayTag = d => d === localISO() ? ' (today)' : '';
function goalGap(P, A){
  const fm = P?.goals?.four_mijl || {}, pb = secOf(fm.pb), tg = secOf(fm.target); if (!pb || !tg) return null;
  const sp = MILES4 / (pb / 3600), st = MILES4 / (tg / 3600);
  const recent = S.acts.filter(a => isRun(a) && a.km >= 4 && dayMs(a.date) > Date.now() - 60 * DAY && runSpeed(a));
  const best = recent.sort((a, b) => runSpeed(b) - runSpeed(a))[0] || null;
  return {pb: fm.pb, target: fm.target, race: fm.race, raceDate: fm.race_date, sp, st, need: st - sp, needPct: (st / sp - 1) * 100, best, bestPct: best ? runSpeed(best) / st * 100 : null, thisPct: A.speed ? A.speed / st * 100 : null, days: fm.race_date ? Math.round((dayMs(fm.race_date) - dayMs(localISO())) / DAY) : null};
}
const dotsHtml = n => `<span class="rn-dots" role="img" aria-label="${n} of 5">${[1, 2, 3, 4, 5].map(i => `<i${i <= n ? ' class="on"' : ''}></i>`).join('')}</span>`;
function runStatsHtml(A){
  const r = A.r, c = (l, v, u) => `<div class="rn-st"><span>${esc(l)}</span><b>${esc(v)}</b>${u ? `<small>${esc(u)}</small>` : ''}</div>`;
  return `<div class="rn-stats">${c('Distance', fmtV(r.km, 2), 'km')}${c('Time', fmtDur(r.min), '')}${c('Pace', fmtPace(r.pace), 'min/km')}${c('Speed', fmtV(A.speed, 1), 'km/h')}${c('Avg heart rate', r.hr ? fmtV(r.hr, 0) : '–', 'bpm')}${c('Highest', r.maxHr ? fmtV(r.maxHr, 0) : '–', 'bpm')}${c('Calories', r.kcal ? fmtV(r.kcal, 0) : '–', 'kcal')}${A.ei ? c('Speed per heartbeat', fmtV(A.ei, 2), 'km/h per 100 bpm') : ''}</div>`;
}
function runPanelHtml(P){
  if (!S.loaded.garmin) return '<div class="rn-body"><p class="muted small">Loading Garmin data</p></div>';
  const runs = S.acts.filter(a => isRun(a) && a.km >= 0.5);
  if (!runs.length) return '<div class="rn-body"><p class="muted small">No runs found in the Garmin data yet. Press the sync button on the Health tab after your next run.</p></div>';
  const last = runs[runs.length - 1], A = analyzeRun(last, P), G = goalGap(P, A);
  const when = fmtDay(dayMs(last.date), {weekday: 'long', day: 'numeric', month: 'long'}) + todayTag(last.date) + (last.time ? ', ' + last.time : '');
  const hist = runs.slice(-11, -1).reverse().map(r => { const a = analyzeRun(r, P); return `<details class="rn-h"><summary><span class="rn-hd">${esc(fmtDay(dayMs(r.date), {weekday: 'short', day: 'numeric', month: 'short'}) + todayTag(r.date))}</span><span>${fmtV(r.km, 1)} km</span><span>${fmtPace(r.pace)} /km</span><span>${r.hr ? 'HR ' + fmtV(r.hr, 0) : ''}</span>${dotsHtml(a.score)}</summary><div class="rn-hb">${runStatsHtml(a)}${a.how.map(t => `<p>${esc(t)}</p>`).join('')}<h5>To work on</h5><ul>${a.work.map(t => `<li>${esc(t)}</li>`).join('')}</ul></div></details>`; }).join('');
  return `<div class="rn-body">
    <section class="rn-last"><div class="rn-top"><div><h4>Latest run</h4><div class="small muted">${esc(when)}</div></div><div class="rn-rate">${dotsHtml(A.score)}<b>${esc(A.label)}</b></div></div>
      ${runStatsHtml(A)}
      <div class="rn-cols"><div><h5>How it went</h5>${A.how.map(t => `<p>${esc(t)}</p>`).join('')}</div>
      <div><h5>To work on</h5><ul>${A.work.map(t => `<li>${esc(t)}</li>`).join('')}</ul>
      ${G ? `<h5>Distance to your goal</h5><p>Goal: 4 miles in ${esc(G.target)}${G.race ? ' (' + esc(G.race) + (G.days != null ? ', ' + G.days + ' days to go' : '') + ')' : ''}, which is ${fmtV(G.st, 1)} km/h. Your PB of ${esc(G.pb)} was ${fmtV(G.sp, 1)} km/h, so you need ${fmtV(G.need, 1)} km/h more (+${fmtV(G.needPct, 0)}%).</p>
      <p>${G.best ? `Your fastest run of 4 km or more in the last 60 days: ${fmtV(runSpeed(G.best), 1)} km/h on ${esc(fmtDay(dayMs(G.best.date), {day: 'numeric', month: 'short'}))}, ${fmtV(G.bestPct, 0)}% of goal speed.` : 'No run of 4 km or more in the last 60 days to compare with.'} This run: ${fmtV(G.thisPct, 0)}% of goal speed${A.kind === 'easy' ? '; easy runs are meant to be slower, the plan puts them at 73 to 80% of race speed' : ''}.</p>
      <p class="small muted">Heart rate at race pace is not known yet. The first all-out 4 mile test is planned for ${esc((P.test_runs || [])[0]?.when || 'spring')}.</p>` : ''}</div></div>
      <p class="small muted rn-how">Rating: starts at 3 of 5, plus 1 if heart rate matches the type of run, minus 1 if it was too high, plus or minus 1 if speed per heartbeat is 3% better or worse than your recent runs of the same type. Only heart rate, speed and distance are available from the watch export.</p>
    </section>
    <section><h4>Progress</h4><div class="rn-charts"><div><div class="small muted">Pace per run (min/km)</div><div class="chart rn-chart" data-k="pace"></div></div><div><div class="small muted">Speed per heartbeat (km/h per 100 bpm, higher is fitter)</div><div class="chart rn-chart" data-k="ei"></div></div></div></section>
    ${hist ? `<section><h4>Earlier runs</h4><div class="rn-hist">${hist}</div></section>` : ''}
  </div>`;
}
function initRunCharts(d){
  const runs = S.acts.filter(a => isRun(a) && a.km >= 0.5 && a.pace && dayMs(a.date) > Date.now() - 365 * DAY);
  const from = runs.length ? Math.max(Date.now() - 180 * DAY, dayMs(runs[0].date) - 3 * DAY) : null;
  for (const el of d.querySelectorAll('.rn-chart:not([data-done])')) {
    const ei = el.dataset.k === 'ei', pts = (ei ? runs.filter(r => r.hr && runSpeed(r)) : runs).filter(r => dayMs(r.date) >= (from || 0)).map(r => ({t: dayMs(r.date), v: ei ? runSpeed(r) / r.hr * 100 : r.pace / 60, tip: fmtV(r.km, 1) + ' km' + (r.hr ? ', HR ' + fmtV(r.hr, 0) : '')}));
    el.dataset.done = '1';
    lineChart(el, ei ? {points: pts, unit: 'km/h per 100 bpm', dec: 2, from, to: Date.now(), h: 150, label: 'Speed per heartbeat', empty: 'No runs with heart rate yet.'} : {points: pts, unit: 'min/km', dec: 2, fmtTick: v => fmtPace(v * 60), from, to: Date.now(), h: 150, label: 'Pace per run', empty: 'No runs with pace data yet.'});
  }
}
document.addEventListener('toggle', e => { const d = e.target; if (d.matches?.('details.run-tile') && d.open) initRunCharts(d); }, true);
const runJump = (P, it) => { const l = itemLine(P, it); return `<li class="pi-wrap"><button type="button" class="pi t-run pi-jump" data-runjump><span class="pi-ic">${icon('run')}</span><div><b>${esc(l.text)}</b><div class="small muted">${esc([l.kind, l.sub].filter(Boolean).join(', '))}</div></div><span class="rn-more">Last run and history</span></button></li>`; };
const runTile = (P, it) => { const l = itemLine(P, it); return `<li class="pi-wrap"><details class="run-tile"><summary class="pi t-run"><span class="pi-ic">${icon('run')}</span><div><b>${esc(l.text)}</b><div class="small muted">${esc([l.kind, l.sub].filter(Boolean).join(', '))}</div></div><span class="rn-more">Last run and history</span></summary>${runPanelHtml(P)}</details></li>`; };
const planLi = (P, it, jump) => { if (it.type === 'run') return jump ? runJump(P, it) : runTile(P, it);  const l = itemLine(P, it), ty = itemType(P, it); return `<li class="pi t-${ty}"><span class="pi-ic">${icon(ty)}</span><div><b>${esc(l.text)}</b><div class="small muted">${esc([l.kind, l.sub].filter(Boolean).join(', '))}</div></div></li>`; };
/* Muscle names become small body icons (front or back view, the muscle highlighted); the name shows on hover or tap. */
const MU_BODY = '<circle cx="12" cy="4.2" r="3.1"/><rect x="7.2" y="8.6" width="9.6" height="13" rx="2.6"/><rect x="3.2" y="9.2" width="3.2" height="12.2" rx="1.6"/><rect x="17.6" y="9.2" width="3.2" height="12.2" rx="1.6"/><rect x="7.6" y="22.4" width="4" height="16" rx="1.8"/><rect x="12.4" y="22.4" width="4" height="16" rx="1.8"/>';
const MU = {
  chest: [0, '<rect x="7.6" y="9.2" width="8.8" height="4.8" rx="1.8"/>'], upchest: [0, '<rect x="7.6" y="9.2" width="8.8" height="2.8" rx="1.4"/>'],
  delt: [0, '<circle cx="5" cy="9.8" r="2.5"/><circle cx="19" cy="9.8" r="2.5"/>'], rdelt: [1, '<circle cx="5" cy="9.8" r="2.5"/><circle cx="19" cy="9.8" r="2.5"/>'],
  biceps: [0, '<rect x="3.2" y="11.2" width="3.2" height="5" rx="1.4"/><rect x="17.6" y="11.2" width="3.2" height="5" rx="1.4"/>'],
  triceps: [1, '<rect x="3.2" y="11.2" width="3.2" height="5" rx="1.4"/><rect x="17.6" y="11.2" width="3.2" height="5" rx="1.4"/>'],
  forearm: [0, '<rect x="3.2" y="16.4" width="3.2" height="5.2" rx="1.4"/><rect x="17.6" y="16.4" width="3.2" height="5.2" rx="1.4"/>'],
  grip: [0, '<circle cx="4.8" cy="22.4" r="2.2"/><circle cx="19.2" cy="22.4" r="2.2"/>'],
  lats: [1, '<path d="M7.6 10.4h8.8L15 20H9z"/>'], midback: [1, '<rect x="9.2" y="10.2" width="5.6" height="6.2" rx="1.5"/>'],
  core: [0, '<rect x="9.2" y="14.4" width="5.6" height="7.2" rx="1.4"/>'], lowerabs: [0, '<rect x="9.2" y="18" width="5.6" height="3.6" rx="1.2"/>'],
  obl: [0, '<rect x="7.4" y="14.4" width="1.9" height="7" rx=".9"/><rect x="14.7" y="14.4" width="1.9" height="7" rx=".9"/>'],
  glutes: [1, '<rect x="7.6" y="21" width="8.8" height="5" rx="2.2"/>'],
  quads: [0, '<rect x="7.6" y="22.8" width="4" height="8.6" rx="1.6"/><rect x="12.4" y="22.8" width="4" height="8.6" rx="1.6"/>'],
  hams: [1, '<rect x="7.6" y="26.2" width="4" height="6" rx="1.6"/><rect x="12.4" y="26.2" width="4" height="6" rx="1.6"/>'],
  calves: [1, '<rect x="7.6" y="31.6" width="4" height="6" rx="1.6"/><rect x="12.4" y="31.6" width="4" height="6" rx="1.6"/>'],
  shin: [0, '<rect x="7.6" y="31.6" width="4" height="7" rx="1.6"/><rect x="12.4" y="31.6" width="4" height="7" rx="1.6"/>'],
  hip: [0, '<rect x="7.4" y="20.2" width="9.2" height="3.4" rx="1.6"/>'], lowback: [1, '<rect x="8.2" y="16.2" width="7.6" height="5.4" rx="1.8"/>'],
  ankle: [0, '<rect x="7.6" y="35.8" width="4" height="3" rx="1.2"/><rect x="12.4" y="35.8" width="4" height="3" rx="1.2"/>'],
};
function muscleKey(n){
  const t = n.toLowerCase();
  return /upper chest/.test(t) ? 'upchest' : /chest|pec/.test(t) ? 'chest' : /rear delt/.test(t) ? 'rdelt' : /delt|shoulder/.test(t) ? 'delt' : /bicep|brachialis/.test(t) ? 'biceps' : /tricep/.test(t) ? 'triceps'
    : /forearm|wrist/.test(t) ? 'forearm' : /grip/.test(t) ? 'grip' : /\blats?\b/.test(t) ? 'lats' : /mid back|upper back|trap|rhomboid/.test(t) ? 'midback' : /lower abs/.test(t) ? 'lowerabs' : /oblique/.test(t) ? 'obl'
    : /core|abs|abdom/.test(t) ? 'core' : /glute/.test(t) ? 'glutes' : /hamstring/.test(t) ? 'hams' : /quad/.test(t) ? 'quads' : /calf|calves/.test(t) ? 'calves' : /shin|tibialis/.test(t) ? 'shin' : /ankle/.test(t) ? 'ankle' : /lower back|erector/.test(t) ? 'lowback' : /\bhip/.test(t) ? 'hip' : null;
}
function muscleIcons(str){
  const seen = new Set(), out = [];
  for (const raw of String(str || '').split(',').map(x => x.trim()).filter(Boolean)) {
    const k = muscleKey(raw);
    if (!k) { out.push(`<span class="mi mi-txt" tabindex="0" data-tip="${esc(raw)}">${esc(raw.length > 14 ? raw.slice(0, 13) + '…' : raw)}</span>`); continue; }
    if (seen.has(k + raw)) continue; seen.add(k + raw);
    const [back, hi] = MU[k];
    out.push(`<span class="mi" tabindex="0" role="img" aria-label="${esc(raw)}" data-tip="${esc(raw)}"><svg viewBox="0 0 24 40" aria-hidden="true"><g class="mi-o">${MU_BODY}</g><g class="mi-h">${hi}</g></svg>${back ? '<i>back</i>' : ''}</span>`);
  }
  return out.length ? `<div class="mu">${out.join('')}</div>` : '';
}
/* One anatomy picture per exercise: front and back body drawn once with the muscles as separate shapes; the picture is cropped to the region the exercise works (arms and torso, legs, or the whole body) and only the muscles named in the plan are coloured. */
const AN_ARM = 'M19 47C16.5 54 16.5 62 18.5 70C21 71 23.5 70 24 66C24.5 60 24 53 22.5 47Z';
const AN_FOREARM = 'M18.5 72C16 80 13.5 90 12 102C13.5 103 16 103 17.5 101C19.5 92 21 82 21.5 72Z';
const AN_HAND = 'M11 103C9 106 9 110 11.5 113C14 113 16 110 17 104Z';
const AN_SIL = 'M50 29L40 30C30 32 24 34 21 38L16 46C14 58 12 74 10 90L8 106C8 112 11 115 14 112L18 100C21 90 22 76 23 66L25 52C28 60 31 76 33 84L30 100C29 112 29 128 30 142L31 152C29 168 30 190 33 205L30 214C30 218 38 219 40 215L41 206C42 188 43 170 42 152C45 138 47 120 49 108L50 106Z';
/* id: [side, outline of the left half, top y, bottom y, name] */
const AN = {
  fdelt: ['f', 'M26 33C21 33 17 37 16.5 44C16 49 18 52 21.5 52C24 47 26 40 28 35Z', 33, 52, 'Front shoulder'],
  pec: ['f', 'M50 38C44 36 36 35 28 37C27 44 29 52 36 55C43 57 48 54 50 52Z', 35, 57, 'Chest'],
  upchest: ['f', 'M50 38C44 36 36 35 28 37C28.5 40 30 43 33 44C40 44 46 42 50 41Z', 35, 44, 'Upper chest'],
  bicep: ['f', AN_ARM, 47, 71, 'Biceps'], forearmF: ['f', AN_FOREARM, 72, 103, 'Forearm'], handF: ['f', AN_HAND, 103, 113, 'Grip'],
  obl: ['f', 'M42.5 56C37 58 33.5 66 33.5 80C33.5 86 35.5 92 38.5 96L43 94C41.5 84 42.5 70 43 58Z', 56, 96, 'Obliques'],
  abs: ['f', 'M45 55h4.5v7H45zM45 63.5h4.5v7.5H45zM45 72.5h4.5v7.5H45zM45 81.5h4.5v8H45z', 55, 90, 'Abs'],
  absLow: ['f', 'M45 72.5h4.5v7.5H45zM45 81.5h4.5v8H45z', 72, 90, 'Lower abs'],
  hipf: ['f', 'M40 96C36 98 33 102 32 108L43 112C43.5 106 43 100 42 96Z', 96, 112, 'Hip'],
  vl: ['f', 'M32 112C30 124 30 138 32 150C35 152 37 152 38 150C38 138 38 122 37 112Z', 112, 152, 'Quadriceps'],
  rf: ['f', 'M38 112C38.5 124 38.8 138 39 150C40.5 151 42 150.5 43 149C43.5 136 43 122 42 112Z', 112, 151, 'Quadriceps'],
  vm: ['f', 'M43 138C45 142 45.5 148 44 152C42 153 40.5 152.5 39.5 151C41 147 42 142 43 138Z', 138, 153, 'Quadriceps'],
  shin: ['f', 'M32 160C31.5 172 32.5 190 34 204L37 204C38 190 38 172 38 160Z', 160, 204, 'Shin'],
  ankleF: ['f', 'M33 205C32 209 33 213 36 213C39 213 40 209 38 205Z', 205, 213, 'Ankle'],
  trap: ['b', 'M50 29L42 31C37 33 32 35 27 35.5L31 44C38 47 45 55 50 66Z', 29, 66, 'Upper back'],
  rhomb: ['b', 'M50 44C45 44 40 46 36 50C37 56 42 60 50 62Z', 44, 62, 'Mid back'],
  rdelt: ['b', 'M26 34C21 35 17 39 16.5 45C16.5 50 19 52 22 51C24 46 26 40 28 36Z', 34, 52, 'Rear shoulder'],
  lat: ['b', 'M34 52C30 56 29 66 32 78C36 86 42 88 47 88C46 78 46 66 42 56C40 53 37 52 34 52Z', 52, 88, 'Lats'],
  tricep: ['b', AN_ARM, 47, 71, 'Triceps'], forearmB: ['b', AN_FOREARM, 72, 103, 'Forearm'], handB: ['b', AN_HAND, 103, 113, 'Grip'],
  erector: ['b', 'M44 68C42 76 42 86 43 96L49 98L49 68Z', 68, 98, 'Lower back'],
  glute: ['b', 'M32 98C30 106 31 116 38 120C44 121 49 117 49.5 110C49 102 46 98 42 96Z', 96, 121, 'Glutes'],
  glmed: ['b', 'M30 96C29 100 30 104 33 106C36 104 38 100 38 96Z', 96, 106, 'Hip'],
  ham: ['b', 'M31 124C30 136 31 148 34 156C38 158 43 157 45.5 154C47 142 47 130 45.5 122C41 125 35 125 31 124Z', 122, 158, 'Hamstrings'],
  calfL: ['b', 'M31 160C29.5 170 31 182 34 190L36 190C36 178 36 166 36 160Z', 160, 190, 'Calves'],
  calfM: ['b', 'M37 160C37.5 170 37.5 180 36.5 190L39 190C41 184 42 172 41 160Z', 160, 190, 'Calves'],
  ankleB: ['b', 'M33 192C32 200 33 212 36 212C39 212 40 200 39 192Z', 192, 212, 'Ankle']
};
const AN_KEY = {chest: ['pec'], upchest: ['upchest'], delt: ['fdelt'], rdelt: ['rdelt'], biceps: ['bicep'], triceps: ['tricep'], forearm: ['forearmF', 'forearmB'], grip: ['handF', 'handB'],
  lats: ['lat'], midback: ['trap', 'rhomb'], core: ['abs', 'obl'], lowerabs: ['absLow'], obl: ['obl'], glutes: ['glute'], hams: ['ham'], quads: ['vl', 'rf', 'vm'], calves: ['calfL', 'calfM'],
  shin: ['shin'], ankle: ['ankleF', 'ankleB'], lowback: ['erector'], hip: ['hipf', 'glmed']};
const anBody = (side, hi) => {
  const ids = Object.keys(AN).filter(k => AN[k][0] === side);
  const m = d => `<path d="${d}"/><path d="${d}" transform="translate(100 0) scale(-1 1)"/>`;
  return `<g class="an-o"><circle cx="50" cy="12" r="10.5"/><rect x="45" y="20" width="10" height="10" rx="3"/>${m(AN_SIL)}</g>` +
    `<g class="an-m">${ids.filter(k => !hi.has(k)).map(k => m(AN[k][1])).join('')}</g>` +
    ids.filter(k => hi.has(k)).map(k => `<g class="an-h">${m(AN[k][1])}<title>${esc(AN[k][4])}</title></g>`).join('');
};
function anatomyIcon(str){
  const names = String(str || '').split(',').map(x => x.trim()).filter(Boolean), hi = new Set();
  for (const n of names) { const k = muscleKey(n); for (const id of AN_KEY[k] || []) hi.add(id); }
  if (!hi.size) return '';
  const sides = new Set([...hi].map(id => AN[id][0])), y0 = Math.min(...[...hi].map(id => AN[id][2])), y1 = Math.max(...[...hi].map(id => AN[id][3]));
  let top = y0 - 12, bot = y1 + 12;
  if (y0 < 100 && y1 > 125) { top = 0; bot = 222; }
  else { if (bot - top < 84) { const c = (top + bot) / 2; top = c - 42; bot = c + 42; } top = Math.max(0, top); bot = Math.min(222, bot); }
  const both = sides.size === 2, x0 = both ? 0 : sides.has('f') ? 0 : 110, w = both ? 210 : 100, h = bot - top, sc = Math.min(0.95, 112 / h);
  return `<figure class="an" role="img" aria-label="Muscles worked: ${esc(names.join(', '))}"><svg viewBox="${x0} ${top} ${w} ${h}" width="${Math.round(w * sc)}" height="${Math.round(h * sc)}">${sides.has('f') || both ? `<g>${anBody('f', hi)}</g>` : ''}${sides.has('b') || both ? `<g transform="translate(110 0)">${anBody('b', hi)}</g>` : ''}</svg><figcaption>${esc(names.join(', '))}</figcaption></figure>`;
}
/* Run levels: the plan's five running phases, level 5 is race week. */
function runLevels(P, ph){
  const phs = Array.isArray(P.run_phases) ? P.run_phases : []; if (!phs.length) return '';
  const cur = Math.max(0, phs.indexOf(ph)), nm = p => String(p.name).replace(/^\d+\s*/, '');
  const nx = phs[cur + 1];
  return `<div><span class="rc-k">Your level</span><ol class="lv">${phs.map((p, i) => `<li class="${i < cur ? 'done' : i === cur ? 'now' : ''}"><span class="lv-n">${i === phs.length - 1 ? icon('flag') : i + 1}</span><span class="lv-t">${esc(nm(p))}</span></li>`).join('')}</ol>
    <b>Level ${cur + 1} of ${phs.length}: ${esc(nm(phs[cur]))}</b><span class="small muted">until ${esc(fmtDay(dayMs(phs[cur].end)))}</span>
    <span class="small muted" style="margin-top:4px">Minimum 1 run a week, a second is a bonus.</span></div>`;
}
/* Targets: baseline to target per measure, with the change in percent. */
function numVal(v){
  const t = String(v ?? '').trim(); let m = /^(\d+):(\d{2})$/.exec(t); if (m) return +m[1] * 60 + +m[2];
  m = /^(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)/.exec(t); if (m) return (+m[1] + +m[2]) / 2;
  m = /(\d+(?:\.\d+)?)/.exec(t); return m ? +m[1] : null;
}
function targetIcon(name){
  const t = name.toLowerCase();
  return /chin/.test(t) ? ['chinup', 'pull'] : /pull-?up/.test(t) ? ['chinup', 'pull'] : /push-?up/.test(t) ? ['pushup', 'push'] : /bench|press|squat|curl|row/.test(t) ? ['strength', 'push'] : /mijl|run|km/.test(t) ? ['run', 'run'] : /waist|hip|chest|thigh|arm/.test(t) ? ['tape', 'core'] : /weight|kg\b/.test(t) ? ['scale', 'joint'] : /fat/.test(t) ? ['drop', 'legs'] : ['target', 'rest'];
}
function targetsHtml(P){
  const T = P.targets_12_weeks; if (!T?.rows?.length) return '';
  return `<div class="sec-h band-gap"><h2>Targets</h2><span class="small muted">by ${esc(T.by || '')}</span></div><ul class="tg-list">${T.rows.map(r => {
    const [ic, ty] = targetIcon(String(r.measure)), b = numVal(r.baseline), t = numVal(r.target);
    const pct = b && t != null ? Math.round(((t - b) / b) * 1000) / 10 : null;
    const chip = pct == null || pct === 0 ? '<span class="tg-pct none"></span>' : `<span class="tg-pct">${pct > 0 ? icon('push', 'ic') : icon('pull', 'ic')}${pct > 0 ? '+' : '−'}${Math.abs(pct) >= 10 ? Math.round(Math.abs(pct)) : Math.abs(pct)}%</span>`;
    return `<li class="tg t-${ty}"><span class="tg-ic">${icon(ic)}</span><span class="tg-n">${esc(r.measure)}</span><span class="tg-v"><span class="tg-from">${esc(r.baseline)}</span><span class="tg-arrow" aria-hidden="true">→</span><b>${esc(r.target)}</b></span>${chip}</li>`;
  }).join('')}</ul>`;
}
function itemLine(P, it){
  const ph = curPhase(P);
  if (it.type === 'session') { const s = P.sessions?.[it.ref]; return {kind: 'Workout', text: s ? dispTitle(s.title) : it.ref, sub: [s?.duration, it.time].filter(Boolean).join(', '), ref: it.ref}; }
  if (it.type === 'run') return {kind: it.kind === 'quality' ? 'Faster run' : 'Easy run', text: ph ? (it.kind === 'quality' ? ph.quality : ph.easy) : 'Run', sub: (it.kind === 'quality' ? '1 km easy warm-up and cool-down. ' : '') + (ph ? 'Level ' + runLevel(ph) : '')};
  if (it.type === 'sport') return {kind: 'Cardio', text: it.text, sub: it.time || ''};
  return {kind: 'Rest', text: it.text || 'Rest', sub: ''};
}
function exRow(P, item, sKey, id, used){
  const ex = P.exercises?.[item.ex] || {name: item.ex};
  const alts = Array.isArray(ex.alternatives) ? ex.alternatives : [], cues = Array.isArray(ex.cues) ? ex.cues : [];
  const avoid = Array.isArray(ex.avoid) ? ex.avoid : ex.avoid ? [ex.avoid] : Array.isArray(ex.mistakes) ? ex.mistakes : [];
  const ed = sKey && planEditable(), nm = (item.label ? item.label + '. ' : '') + (ex.name || item.ex);
  const usedIn = (used?.[item.ex] || []).length > 1 ? ` (also changes it in ${used[item.ex].filter(t => t !== P.sessions?.[sKey]?.title).join(', ')})` : '';
  const altHtml = alts.map(a => `<div class="alt">${figOk(a.figure) ? `<button class="fig-box" type="button" data-zoom aria-pressed="false" aria-label="Enlarge the drawing">${figThumb(a.figure, 'fig')}</button>` : ''}<div><b>${esc(a.name)}</b><div class="small muted">${esc(a.why || '')}</div></div>${ed ? `<button type="button" class="mk-main" data-ex="${esc(item.ex)}" data-alt="${esc(a.name)}" title="Swap with ${esc(ex.name || item.ex)}${esc(usedIn)}">Make main</button>` : ''}</div>`).join('');
  return `<div class="ex"${sKey ? ` data-s="${esc(sKey)}" data-id="${esc(id)}"` : ''}><button class="fig-box" type="button" data-zoom aria-pressed="false" aria-label="Enlarge the drawing">${figThumb(ex.figure) || '<span class="small muted" style="display:block;padding:20px 4px">No drawing</span>'}</button>
    <div class="ti">${ed ? `<button type="button" class="drag" aria-label="Move ${esc(nm)}: drag, or use the arrow keys"><svg viewBox="0 0 12 18" width="12" height="18" aria-hidden="true"><g fill="currentColor"><circle cx="3" cy="3" r="1.6"/><circle cx="9" cy="3" r="1.6"/><circle cx="3" cy="9" r="1.6"/><circle cx="9" cy="9" r="1.6"/><circle cx="3" cy="15" r="1.6"/><circle cx="9" cy="15" r="1.6"/></g></svg></button>` : ''}<span class="nm">${esc(nm)}</span></div>
    ${ed ? `<div class="sw ed-sw"><input class="ed" data-f="sets" value="${esc(item.sets || '')}" aria-label="Sets and reps, ${esc(nm)}" placeholder="Sets x reps" size="${Math.max(6, String(item.sets || '').length)}"><input class="ed small-ed" data-f="weight" value="${esc(item.weight || '')}" aria-label="Weight, ${esc(nm)}" placeholder="Weight" size="${Math.max(6, String(item.weight || '').length)}"></div>` : `<div class="sw">${item.sets ? `<span class="sw-sets">${esc(item.sets)}</span>` : ''}${item.weight ? `<span class="sw-w">${esc(item.weight)}</span>` : ''}</div>`}
    ${item.notes ? `<div class="nt">${esc(item.notes)}</div>` : ''}
    ${cues.length || alts.length || ex.muscles || ex.tip || avoid.length ? `<details class="how"${planExpand[sKey] ? ' open' : ''}><summary>Details <span class="muted">${[ex.muscles ? 'muscles' : '', cues.length ? 'form' : '', alts.length ? alts.length + (alts.length === 1 ? ' alternative' : ' alternatives') : ''].filter(Boolean).join(', ')}</span></summary><div class="how-body"><div class="how-main">${cues.length ? `<section><h4>How to do it</h4><ul class="do">${cues.map(c => `<li>${esc(c)}</li>`).join('')}</ul></section>` : ''}${avoid.length ? `<section><h4>Avoid</h4><ul class="dont">${avoid.map(c => `<li>${esc(c)}</li>`).join('')}</ul></section>` : ''}${ex.tip ? `<section><h4>Tip</h4><p class="tipbox">${esc(ex.tip)}</p></section>` : ''}${alts.length ? `<section><h4>Alternatives</h4><div class="alts">${altHtml}</div></section>` : ''}</div>${ex.muscles ? `<aside class="how-anat">${anatomyIcon(ex.muscles)}</aside>` : ''}</div></details>` : ''}
  </div>`;
}
const minIcon = h => { const t = String(h).toLowerCase(); return /push-?up/.test(t) ? ['pushup', 'push'] : /chin|pull-?up/.test(t) ? ['chinup', 'pull'] : /hang/.test(t) ? ['hang', 'pull'] : /step|walk/.test(t) ? ['steps', 'run'] : /protein/.test(t) ? ['egg', 'sport'] : /creatine/.test(t) ? ['jar', 'joint'] : ['tick', 'rest']; };
const tickLi = (k, label, sub, tk, ic, big) => `<li${big ? ` class="mn t-${big[1]} mn-${big[0]}"` : ''}>${big ? `<span class="mn-bg">${icon(big[0])}</span>` : ''}${ic ? `<span class="tk-ic t-${ic}">${icon(ic)}</span>` : ''}<input type="checkbox" id="tk-${esc(k)}" data-tick="${esc(k)}"${tk[k] ? ' checked' : ''}><label for="tk-${esc(k)}">${esc(label)}${sub ? `<span>${esc(sub)}</span>` : ''}</label></li>`;
/* "Done today": every strength session in the plan, a run and the sports, so a workout can be logged on any day. */
function doneItems(P, todayItems){
  const out = [], plannedSess = new Set(todayItems.filter(i => i.type === 'session').map(i => i.ref));
  for (const [ref, s] of Object.entries(P.sessions || {})) out.push({key: 'w-' + ref.toLowerCase().replace(/[^a-z0-9]+/g, '-'), label: dispTitle(s.title || ref) + ' workout', planned: plannedSess.has(ref), ic: itemType(P, {type: 'session', ref})});
  out.push({key: 'a-run', label: 'Run', planned: todayItems.some(i => i.type === 'run'), ic: 'run'});
  const sports = new Map([['ice skating', 'Ice skating'], ['bouldering', 'Bouldering']]);
  const sched = Array.isArray(P.schedule) ? P.schedule : [];
  for (const d of sched) for (const i of d.items || []) if (i.type === 'sport' && i.text) { const n = String(i.text).replace(/\s+[\d.,]+\s*(h|hr|hours?|min)\b.*$/i, '').trim(); if (n && !sports.has(n.toLowerCase())) sports.set(n.toLowerCase(), n); }
  for (const [k, n] of sports) out.push({key: 'a-' + k.replace(/[^a-z0-9]+/g, '-'), label: n, planned: todayItems.some(i => i.type === 'sport' && String(i.text || '').toLowerCase().startsWith(k)), ic: sportType(n)});
  return out;
}
/* ---------- plan editing (writes workouts.json in OneDrive) ---------- */
/* Edits are kept as a list of operations (in localStorage until saved). Saving reads the file again, applies the
   operations to that fresh copy, rewrites only the changed blocks in the file's own hand-made layout, bumps
   meta.version and meta.date, and writes it back with the file's version as a check. */
const PLAN_DRIVE = '17DCB4DD624545F0';
const PLAN_ITEM = '17DCB4DD624545F0!sf653a71cd2114ac98e9a1a088458661a';
/* JSON parser that records where each value sits in the text. */
function jsonSpans(text){
  let i = 0;
  const ws = () => { while (i < text.length && ' \t\r\n'.includes(text[i])) i++; };
  const str = () => { const s = i; i++; while (text[i] !== '"') { if (text[i] === '\\') i++; i++; if (i >= text.length) throw new Error('bad string'); } i++; return JSON.parse(text.slice(s, i)); };
  function val(){
    ws(); const s = i, c = text[i];
    if (c === '{') {
      i++; const kids = {}; ws();
      if (text[i] === '}') { i++; return {s, e: i, kids}; }
      for (;;) { ws(); const k = str(); ws(); if (text[i] !== ':') throw new Error('expected :'); i++; kids[k] = val(); ws(); if (text[i] === ',') { i++; continue; } if (text[i] === '}') { i++; break; } throw new Error('expected , or }'); }
      return {s, e: i, kids};
    }
    if (c === '[') {
      i++; const kids = []; ws();
      if (text[i] === ']') { i++; return {s, e: i, kids}; }
      for (;;) { kids.push(val()); ws(); if (text[i] === ',') { i++; continue; } if (text[i] === ']') { i++; break; } throw new Error('expected , or ]'); }
      return {s, e: i, kids};
    }
    if (c === '"') { str(); return {s, e: i}; }
    const m = /^-?\d+(\.\d+)?([eE][+-]?\d+)?|^true|^false|^null/.exec(text.slice(i, i + 40));
    if (!m) throw new Error('bad value at ' + i);
    i += m[0].length; return {s, e: i};
  }
  const root = val(); ws();
  if (i !== text.length) throw new Error('trailing text');
  return root;
}
const spanAt = (root, path) => path.reduce((n, k) => n && n.kids ? n.kids[k] : undefined, root);
const isPrim = v => v === null || typeof v !== 'object';
function inlineJson(v){
  if (Array.isArray(v)) return '[' + v.map(inlineJson).join(', ') + ']';
  if (v && typeof v === 'object') { const ks = Object.keys(v); return ks.length ? '{ ' + ks.map(k => JSON.stringify(k) + ': ' + inlineJson(v[k])).join(', ') + ' }' : '{}'; }
  return JSON.stringify(v);
}
const lineIndent = (text, pos) => { const ls = text.lastIndexOf('\n', pos - 1) + 1; return /^ */.exec(text.slice(ls))[0]; };
/* The file's layout: one object per line in item and alternative lists. */
function fmtList(arr, ind){
  return arr.length ? '[\n' + arr.map(x => ind + '  ' + inlineJson(x)).join(',\n') + '\n' + ind + ']' : '[]';
}
/* Exercise layout: the leading plain fields on one line, then one line per other field; lists of objects one per line. */
function fmtExercise(ex, ind){
  const ks = Object.keys(ex), lines = [];
  let j = 0; const head = [];
  while (j < ks.length && isPrim(ex[ks[j]])) { head.push(JSON.stringify(ks[j]) + ': ' + JSON.stringify(ex[ks[j]])); j++; }
  if (head.length) lines.push(head.join(', '));
  for (; j < ks.length; j++) {
    const k = ks[j], v = ex[k];
    lines.push(JSON.stringify(k) + ': ' + (Array.isArray(v) && v.some(x => x && typeof x === 'object') ? fmtList(v, ind + '  ') : inlineJson(v)));
  }
  return '{\n' + lines.map(l => ind + '  ' + l).join(',\n') + '\n' + ind + '}';
}
function reindented(v, ind){ return JSON.stringify(v, null, 2).replace(/\n/g, '\n' + ind); }
/* Item ids: the exercise key, with #2, #3 for repeats within one session. */
function itemIds(items){
  const n = {};
  return items.map(it => { const k = String(it.ex || it.label || '?'); n[k] = (n[k] || 0) + 1; return n[k] > 1 ? k + '#' + n[k] : k; });
}
/* Labels after a reorder: numbers in the new order; a superset pair (3a, 3b) keeps its letters while it stays together. */
function relabel(items){
  const before = items.map(it => String(it.label || ''));
  const pre = items.map(it => /^(\d+)([a-z])$/i.exec(String(it.label || '')));
  let n = 0;
  for (let j = 0; j < items.length; j++) {
    const m = pre[j], pm = j > 0 ? pre[j - 1] : null, nm = pre[j + 1];
    const contPrev = m && pm && pm[1] === m[1];
    if (contPrev) { const prevL = String(items[j - 1].label); items[j].label = n + String.fromCharCode(prevL.charCodeAt(prevL.length - 1) + 1); continue; }
    n++;
    items[j].label = m && nm && nm[1] === m[1] ? n + 'a' : String(n);
  }
  // Notes that point at another exercise ("Superset with 3a", "#6") follow the new labels.
  const map = new Map(before.map((l, j) => [l, items[j].label]).filter(([o, nw]) => o && o !== nw));
  if (map.size) for (const it of items) if (typeof it.notes === 'string') it.notes = it.notes.replace(/(#|with )(\d+[a-z]?)\b/gi, (w, p, l) => map.has(l) ? p + map.get(l) : w);
}
function applyPlanOps(P, ops){
  const touched = {sessions: new Set(), exercises: new Set(), schedule: false, mins: false}, errors = [];
  for (const op of ops) {
    if (op.t === 'day') {
      if (!Array.isArray(P.schedule)) P.schedule = [];
      const e = P.schedule.find(x => x.day === op.d); if (e) e.items = op.items; else P.schedule.push({day: op.d, items: op.items});
      touched.schedule = true; continue;
    }
    if (op.t === 'mins') { P.daily_minimums = op.list; touched.mins = true; continue; }
    if (op.t === 'set' || op.t === 'order') {
      const s = P.sessions?.[op.s]; const items = s && Array.isArray(s.items) ? s.items : null;
      if (!items) { errors.push(`session "${op.s}" is no longer in the plan`); continue; }
      const ids = itemIds(items);
      if (op.t === 'set') {
        const j = ids.indexOf(op.id);
        if (j < 0) { errors.push(`${op.id} is no longer in ${s.title || op.s}`); continue; }
        if (items[j][op.f] === op.v) continue;
        items[j][op.f] = op.v; touched.sessions.add(op.s);
      } else {
        const byId = new Map(ids.map((id, j) => [id, items[j]]));
        const next = op.ids.filter(id => byId.has(id)).map(id => byId.get(id));
        for (const [id, it] of byId) if (!op.ids.includes(id)) next.push(it);
        if (next.every((it, j) => it === items[j])) continue;
        s.items = next; relabel(s.items); touched.sessions.add(op.s);
      }
    } else if (op.t === 'swap') {
      const ex = P.exercises?.[op.ex], alts = ex && Array.isArray(ex.alternatives) ? ex.alternatives : null;
      const ai = alts ? alts.findIndex(a => a && a.name === op.alt) : -1;
      if (ai < 0) { errors.push(`"${op.alt}" is no longer an alternative of ${ex?.name || op.ex}`); continue; }
      const alt = alts[ai];
      const demoted = {name: ex.name, figure: ex.figure, why: ex.why || 'Previous main exercise'};
      if (Array.isArray(ex.cues) && ex.cues.length) demoted.cues = ex.cues;
      const nx = {};
      for (const k of Object.keys(ex)) {
        if (k === 'name') nx.name = alt.name;
        else if (k === 'figure') nx.figure = alt.figure ?? ex.figure;
        else if (k === 'why') continue;
        else if (k === 'cues') nx.cues = Array.isArray(alt.cues) ? alt.cues : [];
        else if (k === 'alternatives') nx.alternatives = alts.map((a, j) => j === ai ? demoted : a);
        else nx[k] = ex[k];
        if (k === 'muscles' && alt.why && alt.why !== 'Previous main exercise') nx.why = alt.why;
      }
      if (alt.why && alt.why !== 'Previous main exercise' && !('why' in nx)) nx.why = alt.why;
      P.exercises[op.ex] = nx; touched.exercises.add(op.ex);
    }
  }
  return {P, touched, errors};
}
/* Rewrites only the touched blocks of the file text, plus meta.version and meta.date. */
function patchPlanText(text, P, touched){
  const reps = [];
  const root = jsonSpans(text);
  for (const s of touched.sessions) {
    const sp = spanAt(root, ['sessions', s, 'items']); if (!sp) throw new Error('items of ' + s + ' not found');
    const ind = lineIndent(text, sp.s), old = text.slice(sp.s, sp.e), orig = JSON.parse(old);
    reps.push([sp.s, sp.e, fmtList(orig, ind) === old ? fmtList(P.sessions[s].items, ind) : reindented(P.sessions[s].items, ind)]);
  }
  for (const k of touched.exercises) {
    const sp = spanAt(root, ['exercises', k]); if (!sp) throw new Error('exercise ' + k + ' not found');
    const ind = lineIndent(text, sp.s), old = text.slice(sp.s, sp.e), orig = JSON.parse(old);
    reps.push([sp.s, sp.e, fmtExercise(orig, ind) === old ? fmtExercise(P.exercises[k], ind) : reindented(P.exercises[k], ind)]);
  }
  if (touched.schedule) { const sp = spanAt(root, ['schedule']); if (!sp) throw new Error('schedule not found'); reps.push([sp.s, sp.e, reindented(P.schedule, lineIndent(text, sp.s))]); }
  if (touched.mins) { const sp = spanAt(root, ['daily_minimums']); if (!sp) throw new Error('daily_minimums not found'); reps.push([sp.s, sp.e, reindented(P.daily_minimums, lineIndent(text, sp.s))]); }
  const v = spanAt(root, ['meta', 'version']), d = spanAt(root, ['meta', 'date']);
  if (v) { const n = Number(text.slice(v.s, v.e)); if (Number.isFinite(n)) reps.push([v.s, v.e, String(n + 1)]); }
  if (d) reps.push([d.s, d.e, JSON.stringify(localISO())]);
  reps.sort((a, b) => b[0] - a[0]);
  let out = text;
  for (const [s, e, r] of reps) out = out.slice(0, s) + r + out.slice(e);
  return out;
}

S.planOps = Array.isArray(store.get('ld.planOps', null)) ? store.get('ld.planOps', []) : [];
let planMsg = null; // {cls, text} shown in the plan bar
let viewMemo = null;
function planView(){
  if (!S.plan) return null;
  const sig = (S.cache.plan?.sig || '') + '|' + S.src.plan?.readAt + '|' + JSON.stringify(S.planOps);
  if (viewMemo && viewMemo.sig === sig && viewMemo.base === S.plan) return viewMemo.P;
  const P = S.planOps.length ? applyPlanOps(structuredClone(S.plan), S.planOps).P : S.plan;
  viewMemo = {sig, base: S.plan, P};
  return P;
}
const planEditable = () => !!S.mcp;
function savePlanOps(){ store.set('ld.planOps', S.planOps); }
function opSet(s, id, f, v){
  S.planOps = S.planOps.filter(o => !(o.t === 'set' && o.s === s && o.id === id && o.f === f));
  const base = S.plan?.sessions?.[s]?.items, ids = base ? itemIds(base) : [], j = ids.indexOf(id);
  if (!(j >= 0 && (base[j][f] ?? '') === v)) S.planOps.push({t: 'set', s, id, f, v});
  savePlanOps();
}
function opOrder(s, ids){
  S.planOps = S.planOps.filter(o => !(o.t === 'order' && o.s === s));
  const base = S.plan?.sessions?.[s]?.items;
  if (!(base && itemIds(base).join('|') === ids.join('|'))) S.planOps.push({t: 'order', s, ids});
  savePlanOps();
}
function opDay(d, items){
  S.planOps = S.planOps.filter(o => !(o.t === 'day' && o.d === d));
  S.planOps.push({t: 'day', d, items}); savePlanOps();
}
function opMins(list){
  S.planOps = S.planOps.filter(o => o.t !== 'mins');
  S.planOps.push({t: 'mins', list}); savePlanOps();
}
function opSwap(ex, alt){
  S.planOps.push({t: 'swap', ex, alt});
  const P = applyPlanOps(structuredClone(S.plan), S.planOps).P;
  if (JSON.stringify(P.exercises?.[ex]) === JSON.stringify(S.plan.exercises?.[ex])) S.planOps = S.planOps.filter(o => !(o.t === 'swap' && o.ex === ex));
  savePlanOps();
}

/* ---------- day and minimums editors (pencil buttons) ---------- */
const WDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
function dayDialog(d){
  const P = planView(); if (!P) return;
  let list = ((P.schedule || []).find(x => x.day === d)?.items || []).map(it => ({...it}));
  const sess = Object.entries(P.sessions || {});
  const kinds = [['session', 'Workout'], ['run', 'Run'], ['sport', 'Activity'], ['rest', 'Rest note']];
  const row = (it, i) => `<div class="ed-row" data-i="${i}"><select class="e-t" aria-label="Type">${kinds.map(([k, l]) => `<option value="${k}"${it.type === k ? ' selected' : ''}>${l}</option>`).join('')}</select>
    ${it.type === 'session' ? `<select class="e-r" aria-label="Workout">${sess.map(([k, v]) => `<option value="${esc(k)}"${it.ref === k ? ' selected' : ''}>${esc(dispTitle(v.title))}</option>`).join('')}</select>`
      : it.type === 'run' ? `<select class="e-k" aria-label="Kind of run"><option value="easy"${it.kind !== 'quality' ? ' selected' : ''}>Easy run</option><option value="quality"${it.kind === 'quality' ? ' selected' : ''}>Faster run</option></select>`
      : `<input class="e-x" type="text" maxlength="90" value="${esc(it.text || '')}" aria-label="Text" placeholder="${it.type === 'sport' ? 'For example Bouldering 1 h' : 'Rest'}">`}
    ${it.type !== 'rest' ? `<input class="e-m" type="text" maxlength="40" value="${esc(it.time || '')}" placeholder="Time" aria-label="Time">` : ''}
    <span class="e-btns"><button type="button" class="btn" data-up="${i}" aria-label="Move up">&uarr;</button><button type="button" class="btn" data-down="${i}" aria-label="Move down">&darr;</button><button type="button" class="btn" data-rm="${i}" aria-label="Remove">&times;</button></span></div>`;
  openDialog(`<div id="e-wrap"><h2 id="dlg-h">${esc(DNAMES[d])}</h2><div id="e-rows"></div>
    <div class="actions e-add"><button class="btn" type="button" data-add="session">Add workout</button><button class="btn" type="button" data-add="run">Add run</button><button class="btn" type="button" data-add="sport">Add activity</button><button class="btn" type="button" data-add="rest">Add rest note</button></div>
    <div class="actions"><button class="btn primary" type="button" id="e-save">Save</button><button class="btn" type="button" id="e-cancel">Cancel</button></div></div>`, dl => {
    const draw = () => { dl.querySelector('#e-rows').innerHTML = list.map(row).join('') || '<p class="muted small">Nothing planned on this day.</p>'; };
    const sync = () => {
      dl.querySelectorAll('.ed-row').forEach(r => {
        const i = +r.dataset.i, it = list[i], t = r.querySelector('.e-t').value;
        if (t !== it.type) { list[i] = t === 'session' ? {type: t, ref: sess[0]?.[0] || ''} : t === 'run' ? {type: t, kind: 'easy'} : t === 'rest' ? {type: t, text: 'Rest'} : {type: t, text: ''}; return; }
        if (t === 'session') it.ref = r.querySelector('.e-r').value;
        if (t === 'run') it.kind = r.querySelector('.e-k').value;
        if (t === 'sport' || t === 'rest') it.text = r.querySelector('.e-x').value;
        const m = r.querySelector('.e-m'); if (m) { const v = m.value.trim(); if (v) it.time = v; else delete it.time; }
      });
    };
    draw();
    dl.querySelector('#e-wrap').addEventListener('change', e => { if (e.target.matches('.e-t')) { sync(); draw(); } });
    dl.querySelector('#e-wrap').addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.add) { sync(); list.push(b.dataset.add === 'session' ? {type: 'session', ref: sess[0]?.[0] || ''} : b.dataset.add === 'run' ? {type: 'run', kind: 'easy'} : b.dataset.add === 'rest' ? {type: 'rest', text: 'Rest'} : {type: 'sport', text: ''}); draw(); return; }
      if (b.dataset.rm != null) { sync(); list.splice(+b.dataset.rm, 1); draw(); return; }
      if (b.dataset.up != null || b.dataset.down != null) { sync(); const i = +(b.dataset.up ?? b.dataset.down), j = b.dataset.up != null ? i - 1 : i + 1; if (j >= 0 && j < list.length) { [list[i], list[j]] = [list[j], list[i]]; draw(); } return; }
      if (b.id === 'e-cancel') { closeDialog(); return; }
      if (b.id === 'e-save') {
        sync();
        const items = list.filter(it => it.type === 'rest' || it.type === 'run' || (it.type === 'session' && it.ref) || (it.type === 'sport' && String(it.text || '').trim())).map(it => { const o = {...it}; if (o.text != null) o.text = String(o.text).trim() || (o.type === 'rest' ? 'Rest' : ''); return o; });
        opDay(d, items); planMsg = null; closeDialog(); savePlan();
      }
    });
  });
}
function minsDialog(){
  const P = planView(); if (!P) return;
  let list = (P.daily_minimums || []).map(m => ({...m, days: Array.isArray(m.days) ? [...m.days] : [...WDAYS]}));
  const row = (m, i) => `<div class="ed-row ed-min" data-i="${i}"><input class="e-h" type="text" maxlength="60" value="${esc(m.habit || '')}" placeholder="Name" aria-label="Name"><input class="e-g" type="text" maxlength="400" value="${esc(m.target || '')}" placeholder="Target, for example 60-100 s total" aria-label="Target">
    <span class="e-days" role="group" aria-label="Days">${WDAYS.map(w => `<label title="${esc(DNAMES[w])}"><input type="checkbox" class="e-d" data-d="${w}"${m.days.includes(w) ? ' checked' : ''}><span>${w.slice(0, 2)}</span></label>`).join('')}</span>
    <span class="e-btns"><button type="button" class="btn" data-rm="${i}" aria-label="Remove">&times;</button></span></div>`;
  openDialog(`<div id="e-wrap"><h2 id="dlg-h">Daily minimums</h2><div id="e-rows"></div>
    <div class="actions e-add"><button class="btn" type="button" data-add="1">Add a minimum</button></div>
    <div class="actions"><button class="btn primary" type="button" id="e-save">Save</button><button class="btn" type="button" id="e-cancel">Cancel</button></div></div>`, dl => {
    const draw = () => { dl.querySelector('#e-rows').innerHTML = list.map(row).join(''); };
    const sync = () => dl.querySelectorAll('.ed-row').forEach(r => { const m = list[+r.dataset.i]; m.habit = r.querySelector('.e-h').value; m.target = r.querySelector('.e-g').value; m.days = [...r.querySelectorAll('.e-d')].filter(c => c.checked).map(c => c.dataset.d); });
    draw();
    dl.querySelector('#e-wrap').addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.add) { sync(); list.push({habit: '', target: '', days: [...WDAYS]}); draw(); dl.querySelectorAll('.e-h')[list.length - 1]?.focus(); return; }
      if (b.dataset.rm != null) { sync(); list.splice(+b.dataset.rm, 1); draw(); return; }
      if (b.id === 'e-cancel') { closeDialog(); return; }
      if (b.id === 'e-save') {
        sync();
        const out = list.filter(m => m.habit.trim()).map(m => { const o = {...m, habit: m.habit.trim(), target: m.target.trim()}; if (!o.target) delete o.target; return o; });
        opMins(out); planMsg = null; closeDialog(); savePlan();
      }
    });
  });
}
function planBar(){
  const n = S.planOps.length;
  if (!n && !planMsg) return '';
  return `<div class="plan-bar" role="status">${n ? `<span><b>${n} unsaved ${n === 1 ? 'change' : 'changes'}</b> to the plan</span>` : ''}${planMsg ? `<span class="${planMsg.cls || ''}">${esc(planMsg.text)}</span>` : ''}${n ? `<span class="pb-btns"><button type="button" class="btn" id="plan-discard">Discard</button><button type="button" class="btn primary" id="plan-save">Save to OneDrive</button></span>` : ''}</div>`;
}
function updatePlanBar(){ const h = $('#plan-bar-host'); if (h) h.innerHTML = planBar(); }
/* Reads workouts.json with its version and item id when the connector gives them. */
async function readPlanFile(){
  let text = null, version = null, itemId = null;
  try {
    const r = await S.mcp.callTool(MS, 'read_resource', {uri: OD_ROOT + 'workouts.json?as=file'}, {cache: false});
    for (const b of (r.content || [])) {
      if (b.type === 'text') { try { const j = JSON.parse(b.text); if (j?.file?.version) version = String(j.file.version); } catch {} const m = /file:\/\/\/[^/\s]+\/([^/\s?#\]]*![^/\s?#\]]+)/.exec(b.text || ''); if (m) itemId = decodeURIComponent(m[1]); }
      const res = b.resource || (b.type === 'resource' ? b : null);
      if (res) {
        const m = /file:\/\/\/[^/]+\/([^/?#]*![^/?#]+)/.exec(res.uri || ''); if (m) itemId = decodeURIComponent(m[1]);
        if (typeof res.text === 'string') text = res.text;
        else if (typeof res.blob === 'string') { try { text = new TextDecoder().decode(Uint8Array.from(atob(res.blob), c => c.charCodeAt(0))); } catch {} }
      }
    }
    if (!version && r.payload?.file?.version) version = String(r.payload.file.version);
  } catch {}
  if (text != null) { try { JSON.parse(text); } catch { text = null; } }
  if (text == null) { text = await readOd('workouts.json'); version = null; }
  return {text, version, itemId: itemId || PLAN_ITEM};
}
let planSaving = false;
async function savePlan(){
  if (planSaving || !S.mcp || !S.planOps.length) return;
  planSaving = true; planMsg = {text: 'Saving'}; updatePlanBar();
  const b = $('#plan-save'); if (b) b.disabled = true;
  try {
    const f = await readPlanFile();
    const fresh = JSON.parse(f.text);
    const r = applyPlanOps(fresh, S.planOps);
    if (r.errors.length) throw {code: 'apply', message: r.errors.join('; ')};
    if (!r.touched.sessions.size && !r.touched.exercises.size && !r.touched.schedule && !r.touched.mins) { S.planOps = []; savePlanOps(); planMsg = {text: 'The file already has these values.'}; return; }
    const out = patchPlanText(f.text, r.P, r.touched);
    JSON.parse(out);
    if (!f.version) { const again = await readOd('workouts.json'); if (hashStr(again) !== hashStr(f.text)) throw {code: 'conflict'}; }
    await S.mcp.callTool(MS, 'sharepoint_update_file', {driveId: PLAN_DRIVE, itemId: f.itemId, content: out, ...(f.version ? {ifVersion: f.version} : {})});
    const plan = JSON.parse(out), readAt = new Date().toISOString();
    S.plan = plan; S.src.plan = {readAt}; S.planOps = []; savePlanOps();
    if (S.db) { try { await S.db.doc('cache/plan').set({sig: hashStr(out), readAt, plan}); } catch {} }
    planMsg = {cls: 'ok', text: `Saved to OneDrive at ${fmtTime(Date.now())}, workouts.json version ${plan.meta?.version ?? '?'}.`};
  } catch (e) {
    const m = String(e?.message || '');
    planMsg = {cls: 'err', text: e?.code === 'apply' ? 'Not saved: the plan file changed and some edits no longer fit (' + m + '). Discard them or adjust and save again.'
      : e?.code === 'conflict' || /version|conflict|412|precondition|changed since/i.test(m) ? 'Not saved: workouts.json changed at the same moment. Press Save again; your edits are applied to the newest version.'
      : /not_in_manifest|approval|consent|denied|forbidden|403/i.test((e?.code || '') + m) ? 'Not saved: writing to OneDrive was not allowed. Allow the Microsoft 365 write access for this page when asked, then save again.'
      : 'Not saved: ' + mcpErrText(e).replace(/^Could not read OneDrive/, 'OneDrive refused the write') + '.'};
  } finally {
    planSaving = false;
    $('#fit')._key = null; renderPlan();
  }
}
/* Drag to reorder (pointer events, so it works with touch), arrow keys on the handle as the keyboard way. */
let drag = null;
function rowIds(list){ return [...list.querySelectorAll(':scope > .ex')].map(r => r.dataset.id); }
function commitOrder(list){
  const s = list.dataset.s, ids = rowIds(list);
  const cur = itemIds(planView().sessions[s].items);
  if (ids.join('|') === cur.join('|')) return;
  opOrder(s, ids); planMsg = null; $('#fit')._key = null; renderPlan();
}
$('#fit').addEventListener('pointerdown', e => {
  const h = e.target.closest('.drag'); if (!h || e.button !== 0) return;
  const row = h.closest('.ex'), list = row?.parentElement; if (!list?.dataset.s) return;
  e.preventDefault(); h.setPointerCapture(e.pointerId);
  drag = {h, row, list, id: e.pointerId, timer: null, y: e.clientY};
  row.classList.add('dragging');
  drag.timer = setInterval(() => { if (!drag) return; if (drag.y < 70) window.scrollBy(0, -12); else if (drag.y > innerHeight - 70) window.scrollBy(0, 12); }, 30);
});
$('#fit').addEventListener('pointermove', e => {
  if (!drag || e.pointerId !== drag.id) return;
  drag.y = e.clientY;
  const others = [...drag.list.querySelectorAll(':scope > .ex')].filter(r => r !== drag.row);
  const before = others.find(r => { const b = r.getBoundingClientRect(); return e.clientY < b.top + b.height / 2; });
  if (before) { if (drag.row.nextElementSibling !== before) drag.list.insertBefore(drag.row, before); }
  else if (drag.list.lastElementChild !== drag.row) drag.list.appendChild(drag.row);
});
function endDrag(e){
  if (!drag || (e && e.pointerId !== drag.id)) return;
  const {row, list, timer} = drag; clearInterval(timer); drag = null;
  row.classList.remove('dragging');
  commitOrder(list);
}
$('#fit').addEventListener('pointerup', endDrag);
$('#fit').addEventListener('pointercancel', endDrag);
$('#fit').addEventListener('keydown', e => {
  const h = e.target.closest('.drag'); if (!h || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
  e.preventDefault();
  const row = h.closest('.ex'), list = row.parentElement;
  if (e.key === 'ArrowUp' && row.previousElementSibling) list.insertBefore(row, row.previousElementSibling);
  else if (e.key === 'ArrowDown' && row.nextElementSibling) list.insertBefore(row.nextElementSibling, row);
  else return;
  const id = row.dataset.id, s = list.dataset.s;
  commitOrder(list);
  document.querySelector(`#fit .ex-list[data-s="${CSS.escape(s)}"] .ex[data-id="${CSS.escape(id)}"] .drag`)?.focus();
});
const planKey = () => [S.cache.plan?.sig || (S.plan ? JSON.stringify(S.plan).length : 0), planDay, S.src.plan?.readAt, S.src.plan?.err, S.loaded.plan, localISO(), JSON.stringify(S.planOps), !!S.mcp, tDate(), S.acts.length + (S.acts[S.acts.length - 1]?.date || ''), S.loaded.garmin].join('|');
function renderPlan(){
  const el = $('#fit');
  const P = planView();
  const key = planKey();
  if (el._key === key && el.childElementCount) return;
  el._key = key;
  if (!P) {
    el.innerHTML = `<h2>Fitness plan</h2><div class="empty" style="margin-top:14px">${S.loaded.plan ? (S.src.plan?.err ? 'The plan could not be read: ' + esc(S.src.plan.err) + '.' : 'The plan has not been read yet.') + ' The page reads workouts.json from your OneDrive health folder through the Microsoft 365 connector.' : 'Loading the plan'}</div>`;
    return;
  }
  const today = DKEYS[new Date().getDay()];
  if (!planDay) planDay = today;
  const sched = Array.isArray(P.schedule) ? P.schedule : [];
  const dayItems = d => (sched.find(x => x.day === d)?.items) || [];
  const ph = curPhase(P), g = P.goals || {}, fm = g.four_mijl || {};
  const nextTest = (P.test_runs || []).find(t => t.date >= localISO());
  const tdISO = tDate(), tdKey = DKEYS[new Date(dayMs(tdISO)).getDay()], tdToday = tdISO === localISO();
  const tdName = tdToday ? 'today' : fmtDay(dayMs(tdISO), {weekday: 'short', day: 'numeric', month: 'short'});
  const mins = (P.daily_minimums || []).filter(m => !Array.isArray(m.days) || m.days.includes(tdKey));
  const tk = S.ticks[tdISO] || {};
  const tickCount = d => Object.entries(S.ticks[d] || {}).filter(([k, v]) => v === true).length;
  const wk0 = weekStart(dayMs(tdISO)), todayISO = localISO();
  const strip = Array.from({length: 7}, (_, i) => localISO(new Date(wk0 + i * DAY))).map((d, i) => { const fut = d > todayISO; return `<button type="button" data-tdate="${d}" aria-pressed="${d === tdISO}" class="d-${i + 1}${d === todayISO ? ' is-today' : ''}"${fut ? ' disabled' : ''} aria-label="${esc(fmtDay(dayMs(d), {weekday: 'long', day: 'numeric', month: 'long'}))}${d === todayISO ? ', today' : ''}"><span class="wd">${esc(fmtDay(dayMs(d), {weekday: 'short'}))}</span><span class="dn">${esc(fmtDay(dayMs(d), {day: 'numeric'}))}</span><span class="tc${tickCount(d) ? '' : ' none'}">${tickCount(d) || ''}</span></button>`; }).join('');
  const slug = minSlug;
  const selItems = dayItems(planDay);
  const sessions = selItems.filter(i => i.type === 'session' && P.sessions?.[i.ref]);
  const daysUntil = d => Math.round((dayMs(d) - dayMs(localISO())) / DAY);
  const used = {};
  for (const s of Object.values(P.sessions || {})) for (const it of s.items || []) (used[it.ex] = used[it.ex] || []).includes(s.title) || used[it.ex].push(s.title);
  el.innerHTML = `<div class="sec-h"><h2>Fitness plan</h2><span class="small muted">${esc(lastRead('plan'))}</span><button class="btn" type="button" id="p-refresh">Refresh</button></div>
  <div class="cols3">
    <div class="a-plan">
      <h3>Planned today <span class="h-sub">${esc(DNAMES[today])}</span></h3>
      <ul class="plan-items">${dayItems(today).map(it => planLi(P, it, true)).join('') || '<li class="muted">Nothing planned.</li>'}</ul>
    </div>
    <div class="a-run">
      <h3>Running</h3>
      <div class="card run-card">
        <div class="rc-goal"><span class="rc-k">Goal</span><b>4 Mijl in ${esc(fm.target || '–')}</b>${fm.race_date ? `<span class="rc-big">${daysUntil(fm.race_date)}<small> days to go</small></span>` : ''}<span class="small muted">${fm.race_date ? esc(fmtDay(dayMs(fm.race_date), {day:'numeric', month:'short', year:'numeric'})) + ', ' : ''}best so far ${esc(fm.pb || '–')}</span></div>
        ${runLevels(P, ph)}
        ${nextTest ? `<div><span class="rc-k">Next test run, in ${daysUntil(nextTest.date)} days</span><b>${esc(nextTest.target)}</b></div>` : ''}
      </div>
    </div>
    <div class="a-done">
      <h3>Done ${esc(tdName)} <span class="stamp tk-stamp">${tickStamp()}</span></h3>
      <div class="tick-days" role="group" aria-label="Day to log"><button type="button" class="tk-nav" data-tweek="-1" aria-label="Previous week" title="Previous week"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg></button>${strip}<button type="button" class="tk-nav" data-tweek="1" aria-label="Next week" title="Next week"${wk0 + 7 * DAY > dayMs(todayISO) ? ' disabled' : ''}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg></button></div>
      ${(() => { const all = doneItems(P, dayItems(tdKey)), li = d => tickLi(d.key, d.label, d.planned ? 'planned ' + (tdToday ? 'today' : 'that day') : '', tk, d.ic), st = all.filter(d => d.key.startsWith('w-')), ot = all.filter(d => !d.key.startsWith('w-')); return `<div class="tk-grp">Workout</div><ul class="ticks">${st.map(li).join('')}</ul><div class="tk-grp">Cardio</div><ul class="ticks">${ot.map(li).join('')}</ul>`; })()}
    </div>
    <div class="a-mins">
      <h3>Daily minimums${tdToday ? '' : ' <span class="h-sub">' + esc(tdName) + '</span>'} <span class="stamp tk-stamp">${tickStamp()}</span>${planEditable() ? `<button class="pen-btn" type="button" data-minedit aria-label="Edit the daily minimums" title="Edit the daily minimums">${icon('pencil')}</button>` : ''}</h3>
      <ul class="ticks">${mins.map(m => tickLi(slug(m.habit), m.habit, m.target || '', tk, null, minIcon(m.habit))).join('') || '<li class="muted">None that day.</li>'}</ul>
    </div>
  </div>
  <div class="sec-h band-gap"><h2>Week plan</h2></div>
  <div class="days" role="group" aria-label="Day">${['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].map(d => `<button type="button" data-day="${d}" aria-pressed="${d === planDay}" class="d-${['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].indexOf(d) + 1}${d === today ? ' today' : ''}"><span class="dh"><b>${esc(DNAMES[d])}</b>${d === today ? '<span class="dtoday">Today</span>' : ''}</span>${dayItems(d).map(i => `<span class="dl t-${itemType(P, i)}">${icon(itemType(P, i))}<span>${esc(shortLabel(P, i))}</span></span>`).join('') || '<span class="dl t-rest muted">Free</span>'}</button>`).join('')}</div>
  <h3 style="margin-bottom:8px">${esc(DNAMES[planDay])}${planEditable() ? `<button class="pen-btn" type="button" data-dayedit="${esc(planDay)}" aria-label="Edit ${esc(DNAMES[planDay])}" title="Edit this day">${icon('pencil')}</button>` : ''}</h3>
  ${(() => { const rest = selItems.filter(it => !(it.type === 'session' && P.sessions?.[it.ref])); return rest.length ? `<ul class="plan-items">${rest.map(it => planLi(P, it)).join('')}</ul>` : selItems.length ? '' : '<ul class="plan-items"><li class="muted">Nothing planned.</li></ul>'; })()}
  ${sessions.map(i => { const s = P.sessions[i.ref]; return `<div class="sess${planReorder[i.ref] ? ' reorder' : ''}"><div class="sec-h" style="margin-bottom:8px"><h3 class="sess-t"><span class="sess-ic t-${itemType(P, i)}">${icon(itemType(P, i))}</span>${esc(dispTitle(s.title))}</h3><span class="small muted">${esc([s.duration, i.time].filter(Boolean).join(', '))}</span>${planEditable() ? `<button class="pen-btn" type="button" data-reorder="${esc(i.ref)}" aria-pressed="${!!planReorder[i.ref]}" aria-label="Edit ${esc(dispTitle(s.title))}" title="Edit this workout: move exercises, make an alternative the main one">${icon('pencil')}</button>` : ''}<button class="btn exp-all" type="button" data-expand="${esc(i.ref)}" aria-pressed="${!!planExpand[i.ref]}" title="Expand or collapse the details of this workout" aria-label="Expand or collapse the details of ${esc(dispTitle(s.title))}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 8l5 5 5-5M7 14l5 5 5-5"/></svg></button></div>${s.warmup ? `<div class="sess-note"><b>Warm-up</b><p>${esc(s.warmup)}</p></div>` : ''}<div class="ex-list" data-s="${esc(i.ref)}">${(s.items || []).map((it, j, arr) => exRow(P, it, i.ref, itemIds(arr)[j], used)).join('')}</div>${s.after ? `<div class="sess-note"><b>Afterwards</b><p>${esc(s.after)}</p></div>` : ''}</div>`; }).join('')}
  ${targetsHtml(P)}
  ${planEditable() ? '' : '<p class="small muted" style="margin-top:28px">Read-only here: editing needs the Microsoft 365 connector.</p>'}  <div id="plan-bar-host">${planBar()}</div>`;
  watchFigures(el);
}
/* Drawings loop while on screen (closed "alternatives" panels and hidden tabs are not on screen). */
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
const figIO = 'IntersectionObserver' in window ? new IntersectionObserver(entries => {
  if (!window.Figures) return;
  for (const en of entries) {
    const zoomed = !!en.target.closest('.zoom');
    if (en.isIntersecting && (!reduceMotion.matches || zoomed)) window.Figures.animate(en.target); else window.Figures.stop(en.target);
  }
}) : null;
function watchFigures(root){
  if (!figIO) return;
  figIO.disconnect();
  for (const svg of root.querySelectorAll('svg[data-fig]')) figIO.observe(svg);
}
function el_fitReset(){ $('#fit')._key = null; renderPlan(); }
const planExpand = {}, planReorder = {};
let tickDate = null;
const tDate = () => tickDate && tickDate <= localISO() ? tickDate : localISO();
async function setTickDate(d){
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || d > localISO()) return;
  tickDate = d === localISO() ? null : d;
  if (S.db && !S.ticks[d]) { try { const s = await S.db.doc('ticks/' + d).get(); if (s.exists) S.ticks[d] = s.data(); } catch {} }
  $('#fit')._key = null; renderPlan();
}
function tickStamp(){
  const at = S.ticks[tDate()]?.updatedAt;
  return at && !isNaN(Date.parse(at)) ? '(last saved ' + fmtTime(Date.parse(at)) + ')' : '';
}
$('#fit').addEventListener('click', e => {
  const d = e.target.closest('button[data-day]'); if (d) { planDay = d.dataset.day; renderPlan(); document.querySelector('#fit .days').scrollIntoView({block: 'nearest'}); return; }
  if (e.target.closest('#p-refresh')) { loadOneDrive(true); return; }
  if (e.target.closest('[data-runjump]')) {
    const open = () => { const d = document.querySelector('#fit details.run-tile'); if (d) { d.open = true; d.scrollIntoView({behavior: 'smooth', block: 'start'}); } };
    const t = DKEYS[new Date().getDay()]; if (planDay !== t) { planDay = t; el_fitReset(); }
    open(); return;
  }
  const rb = e.target.closest('[data-reorder]');
  if (rb) { const r = rb.dataset.reorder; planReorder[r] = !planReorder[r]; rb.setAttribute('aria-pressed', String(planReorder[r])); rb.closest('.sess').classList.toggle('reorder', !!planReorder[r]); return; }
  const de = e.target.closest('[data-dayedit]'); if (de) { dayDialog(de.dataset.dayedit); return; }
  if (e.target.closest('[data-minedit]')) { minsDialog(); return; }
  const ex = e.target.closest('[data-expand]');
  if (ex) { const r = ex.dataset.expand; planExpand[r] = !planExpand[r]; for (const d of ex.closest('.sess').querySelectorAll('details.how')) d.open = planExpand[r]; ex.setAttribute('aria-pressed', String(planExpand[r])); return; }
  if (e.target.closest('#plan-save')) { savePlan(); return; }
  const td = e.target.closest('[data-tdate]'); if (td) { setTickDate(td.dataset.tdate); return; }
  const tw = e.target.closest('[data-tweek]'); if (tw && !tw.disabled) { const x = new Date(dayMs(tDate())); x.setDate(x.getDate() + 7 * +tw.dataset.tweek); let n = localISO(x); if (n > localISO()) n = localISO(); setTickDate(n); return; }
  if (e.target.closest('#plan-discard')) { S.planOps = []; savePlanOps(); planMsg = null; el_fitReset(); return; }
  const mk = e.target.closest('.mk-main');
  if (mk) { opSwap(mk.dataset.ex, mk.dataset.alt); planMsg = null; el_fitReset(); return; }
  const z = e.target.closest('[data-zoom]');
  if (z) {
    const host = z.closest('.alt') || z.closest('.ex'); if (!host) return;
    const on = host.classList.toggle('zoom');
    z.setAttribute('aria-pressed', String(on)); z.setAttribute('aria-label', on ? 'Shrink the drawing' : 'Enlarge the drawing');
    const svg = z.querySelector('svg[data-fig]');
    if (svg && window.Figures && reduceMotion.matches) { if (on) window.Figures.animate(svg); else window.Figures.stop(svg); }
  }
});
$('#fit').addEventListener('input', e => {
  const i = e.target.closest('input.ed'); if (!i) return;
  const row = i.closest('.ex'); opSet(row.dataset.s, row.dataset.id, i.dataset.f, i.value.trim());
  planMsg = null; updatePlanBar(); $('#fit')._key = planKey();
});
$('#fit').addEventListener('change', async e => {
  const c = e.target.closest('input[data-tick]'); if (!c || !S.db) return;
  const date = tDate(), prev = S.ticks[date], cur = {...(prev || {})}; cur[c.dataset.tick] = c.checked;
  cur.date = date; cur.updatedAt = new Date().toISOString();
  S.ticks[date] = cur;
  try { await S.db.doc('ticks/' + date).set(cur); }
  catch { c.checked = !c.checked; S.ticks[date] = prev; }
  for (const st of document.querySelectorAll('.tk-stamp')) st.textContent = tickStamp();
  const b = document.querySelector(`#fit [data-tdate="${date}"]`);
  if (b) { const n = Object.entries(cur).filter(([k, v]) => v === true).length; let s = b.querySelector('.tc'); if (n && !s) { s = document.createElement('span'); s.className = 'tc'; b.appendChild(s); } if (s) { if (n) s.textContent = n; else s.remove(); } }
});
$('#fit').addEventListener('change', e => { if (e.target.id === 'tk-date') setTickDate(e.target.value); });
$('#fit').addEventListener('click', e => { const i = e.target.closest('.tk-older')?.querySelector('input'); if (i && e.target !== i) { try { i.showPicker(); } catch { i.focus(); } } });

/* ---------- OneDrive via the Microsoft 365 connector ---------- */
const OD_ROOT = 'file:///17DCB4DD624545F0/Documenten/health/';
const OD_FILES = {plan: 'workouts.json', cardio: 'logs/cardio.csv', daily: 'logs/daily.csv'};
const MS = 'Microsoft 365';
function hashStr(t){ let h = 5381; for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0; return (h >>> 0).toString(36) + ':' + t.length; }
function mcpErrText(e){
  const c = e?.code;
  if (c === 'needs_reauth') return 'Microsoft 365 needs to be reconnected in claude.ai Settings, Connectors';
  if (c === 'server_not_connected') return 'Microsoft 365 is not connected in claude.ai Settings, Connectors';
  if (c === 'not_in_manifest' || c === 'approval_required' || c === 'consent_required') return 'OneDrive access was not allowed for this page';
  if (c === 'held_export') return e.message || 'Connectors are not available on this page';
  if (c === 'server_unavailable') return 'OneDrive did not answer, try Refresh later';
  return 'Could not read OneDrive (' + (c || 'error') + ')';
}
async function readOd(rel){ return readUri(OD_ROOT + rel); }
async function readUri(uri){
  let page = 1, out = '';
  for (let guard = 0; guard < 10; guard++) {
    const input = {uri}; if (page > 1) input.startPage = page;
    const r = await S.mcp.callTool(MS, 'read_resource', input, {cache: false});
    let t = (r.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
    const m = t.match(/\n?\[(?:page|truncated)[^\]]*startPage=(\d+)[^\]]*\]\s*$/);
    t = t.replace(/\n?\[(?:page|truncated)[^\]]*\]\s*$/, '');
    if (page > 1) t = t.slice(t.indexOf('\n') + 1);
    out += (out && !out.endsWith('\n') ? '\n' : '') + t;
    if (!m) break; page = +m[1];
  }
  return out;
}
let odBusy = false;
async function loadOneDrive(manual){
  if (!S.mcp) { for (const k of Object.keys(OD_FILES)) S.src[k] = {...(S.src[k] || {}), err: 'connectors are not available in this view'}; S.loaded.garmin = true; S.loaded.plan = true; renderAll(); return; }
  if (odBusy) return; odBusy = true;
  for (const b of document.querySelectorAll('#g-refresh,#p-refresh,#vt-refresh')) { b.disabled = true; b.textContent = 'Reading'; }
  for (const [key, rel] of Object.entries(OD_FILES)) {
    try {
      const text = await readOd(rel);
      let data;
      if (key === 'plan') { data = JSON.parse(text); if (!data || typeof data !== 'object' || !data.schedule) throw {code: 'parse', message: 'workouts.json has an unexpected shape'}; }
      else { const rows = parseCsv(text); if (!rows.length) throw {code: 'parse'}; data = {cols: rows[0], rows: rows.slice(1)}; }
      for (let w = 0; w < 25 && S.db && !S.loaded.cache; w++) await new Promise(r => setTimeout(r, 200));
      const sig = hashStr(text), readAt = new Date().toISOString(), old = S.cache[key];
      applySource(key, data, readAt);
      S.src[key] = {readAt};
      if (S.db && S.loaded.cache && (!old || old.sig !== sig)) {
        try { await S.db.doc('cache/' + key).set(key === 'plan' ? {sig, readAt, plan: data} : {sig, readAt, cols: data.cols, rows: data.rows}); } catch {}
      } else if (S.db && S.loaded.cache && old && manual) {
        try { await S.db.doc('cache/' + key).update({readAt}); } catch {}
      }
    } catch (e) {
      S.src[key] = {...(S.src[key] || {}), err: e?.code === 'parse' ? 'the file could not be parsed' : mcpErrText(e)};
    }
  }
  odBusy = false;
  for (const b of document.querySelectorAll('#g-refresh,#p-refresh,#vt-refresh')) { b.disabled = false; b.textContent = 'Refresh'; }
  S.loaded.garmin = true; S.loaded.plan = true;
  renderAll();
}
function applySource(key, data, readAt){
  if (key === 'plan') S.plan = data;
  else if (key === 'cardio') S.acts = actsFromRows(data.cols, data.rows);
  else if (key === 'daily') S.days = daysFromRows(data.cols, data.rows);
  if (readAt && !S.src[key]?.readAt) S.src[key] = {...(S.src[key] || {}), readAt};
}

/* ---------- Garmin sync button (fires the cloud sync task) ---------- */
$('#g-sync').addEventListener('click', async () => {
  const b = $('#g-sync');
  if (!S.mcp || !S.garminTrigger) return;
  b.disabled = true; b.textContent = 'Starting';
  try {
    await S.mcp.callTool('Claude Code Remote', 'fire_trigger', {trigger_id: S.garminTrigger});
    b.textContent = 'Sync started';
    $('#g-src').textContent = 'Garmin sync started. New data shows here after it finishes, usually within a few minutes.';
    let n = 0; const t = setInterval(() => { n++; loadOneDrive(false); if (n >= 3) { clearInterval(t); b.disabled = false; b.textContent = 'Sync Garmin now'; } }, 180000);
  } catch (e) {
    b.disabled = false; b.textContent = 'Sync Garmin now';
    $('#g-src').textContent = e?.code === 'not_in_manifest' || e?.code === 'approval_required' ? 'Starting the sync was not allowed for this page.' : e?.code === 'blocked_by_policy' ? 'Starting tasks is not available from this page.' : 'Could not start the sync (' + (e?.code || 'error') + ').';
  }
});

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

/* ---------- body stats (stable values: height, wingspan, ...) in db config/body ---------- */
function renderBody(){
  const el = $('#body-stats'); if (!el) return;
  const fs = Array.isArray(S.body?.fields) ? S.body.fields : [];
  el.innerHTML = fs.length ? fs.map(f => `<div class="card stat"><div class="small muted">${esc(f.label)}</div><div class="v num" style="font-size:22px">${esc(f.value || '–')} <small>${esc(f.value ? f.unit || '' : '')}</small></div>${f.note ? `<div class="d">${esc(f.note)}</div>` : ''}</div>`).join('')
    : `<div class="empty" style="grid-column:1/-1">${S.loaded.body ? 'No body stats yet. Use ' + (document.documentElement.dataset.skin === 'classic' ? 'the cogwheel' : 'the Edit menu') + ' to add height, wingspan and so on.' : 'Loading'}</div>`;
}
function bodyDialog(){
  let list = (Array.isArray(S.body?.fields) ? S.body.fields : []).map(f => ({...f}));
  const rows = () => list.map((f, i) => `<div class="bd-row"><label>Name<input class="b-l" data-i="${i}" type="text" maxlength="40" value="${esc(f.label)}"></label><label>Value<input class="b-v" data-i="${i}" type="text" maxlength="30" value="${esc(f.value || '')}"></label><label>Unit<input class="b-u" data-i="${i}" type="text" maxlength="12" value="${esc(f.unit || '')}"></label><label class="bd-note">Note<input class="b-n" data-i="${i}" type="text" maxlength="80" value="${esc(f.note || '')}"></label><button class="btn" type="button" data-rm="${i}">Remove</button></div>`).join('');
  openDialog(`<h2 id="dlg-h">Body stats</h2><p class="small muted">Values that barely change. Add any you like.</p><div id="b-rows">${rows()}</div>
    <div class="actions"><button class="btn" type="button" id="b-add">Add a stat</button></div>
    <div class="actions"><button class="btn primary" type="button" id="b-save">Save</button><button class="btn" type="button" id="b-cancel">Cancel</button><span class="msg" id="b-msg"></span></div>`, d => {
    const sync = () => { for (const [c, k] of [['b-l', 'label'], ['b-v', 'value'], ['b-u', 'unit'], ['b-n', 'note']]) for (const i of d.querySelectorAll('.' + c)) list[+i.dataset.i][k] = i.value; };
    const redraw = () => { d.querySelector('#b-rows').innerHTML = rows(); };
    d.querySelector('#b-rows').addEventListener('click', e => { const b = e.target.closest('[data-rm]'); if (!b) return; sync(); list.splice(+b.dataset.rm, 1); redraw(); });
    d.querySelector('#b-add').addEventListener('click', () => { sync(); list.push({key: '', label: '', value: '', unit: 'cm'}); redraw(); const ls = d.querySelectorAll('.b-l'); ls[ls.length - 1]?.focus(); });
    d.querySelector('#b-cancel').addEventListener('click', closeDialog);
    d.querySelector('#b-save').addEventListener('click', async () => {
      sync();
      const used = new Set(), out = [];
      for (const f of list) {
        const label = f.label.trim(); if (!label) continue;
        let key = f.key || label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'stat';
        while (used.has(key)) key += '2';
        used.add(key); out.push({key, label, value: f.value.trim(), unit: (f.unit || '').trim(), ...(f.note?.trim() ? {note: f.note.trim()} : {})});
      }
      try { await S.db.doc('config/body').set({fields: out, updatedAt: new Date().toISOString()}); S.body = {fields: out}; renderBody(); closeDialog(); }
      catch { d.querySelector('#b-msg').textContent = 'Could not save.'; }
    });
  });
}
document.addEventListener('click', e => { if (e.target.closest('[data-bodyedit]') && S.db) bodyDialog(); });
document.addEventListener('click', e => {
  const tpj = e.target.closest('[data-tpjump]');
  if (tpj) {
    const t = DKEYS[new Date().getDay()]; planDay = t; location.hash = 'fitness';
    setTimeout(() => {
      el_fitReset();
      const ref = tpj.dataset.ref, ty = tpj.dataset.tpjump;
      let tgt = null;
      if (ty === 'session' && ref) tgt = document.querySelector(`#fit [data-expand="${CSS.escape(ref)}"]`)?.closest('.sess');
      else if (ty === 'run') { tgt = document.querySelector('#fit details.run-tile'); if (tgt) tgt.open = true; }
      else tgt = document.querySelector('#fit .plan-items:not(.a-plan .plan-items)');
      (tgt || document.querySelector('#fit .days'))?.scrollIntoView({behavior: 'smooth', block: 'start'});
    }, 80);
    return;
  }
});

/* ---------- finance ---------- */
/* Reads "Financieel overzicht 2027.xlsx" (sheets 1-4) as text through the Microsoft 365 connector and shows it with
   Niels's own rules: yearly costs are NOT part of the monthly budget; they are paid from the December payment
   (winstdeling) and the May holiday pay. Read-only: the spreadsheet stays the place to edit. */
const FIN_URI = 'file:///17DCB4DD624545F0/Documenten/Administratie/00 Financieel overzicht/Financieel overzicht 2027.xlsx';
const FIN_WEB = 'https://onedrive.live.com?cid=17DCB4DD624545F0&id=17DCB4DD624545F0!sa0a1091382c643df855081f8b7a73d91';
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const eur0 = v => (v < 0 ? '−€' : '€') + Math.abs(Math.round(v)).toLocaleString('en-GB');
const eur2 = v => (v < 0 ? '−€' : '€') + Math.abs(v).toLocaleString('en-GB', {minimumFractionDigits: 2, maximumFractionDigits: 2});

/* ---- parse the connector's workbook text ---- */
function parseWorkbookText(text){
  const sheets = {}, stored = {};
  let cur = null, mode = 'rows', st = null;
  for (const line of String(text).split('\n')) {
    let m;
    if ((m = line.match(/^## Sheet: (.+?) — /))) { cur = sheets[m[1]] = []; mode = 'rows'; continue; }
    if (line.startsWith('## Stored values')) { cur = null; mode = 'stored'; continue; }
    if (mode === 'stored') {
      if ((m = line.match(/^Sheet (.+):$/))) st = stored[m[1]] = {};
      else if (st && (m = line.match(/^([A-Z]{1,3})(\d+): ≈?(.+)$/))) st[m[1] + m[2]] = m[3];
      continue;
    }
    if (!cur) continue;
    if (line === 'Formulas:') { mode = 'formulas'; continue; }
    if (mode === 'formulas') continue;
    if ((m = line.match(/^\[(\d+) empty rows?\]$/))) { for (let i = 0; i < +m[1]; i++) cur.push([]); continue; }
    cur.push(line.split('\t'));
  }
  return {sheets, stored};
}
function num(s){
  if (s == null) return null;
  let t = String(s).trim();
  if (t === '-' || t === '–') return 0;
  if (!t) return null;
  const neg = /^[-−]/.test(t) || /^\(.*\)$/.test(t);
  t = t.replace(/[€\s,()]/g, '').replace(/^[-−]/, '');
  const pct = t.endsWith('%');
  let n = parseFloat(pct ? t.slice(0, -1) : t);
  if (!isFinite(n)) return null;
  if (pct) n /= 100;
  return neg ? -n : n;
}
const colLetter = i => String.fromCharCode(65 + i);
function parseFinance(text){
  const {sheets, stored} = parseWorkbookText(text);
  const posts = sheets['Mijn posten'], inst = sheets['Instellingen'], bel = sheets['Beleggen'];
  if (!posts || !inst) throw {code: 'parse', message: 'expected sheets were not found'};
  const cell = (sheet, rows, r, c) => { const sv = stored[sheet]?.[colLetter(c) + (r + 1)]; return sv != null ? num(sv) : num(rows[r]?.[c]); };
  // Mijn posten: four lists
  const lists = {incM: [], expM: [], expY: [], incY: []};
  const SEC = [[/^Inkomsten per maand/i, 'incM'], [/^Uitgaven per maand/i, 'expM'], [/^Uitgaven per jaar/i, 'expY'], [/^Inkomsten per jaar/i, 'incY']];
  let sec = null, cols = null;
  posts.forEach((row, r) => {
    const a = (row[0] || '').trim();
    if (!a) return;
    const hit = SEC.find(([re]) => re.test(a));
    if (hit) { sec = hit[1]; cols = null; return; }
    if (a === 'Omschrijving') { cols = {}; row.slice(0, 10).forEach((h, i) => { cols[h.trim().toLowerCase()] = i; }); return; }
    if (!sec || !cols) return;
    const g = k => { const i = Object.keys(cols).find(h => h.startsWith(k)); return i == null ? '' : (row[cols[i]] || '').trim(); };
    const amount = cell('Mijn posten', posts, r, cols['bedrag'] ?? 1);
    if (amount == null) return;
    const month = parseInt(g('betaalmaand'), 10);
    lists[sec].push({name: a, amount, cat: g('categorie'), month: month >= 1 && month <= 12 ? month : null, certainty: g('zekerheid'), note: g('opmerking')});
  });
  // Instellingen: label -> value, plus key dates
  const kv = {}, dates = [];
  let inDates = false;
  inst.forEach((row, r) => {
    const a = (row[0] || '').trim(); if (!a) return;
    if (/^Belangrijke data/i.test(a)) { inDates = true; return; }
    if (inDates) { dates.push({label: a, note: (row[2] || '').trim()}); return; }
    const v = cell('Instellingen', inst, r, 1);
    if (v != null) kv[a] = v;
  });
  const find = re => { const k = Object.keys(kv).find(x => re.test(x)); return k ? kv[k] : null; };
  let etf = null;
  (bel || []).forEach((row, r) => { if (/^Maandelijkse inleg/i.test((row[0] || '').trim())) etf = cell('Beleggen', bel, r, 1); });
  return {
    lists, dates, etf,
    savings: find(/^Spaarsaldo/i), checking: find(/^Betaalrekening/i), savingsRate: find(/^Spaarrente/i),
    bufferMonths: find(/^Buffer/i), debt: find(/^Huidige schuld/i), debtRate: find(/^Rente/i),
    japan: find(/^Japan-reis/i), japanMonth: find(/^Maand Japan/i), car: find(/^Nieuwe auto/i), carMonths: find(/^Maanden tot aankoop/i)
  };
}

/* ---- the model ---- */
function model(F){
  const sum = a => a.reduce((s, x) => s + x.amount, 0);
  const incM = sum(F.lists.incM), expM = sum(F.lists.expM), surplus = incM - expM;
  const unsure = F.lists.incM.filter(x => /onzeker/i.test(x.certainty));
  const etf = F.etf || 0;
  const expY = sum(F.lists.expY), incY = sum(F.lists.incY);
  // Yearly pot: December income funds the next year's yearly bills; other yearly income adds in its month.
  const sure = x => !/onzeker/i.test(x.certainty || '');
  const decIn = F.lists.incY.filter(x => x.month === 12 && sure(x)), unsureY = F.lists.incY.filter(x => !sure(x));
  let bal = sum(decIn), fromSurplus = 0, coveredUntil = 0;
  const months = MONTHS.map((label, i) => {
    const m = i + 1;
    const ins = F.lists.incY.filter(x => x.month === m && m !== 12 && sure(x)), outs = F.lists.expY.filter(x => x.month === m);
    bal += sum(ins) - sum(outs);
    let topUp = 0;
    if (bal < 0) { topUp = -bal; fromSurplus += topUp; bal = 0; }
    else if (outs.length) coveredUntil = m;
    return {m, label, ins, outs, bal, topUp};
  });
  const noMonth = F.lists.expY.filter(x => !x.month);
  // If the salary stops, the December payment stops too, so the buffer counts the yearly bills per month.
  const buffer = (F.bufferMonths || 0) * (expM + expY / 12);
  const debtInterest = (F.debt || 0) * (F.debtRate || 0) / 12;
  const duoPay = F.lists.expM.find(x => /duo/i.test(x.name))?.amount || 0;
  return {incM, expM, surplus, unsure, unsureY, etf, toSavings: surplus - etf, expY, incY, decIn, months, fromSurplus, coveredUntil, noMonth, buffer, debtInterest, duoPay};
}

/* Yearly bills in the coming month(s), for the bell. */
function upcomingBills(F, now = new Date()){
  if (!F) return [];
  const out = [];
  for (const add of [0, 1]) {
    const d = new Date(now.getFullYear(), now.getMonth() + add, 1), m = d.getMonth() + 1;
    const bills = F.lists.expY.filter(x => x.month === m);
    if (bills.length) out.push({ym: d.getFullYear() + '-' + String(m).padStart(2, '0'), label: d.toLocaleDateString('en-GB', {month: 'long', year: 'numeric'}), bills, total: bills.reduce((s, x) => s + x.amount, 0), current: add === 0});
  }
  return out;
}

/* ---- render ---- */
function renderFinance(){
  const el = $('#fin'); if (!el) return;
  const F = S.fin, src = S.src.finance || {};
  const srcLine = `From OneDrive Administratie, Financieel overzicht 2027.xlsx${src.readAt ? ', read ' + fmtWhen(Date.parse(src.readAt)) : ''}${src.err ? ', ' + src.err : ''}`;
  const head = `<div class="sec-h"><h2>Finance</h2><span class="small muted">${esc(srcLine)}</span><a class="btn" href="${FIN_WEB}" target="_blank" rel="noopener noreferrer">Open in OneDrive</a><button class="btn" type="button" id="f-refresh">Refresh</button></div>`;
  if (!F) { el.innerHTML = head + `<div class="empty">${S.loaded.finance ? 'The spreadsheet could not be read' + (src.err ? ': ' + esc(src.err) : '') + '.' : 'Loading'}</div>`; return; }
  const M = model(F);
  const key = JSON.stringify([src.readAt, src.err, M.incM, M.expM, M.expY, new Date().getMonth()]);
  if (el._key === key && el.childElementCount) return;
  el._key = key;
  const tile = (label, v, d) => `<div class="card stat"><div class="small muted">${esc(label)}</div><div class="v num">${esc(v)}</div><div class="d">${d}</div></div>`;
  const up = upcomingBills(F);
  const freeSavings = (F.savings || 0) - M.buffer - (F.japan || 0);
  const cats = {};
  for (const x of F.lists.expM) cats[x.cat || 'Overig'] = (cats[x.cat || 'Overig'] || 0) + x.amount;
  const catBars = Object.entries(cats).sort((a, b) => b[1] - a[1]).map(([label, v]) => ({label, v}));
  const listRows = (items, showMonth) => items.map(x => `<tr><td>${esc(x.name)}${x.note ? `<div class="small muted">${esc(x.note)}</div>` : ''}</td>${showMonth ? `<td>${x.month ? MONTHS[x.month - 1] : '?'}</td>` : ''}<td>${esc(x.certainty || '')}</td><td class="n">${eur2(x.amount)}</td></tr>`).join('');
  const potMonths = M.months.filter(mo => mo.ins.length || mo.outs.length);
  el.innerHTML = head + `
  <div class="fin-tiles">
    ${tile('Left over per month', eur0(M.surplus), `${eur0(M.incM)} in, ${eur0(M.expM)} out${M.unsure.length ? `. Includes ${esc(M.unsure.map(x => x.name + ' ' + eur0(x.amount)).join(', '))} (uncertain)` : ''}`)}
    ${tile('After ETF', eur0(M.toSavings), `${eur0(M.etf)} to the ETF, the rest to savings`)}
    ${tile('Yearly costs', eur0(M.expY), `Paid from the December payment and holiday pay, not from the monthly budget`)}
    ${tile('Savings', eur0(F.savings || 0), `Buffer goal ${eur0(M.buffer)} (${esc(String(F.bufferMonths || 0))} months of costs, yearly bills included)${F.japan ? `, Japan ${eur0(F.japan)} set aside` : ''}. Free: ${eur0(freeSavings)}`)}
  </div>
  ${up.length ? `<div class="card fin-next"><b>Coming up:</b> ${up.map(u => `${esc(u.label)}: ${esc(u.bills.map(b => b.name.replace(/\s*\([a-z][^)]*\)$/, '') + ' ' + eur0(b.amount)).join(', '))} (${eur0(u.total)})`).join('. ')}</div>` : ''}
  <div class="cols2 band-gap">
    <div>
      <h3 style="margin-bottom:6px">Yearly pot</h3>
      <p class="small muted" style="margin:0 0 10px">Starts with the December money (${esc(M.decIn.map(x => x.name.replace(/\s*\([a-z][^)]*\)$/, '') + ' ' + eur0(x.amount)).join(', ')) || 'none'}), plus other yearly income in its month.${M.unsureY.length ? ` Not counted because uncertain: ${esc(M.unsureY.map(x => x.name.replace(/\s*\([a-z][^)]*\)$/, '') + ' ' + eur0(x.amount)).join(', '))}.` : ''}</p>
      <table class="fin-pot"><thead><tr><th>Month</th><th>Bills and income</th><th class="n">Pot after</th></tr></thead><tbody>
      ${potMonths.map(mo => `<tr><td>${mo.label}</td><td>${mo.outs.map(b => `<div>${esc(b.name.replace(/\s*\([a-z][^)]*\)$/, ''))} <span class="muted">−${eur0(b.amount)}</span></div>`).join('')}${mo.ins.map(b => `<div>${esc(b.name.replace(/\s*\([a-z][^)]*\)$/, ''))} <span class="muted">+${eur0(b.amount)}</span></div>`).join('')}${mo.topUp ? `<div class="fin-short">${eur0(mo.topUp)} from that month's surplus</div>` : ''}</td><td class="n">${eur0(mo.bal)}</td></tr>`).join('')}
      </tbody></table>
      <p class="small" style="margin:8px 0 0">${M.fromSurplus > 0 ? `The December money covers the bills ${M.coveredUntil ? 'through ' + new Date(2027, M.coveredUntil - 1, 1).toLocaleDateString('en-GB', {month: 'long'}) : 'for none of the months'}. After that, ${eur0(M.fromSurplus)} a year has to come out of the monthly surplus.` : 'The December money and holiday pay cover all yearly bills.'}${M.noMonth.length ? ` No pay month set for: ${esc(M.noMonth.map(x => x.name).join(', '))}.` : ''}</p>
    </div>
    <div>
      <h3 style="margin-bottom:6px">Monthly costs by category</h3>
      <table class="fin-cat"><tbody>${catBars.map(b => `<tr><td>${esc(b.label)}</td><td class="bar"><span style="width:${(100 * b.v / catBars[0].v).toFixed(1)}%"></span></td><td class="n">${eur0(b.v)}</td></tr>`).join('')}</tbody></table>
      <h3 style="margin:22px 0 6px">DUO study debt</h3>
      <div class="card"><b>${eur0(F.debt || 0)}</b> at ${fmtV((F.debtRate || 0) * 100, 2)}%. You pay ${eur2(M.duoPay)} a month; interest is about ${eur2(M.debtInterest)}${M.duoPay < M.debtInterest ? `, so the debt grows by about ${eur0(M.debtInterest - M.duoPay)} a month` : ''}.</div>
      ${F.car || F.japan ? `<h3 style="margin:22px 0 6px">Goals</h3><div class="card">${F.japan ? `<div>Japan trip ${eur0(F.japan)}${F.japanMonth ? ', ' + MONTHS[F.japanMonth - 1] + ' 2027' : ''}: set aside from savings.</div>` : ''}${F.car ? `<div style="margin-top:6px">Car ${eur0(F.car)} in ${esc(String(F.carMonths || '?'))} months: ${eur0(F.car / (F.carMonths || 1))} a month needed; ${eur0(M.toSavings)} goes to savings each month now.</div>` : ''}</div>` : ''}
    </div>
  </div>
  <div class="sec-h band-gap"><h2>All items</h2></div>
  <div class="cols2">
    <div><h3 style="margin-bottom:6px">Monthly income</h3><div class="scroll"><table><thead><tr><th>Item</th><th>Certainty</th><th class="n">Amount</th></tr></thead><tbody>${listRows(F.lists.incM)}</tbody></table></div>
      <h3 style="margin:18px 0 6px">Yearly income</h3><div class="scroll"><table><thead><tr><th>Item</th><th>Month</th><th>Certainty</th><th class="n">Amount</th></tr></thead><tbody>${listRows(F.lists.incY, true)}</tbody></table></div></div>
    <div><h3 style="margin-bottom:6px">Monthly costs</h3><div class="scroll"><table><thead><tr><th>Item</th><th>Certainty</th><th class="n">Amount</th></tr></thead><tbody>${listRows(F.lists.expM)}</tbody></table></div>
      <h3 style="margin:18px 0 6px">Yearly costs</h3><div class="scroll"><table><thead><tr><th>Item</th><th>Month</th><th>Certainty</th><th class="n">Amount</th></tr></thead><tbody>${listRows(F.lists.expY, true)}</tbody></table></div></div>
  </div>
  ${F.dates.length ? `<div class="sec-h band-gap"><h2>Dates to remember</h2></div><ul class="plan-items">${F.dates.map(d => `<li><b>${esc(d.label)}</b>${d.note ? `<div class="small muted">${esc(d.note)}</div>` : ''}</li>`).join('')}</ul>` : ''}
  <p class="small muted" style="margin-top:28px">Read-only. Edit the spreadsheet in Excel; this tab picks up changes on the next refresh (every 30 minutes while open).</p>`;
}

let finBusy = false;
async function loadFinance(manual){
  if (finBusy) return;
  if (!S.mcp) { S.src.finance = {...(S.src.finance || {}), err: 'connectors are not available in this view'}; S.loaded.finance = true; renderFinance(); return; }
  finBusy = true;
  const b = $('#f-refresh'); if (b) { b.disabled = true; b.textContent = 'Reading'; }
  try {
    const r = await S.mcp.callTool(MS, 'read_resource', {uri: FIN_URI, startPage: 1, endPage: 4}, {cache: false});
    const text = (r.content || []).filter(x => x.type === 'text').map(x => x.text).join('\n');
    const fin = parseFinance(text);
    if (!fin.lists.incM.length || !fin.lists.expM.length) throw {code: 'parse'};
    for (let w = 0; w < 25 && S.db && !S.loaded.cache; w++) await new Promise(r => setTimeout(r, 200));
    const sig = hashStr(text), readAt = new Date().toISOString(), old = S.cache.finance;
    S.fin = fin; S.src.finance = {readAt};
    if (S.db && S.loaded.cache && (!old || old.sig !== sig)) { try { await S.db.doc('cache/finance').set({sig, readAt, fin}); } catch {} }
    else if (S.db && S.loaded.cache && old && manual) { try { await S.db.doc('cache/finance').update({readAt}); } catch {} }
  } catch (e) {
    S.src.finance = {...(S.src.finance || {}), err: e?.code === 'parse' ? 'the spreadsheet layout was not recognised' : mcpErrText(e)};
  }
  finBusy = false;
  S.loaded.finance = true;
  const el = $('#fin'); if (el) el._key = null;
  renderFinance(); renderBell();
}
document.addEventListener('click', e => { if (e.target.closest('#f-refresh')) loadFinance(true); });

/* ---------- routing ---------- */
function route(){
  const h = location.hash.slice(1) || 'overview';
  let v = 'overview', tab = null, id = null;
  if (h === 'health' || h === 'fitness' || h === 'finance' || h === 'japanese') v = h;
  else if (TAB_TASK[h]) { v = 'task'; tab = h; id = TAB_TASK[h]; }
  else if (h === 'news' || h.startsWith('news-')) { v = 'task'; tab = 'news'; id = h.startsWith('news-') ? h.slice(5) : (newsIds().includes(S.newsLast) ? S.newsLast : newsDefault()); }
  else if (h.startsWith('task-')) { v = 'task'; id = h.slice(5); tab = Object.keys(TAB_TASK).find(k => TAB_TASK[k] === id) || (newsIds().includes(id) ? 'news' : null); }
  S.newsTab = tab === 'news'; if (S.newsTab) S.newsLast = id;
  if (id) { if (id !== S.taskId) { S.taskId = id; S.runId = null; } loadTaskHistory(S.taskId); }
  S.view = v;
  for (const s of document.querySelectorAll('.view')) s.hidden = s.id !== 'v-' + v;
  $('#v-task .back').hidden = !!tab;
  for (const a of document.querySelectorAll('nav a')) { if (a.dataset.v === (tab || v)) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); }
  closeBell();
  renderView();
  if (v !== 'overview') window.scrollTo(0, 0);
}
function renderView(){
  if (S.view === 'task') renderTaskDetail();
  else if (S.view === 'health') { renderHealth(); renderBody(); renderActivity(); }
  else if (S.view === 'fitness') renderPlan();
  else if (S.view === 'finance') renderFinance();
  else if (S.view === 'japanese') window.LDJa?.render();
}
function renderTodayPlan(){
  const el = $('#today-plan'); if (!el) return;
  const P = S.plan;
  if (!P) { el.innerHTML = `<li class="muted small">${S.loaded.plan ? 'Plan not available' : 'Loading'}</li>`; return; }
  const d = DKEYS[new Date().getDay()];
  const items = (P.schedule || []).find(x => x.day === d)?.items || [];
  el.innerHTML = items.map(it => { const l = itemLine(P, it); return `<li><button type="button" class="tp-go" data-tpjump="${esc(it.type)}" data-ref="${esc(it.ref || '')}"><span class="kind">${esc(l.kind)}</span>${esc(l.text)}</button></li>`; }).join('') || '<li class="muted small">Nothing planned</li>';
}
function renderAll(){ renderStrip(); renderTasks(); renderStats(); renderTodayPlan(); renderView(); renderBell(); }

/* ---------- notifications (bell) ---------- */
/* Shows what needs attention: failed or missed tasks, unread reports from the inbox and social tasks,
   and any run record that carries an "attention" list. Read state is shared through db config/seen. */
const TAB_TASK = {inbox: 'daily-inbox-check', social: 'weekly-social-events-report'};
/* News tab: reports that all look the same. A task doc with news: true joins the list; "arch" is the OneDrive folder with its saved reports. */
const NEWS = {
  'market-open-report': {dir: 'Market', re: /^(\d{4}-\d{2}-\d{2})-open\.md$/},
  'daily-market-report': {dir: 'Market', re: /^(\d{4}-\d{2}-\d{2})-(?:close|daily)\.md$/},
  'weekly-market-report': {dir: 'Market', re: /^(\d{4}-\d{2}-\d{2})-weekly\.md$/},
  'ai-news-report': {dir: 'AI news', re: /^(\d{4}-\d{2}-\d{2})\.md$/}
};
const newsIds = () => { const ids = Object.keys(NEWS); for (const t of S.tasks) if (t.news && !ids.includes(t.id)) ids.push(t.id); return ids; };
const newsDefault = () => { let best = null, at = '';
  for (const id of newsIds()) { const r = runsFor(id)[0]; if (r && String(r.startedAt) > at) { at = String(r.startedAt); best = id; } }
  return best || newsIds()[0]; };
S.newsArch = {}; S.odBody = {}; S.newsDir = {};
async function loadNewsArchive(id){
  const cfg = NEWS[id]; if (!cfg || !S.mcp || S.newsArch[id] !== undefined) return;
  S.newsArch[id] = null;
  try {
    const txt = await (S.newsDir[cfg.dir] = S.newsDir[cfg.dir] || readUri('file:///17DCB4DD624545F0/Claude Reports/' + cfg.dir));
    const out = [];
    for (const m of txt.matchAll(/([^\s()]+\.md) \(file, \d+ bytes\) (file:\/\/\/[^\s]+?)(?=\d{4}-\d{2}-\d{2}[-.]|\s|$)/g)) { const d = cfg.re.exec(m[1]); if (d) out.push({name: m[1], date: d[1], uri: m[2]}); }
    S.newsArch[id] = out;
  } catch { S.newsArch[id] = []; }
  if (S.view === 'task' && S.newsTab) { if (S.taskId === id) renderTaskDetail(); else renderNewsSel(); }
}
async function loadOdBody(uri){
  if (S.odBody[uri] !== undefined) return; S.odBody[uri] = null;
  try { S.odBody[uri] = await readUri(uri); } catch (e) { S.odBody[uri] = '__error__'; }
  if (S.view === 'task') renderTaskDetail();
}
function renderNewsSel(){
  const el = $('#news-sel'); el.hidden = !S.newsTab; if (!S.newsTab) return;
  el.innerHTML = newsIds().map(id => { const t = S.tasks.find(x => x.id === id); if (!t) return ''; const st = taskState(t), r = st.runs[0]; loadNewsArchive(id);
    const a = (S.newsArch[id] || [])[0] ? [...S.newsArch[id]].sort((x, y) => y.date.localeCompare(x.date))[0] : null;
    const last = r ? runWhen(r) : a ? fmtDay(dayMs(a.date), {weekday: 'short', day: 'numeric', month: 'short'}) : 'No reports yet';
    return `<a href="#news-${esc(id)}"${id === S.taskId ? ' aria-current="page"' : ''}><span class="dot s-${esc(st.s)}" aria-hidden="true"></span><b>${esc(t.name)}</b><small>${esc(last)}</small></a>`; }).join('');
}
const ATTN_TASKS = new Set(Object.values(TAB_TASK));
const taskHref = id => { const tab = Object.keys(TAB_TASK).find(k => TAB_TASK[k] === id); return '#' + (tab || 'task-' + id); };
function markSeen(upd){
  let changed = false;
  for (const [k, v] of Object.entries(upd)) if (v && (!seen[k] || seen[k] < v)) { seen[k] = v; changed = true; }
  if (!changed) return;
  store.set('ld.seen', seen);
  if (S.db) S.db.doc('config/seen').set({...seen}).catch(() => {});
}
function attentionItems(){
  const out = [];
  for (const t of S.tasks) {
    const st = taskState(t), last = st.last, at = last ? Date.parse(last.finishedAt || last.startedAt) : st.prev;
    if (st.s === 'error' || st.s === 'missed') out.push({level: 'bad', title: t.name + (st.s === 'missed' ? ': run missed' : ': failed'), text: st.s === 'missed' ? st.label : (last?.error || last?.summary || ''), href: taskHref(t.id), at: st.s === 'missed' ? null : at, sortAt: at, seenKey: st.s === 'missed' ? `miss:${t.id}:${st.prev}` : `err:${t.id}:${last.id}`});
    const its = runItems(last);
    for (const x of its) if (!S.done[itemKey(t.id, x.id)]) out.push({level: 'warn', title: x.title, text: [t.name, dueText(x.due)].filter(Boolean).join(', '), href: taskHref(t.id), sortAt: 1, seenKey: 'todo:' + itemKey(t.id, x.id)});
    if (!last || !st.isNew) continue;
    const extra = Array.isArray(last.attention) ? last.attention.filter(a => a && typeof a.text === 'string').slice(0, 5) : [];
    if (extra.length) for (const [n, a] of extra.entries()) out.push({seenKey: `att:${t.id}:${last.id}:${n}`, level: 'warn', title: t.name, text: a.text, href: isHttps(a.url) ? a.url : taskHref(t.id), ext: isHttps(a.url), at});
    else if (!its.length && ATTN_TASKS.has(t.id) && (last.status === 'ok' || last.status === 'warning')) out.push({seenKey: `new:${t.id}:${last.id}`, level: 'new', title: t.name, text: last.summary || last.title || 'New report', href: taskHref(t.id), at});
  }
  for (const u of upcomingBills(S.fin)) {
    const k = 'bill:' + u.ym;
    out.push({level: 'warn', title: 'Yearly bills ' + (u.current ? 'this month' : 'next month') + ', ' + eur0(u.total), text: u.bills.map(b => b.name.replace(/\s*\([a-z][^)]*\)$/, '') + ' ' + eur0(b.amount)).join(', '), href: '#finance', seenKey: k, sortAt: 0});
  }
  out.push(...(window.LDJa?.attention() || []));
  return out.filter(i => !i.seenKey || !seen[i.seenKey]).sort((a, b) => (a.level === 'bad' ? 0 : 1) - (b.level === 'bad' ? 0 : 1) || (b.sortAt || b.at || 0) - (a.sortAt || a.at || 0));
}
function renderBell(){
  const items = (S.loaded.tasks && S.loaded.runs) || S.loaded.failed ? attentionItems() : [];
  const n = $('#bell-n'); n.hidden = !items.length; n.textContent = items.length > 9 ? '9+' : String(items.length);
  $('#bell').setAttribute('aria-label', items.length ? `Notifications, ${items.length} need attention` : 'Notifications, nothing needs attention');
  const pop = $('#bell-pop'); if (pop.hidden) return;
  pop.innerHTML = `<div class="bp-h"><b>Needs attention</b>${items.length ? '<button type="button" class="linkish" id="bell-read">Mark all read</button>' : ''}</div>`
    + (items.length ? `<ul>${items.map(i => `<li><a href="${esc(i.href)}"${i.seenKey ? ` data-seen="${esc(i.seenKey)}"` : ''}${i.ext ? ' target="_blank" rel="noopener noreferrer"' : ''}><span class="dot ${i.level === 'bad' ? 's-error' : i.level === 'warn' ? 's-warn' : 's-ok'}"></span><span><span class="bt">${esc(i.title)}</span><span class="bs" style="display:block">${esc(i.text)}</span>${i.at ? `<span class="bs">${esc(fmtWhen(i.at))}</span>` : ''}</span></a>${i.seenKey ? `<button type="button" class="bell-eye" data-eye="${esc(i.seenKey)}" aria-label="Mark read: ${esc(i.title)}" title="Mark read">${icon('eye', 'gi')}</button>` : ''}</li>`).join('')}</ul>` : '<div class="empty">Nothing needs your attention.</div>');
}
function closeBell(){ const p = $('#bell-pop'); if (!p.hidden) { p.hidden = true; $('#bell').setAttribute('aria-expanded', 'false'); } }
$('#bell').addEventListener('click', e => {
  e.stopPropagation();
  const p = $('#bell-pop'), open = p.hidden;
  p.hidden = !open; $('#bell').setAttribute('aria-expanded', String(open));
  renderBell();
  if (open) {
    const r = $('#bell').getBoundingClientRect(), w = p.offsetWidth, vw = document.documentElement.clientWidth;
    p.style.left = Math.max(12, Math.min(r.right - w, vw - w - 12)) + 'px';
    p.style.top = (r.bottom + 8) + 'px';
  }
});
$('#bell-pop').addEventListener('click', e => {
  e.stopPropagation();
  const eye = e.target.closest('button[data-eye]');
  if (eye) { markSeen({[eye.dataset.eye]: new Date().toISOString()}); renderBell(); return; }
  if (e.target.closest('#bell-read')) {
    const upd = {}; for (const t of S.tasks) { const l = runsFor(t.id)[0]; if (l) upd[t.id] = l.finishedAt || l.startedAt; }
    for (const u of upcomingBills(S.fin)) upd['bill:' + u.ym] = new Date().toISOString();
    for (const i of attentionItems()) if (i.seenKey) upd[i.seenKey] = new Date().toISOString();
    markSeen(upd); renderTasks(); renderStrip(); renderBell(); return;
  }
  const a = e.target.closest('a');
  if (a) { if (a.dataset.seen) { markSeen({[a.dataset.seen]: new Date().toISOString()}); renderBell(); } if (a.getAttribute('href') === location.hash) route(); closeBell(); }
});
document.addEventListener('click', closeBell);
window.addEventListener('resize', closeBell);
window.addEventListener('scroll', closeBell, {passive: true});
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeBell(); });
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
const pending = new Set(['tasks', 'runs', 'health', 'goals', 'links', 'cfg', 'cache']);
let slowTimer = null;
const docs = snap => snap.docs.map(d => ({id: d.id, ...d.data()}));
async function start(){
  renderAll(); route();
  if (!window.claude || typeof window.claude.use !== 'function') { S.loaded.failed = true; banner('This page needs to be opened on claude.ai to load your data.'); loadOneDrive(false); loadFinance(false); return; }
  slowTimer = setTimeout(() => banner('Your data can’t be reached yet. It will appear when the connection comes back.'), 10000);
  let db = null;
  try { db = await window.claude.use('db'); } catch { db = null; }
  if (!db) {
    clearTimeout(slowTimer); S.loaded.failed = true; banner('The dashboard database is not available in this view. Open it on claude.ai while signed in.'); renderAll();
    try { S.mcp = await window.claude.use('mcp'); } catch { S.mcp = null; }
    loadOneDrive(false); loadFinance(false); return;
  }
  S.db = db;
  window.LDJa?.init(db, () => { renderBell(); });
  // A task doc with hidden: true is left off the dashboard entirely (list, strip, bell, sounds); its runs stay in the db.
  sub(db.collection('tasks'), 'tasks', s => { const all = docs(s); S.hiddenTasks = new Set(all.filter(t => t.hidden).map(t => t.id)); S.tasks = all.filter(t => !t.hidden); if (S.unsynced) syncTasks(); if (S.mcp && S.tasks.some(t => t.local && !S.local[t.id])) loadLocalTasks(); });
  sub(db.collection('runs').orderBy('startedAt', 'desc').limit(500), 'runs', s => {
    for (const ch of (s.docChanges ? s.docChanges() : [])) {
      if (ch.type === 'removed') continue;
      const r = ch.doc.data(); const end = Date.parse(r.finishedAt || r.startedAt);
      if (S.hiddenTasks?.has(r.taskId || ch.doc.id.split('--')[0])) continue;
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
  sub(db.collection('cache'), 'cache', s => {
    for (const d of s.docs) {
      const v = d.data(); S.cache[d.id] = v;
      if (S.src[d.id]?.readAt && S.src[d.id].readAt >= (v.readAt || '')) continue;
      if (d.id === 'plan' && v.plan) applySource('plan', v.plan, v.readAt);
      else if ((d.id === 'cardio' || d.id === 'daily') && Array.isArray(v.cols)) applySource(d.id, {cols: v.cols, rows: v.rows || []}, v.readAt);
      else if (d.id === 'finance' && v.fin) { S.fin = v.fin; S.src.finance = {...(S.src.finance || {}), readAt: v.readAt}; S.loaded.finance = true; }
    }
    if (s.docs.length) { S.loaded.garmin = true; S.loaded.plan = true; }
  });
  sub(db.collection('ticks').where('date', '>=', localISO(new Date(Date.now() - 14*DAY))), 'ticks', s => {
    for (const d of s.docs) S.ticks[d.id] = d.data();
    const tk = S.ticks[tDate()] || {};
    for (const c of document.querySelectorAll('#fit input[data-tick]')) c.checked = !!tk[c.dataset.tick];
    for (const st of document.querySelectorAll('.tk-stamp')) st.textContent = tickStamp();
    renderStrip();
  });
  sub(db.collection('done'), 'done', s => { const m = {}; for (const d of s.docs) m[d.id] = d.data(); S.done = m; });
  sub(db.doc('config/body'), 'body', s => { S.body = s.exists ? s.data() : {fields: []}; renderBody(); });
  sub(db.doc('config/costs'), 'costs', s => { S.costs = s.exists ? s.data() : null; });
  sub(db.doc('config/seen'), 'seen', s => {
    const d = s.exists ? s.data() : {}; let changed = false;
    for (const [k, v] of Object.entries(d)) if (typeof v === 'string' && (!seen[k] || seen[k] < v)) { seen[k] = v; changed = true; }
    if (changed) store.set('ld.seen', seen);
  });
  sub(db.doc('config/garmin'), 'cfgGarmin', s => { const d = s.exists ? s.data() : {}; S.garminTrigger = typeof d.triggerId === 'string' && /^trig_[A-Za-z0-9]+$/.test(d.triggerId) ? d.triggerId : null; });
  try { S.mcp = await window.claude.use('mcp'); } catch { S.mcp = null; }
  loadOneDrive(false); loadFinance(false); loadTriggers(); loadLocalTasks();
  // Changes made in the Claude app show up when you come back to the page, or within 5 minutes.
  const freshTriggers = () => { if (!document.hidden && Date.now() - trigAt > 30000) loadTriggers(); };
  setInterval(freshTriggers, 60000);
  document.addEventListener('visibilitychange', freshTriggers); window.addEventListener('focus', freshTriggers);
  setInterval(freshTriggers, 5 * 60000);
  setInterval(() => { if (!document.hidden) { loadOneDrive(false); loadFinance(false); loadLocalTasks(); } }, 30 * 60000);
}
setInterval(() => { renderStrip(); renderTasks(); if (S.view === 'task') renderTaskDetail(); }, 60000);
buildMeasInputs();
start();
}
