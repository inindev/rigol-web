'use strict';
const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const HDIV = 12, VDIV = 8;                       // grid of the DS1000Z screen
const CNT = 25, MID = 127;                       // waveform bytes: 25 counts per division, 127 is center
const css = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const COL = [null, css('--c1'), css('--c2'), css('--c3'), css('--c4')], TRIG = css('--trig');
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// ---------- numbers ----------
const PRE = [[1e9, 'G'], [1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n'], [1e-12, 'p']];
function eng(v, unit, digits = 3) {
  if (v == null || !isFinite(v) || Math.abs(v) > 1e30) return '—';
  if (Math.abs(v) < 1e-13) return '0 ' + unit;
  const a = Math.abs(v) * (1 + 1e-9);
  const [m, p] = PRE.find(([m]) => a >= m) || PRE[PRE.length - 1];
  return +(v / m).toPrecision(digits) + ' ' + p + unit;
}
function parseEng(s) {                            // "1.5m", "20 us", "-3" -> number, else null
  const m = s.trim().replace('−', '-').match(/^([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)\s*([GMkKmuµnp]?)\s*(?:V|s|A|W)?$/);
  if (!m) return null;
  const k = { G: 1e9, M: 1e6, k: 1e3, K: 1e3, m: 1e-3, u: 1e-6, 'µ': 1e-6, n: 1e-9, p: 1e-12, '': 1 }[m[2]];
  return +m[1] * k;
}
function steps(lo, hi) {
  const r = [];
  for (let e = -9; e <= 4; e++) for (const m of [1, 2, 5]) { const v = +(m + 'e' + e); if (v >= lo * .999 && v <= hi * 1.001) r.push(v); }
  return r;
}
const TSTEPS = steps(5e-9, 50);
const vsteps = ch => steps(1e-3, 10).map(v => +(v * get(`CHAN${ch}:PROB`)).toPrecision(6));
function stepFrom(list, cur, dir) {
  if (dir > 0) return list.find(v => v > cur * 1.001) ?? cur;
  return [...list].reverse().find(v => v < cur * .999) ?? cur;
}

// ---------- state: what the scope reports, plus edits it has not confirmed yet ----------
let server = {}, info = {}, frame = { st: '', w: {} }, meas = {}, online = false, ready = false;
const pending = new Map();                       // key -> {v, seq, t}
let seq = Date.now(), outbox = new Map(), sending = false, undo = [], lastEdit = { sig: '', t: 0 };
let sel = +localStorage.sel || 1;
const get = k => pending.has(k) ? pending.get(k).v : server[k];
const on = ch => get(`CHAN${ch}:DISP`) === 1;

function set(changes, { record = true } = {}) {
  if (!online || !ready || busy()) return;
  const old = {}; let any = false;
  for (const [k, v] of Object.entries(changes)) if (get(k) !== v) { old[k] = get(k); any = true; }
  if (!any) return;
  if (record) {                                  // one drag or scroll burst is one undo step
    const sig = Object.keys(changes).join(), now = Date.now();
    if (sig !== lastEdit.sig || now - lastEdit.t > 1000) undo.push(old);
    if (undo.length > 50) undo.shift();
    lastEdit = { sig, t: now };
  }
  seq++;
  for (const k in old) { pending.set(k, { v: changes[k], seq, t: Date.now() }); outbox.set(k, changes[k]); }
  flush(); refresh();
}
async function flush() {
  if (sending || !outbox.size) return;
  sending = true;
  const body = { set: Object.fromEntries(outbox), seq }; outbox = new Map();
  await post(body);
  sending = false; flush();
}
async function post(body) {
  try {
    const r = await fetch('api', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) flash((await r.json()).error);
  } catch { /* the event stream reports the lost connection */ }
}
const act = a => online && post({ act: a });
function doUndo() {
  if (busy()) return;
  const u = undo.pop(); if (!u) return;
  lastEdit.sig = '';
  set(u, { record: false }); refresh();
}
let flashT;
function flash(msg) { const a = $('#alert'); a.textContent = msg; a.hidden = false; clearTimeout(flashT); flashT = setTimeout(refresh, 4000); }

const es = new EventSource('events');
es.addEventListener('state', e => {
  const d = JSON.parse(e.data);
  online = d.online; ready = d.ready; server = d.s; info = d;
  for (const [k, p] of pending) if (d.ack >= p.seq || Date.now() - p.t > 6000) pending.delete(k);
  for (const x of d.errors || []) flash(x);
  refresh();
});
es.addEventListener('frame', e => {
  const d = JSON.parse(e.data), w = {};
  for (const c in d.w) w[c] = { ...d.w[c], d: Uint8Array.from(atob(d.w[c].d), x => x.charCodeAt(0)) };
  const was = busy(); frame = { st: d.st, w }; if (was !== busy()) refresh(); status(); draw();
});
es.addEventListener('meas', e => { meas = JSON.parse(e.data); showMeas(); });
es.onopen = () => sendMeas();
es.onerror = () => { online = false; info = { error: 'The local server is not running. Start server.py again; this page reconnects by itself.' }; refresh(); };

// ---------- actions ----------
const busy = () => frame.st === 'AUTOSET';                  // settings are unknown until autoscale ends
const stopped = () => frame.st === 'STOP';
function runStop() { act(stopped() ? 'run' : 'stop'); }
function tstep(d) { const v = stepFrom(TSTEPS, get('TIM:MAIN:SCAL'), d); set({ 'TIM:MAIN:SCAL': v }); }
function vstep(ch, d) { const k = `CHAN${ch}:SCAL`; set({ [k]: stepFrom(vsteps(ch), get(k), d) }); }
function select(ch) { if (sel !== ch) { sel = ch; localStorage.sel = ch; if (cur) initCursors(); } refresh(); }
function toggle(ch) { const t = !on(ch); set({ [`CHAN${ch}:DISP`]: t ? 1 : 0 }); if (t) select(ch); }
const trigCh = () => { const m = /^CHAN(\d)$/.exec(get('TRIG:EDG:SOUR') || ''); return m && get('TRIG:MODE') === 'EDGE' ? +m[1] : 0; };
function levelMid() {
  const c = trigCh(), w = frame.w[c]; if (!w || !w.d.length) return flash('Turn on the trigger channel to find its middle level.');
  let lo = 255, hi = 0; for (const b of w.d) { if (b < lo) lo = b; if (b > hi) hi = b; }
  set({ 'TRIG:EDG:LEV': w2v(w, (lo + hi) / 2) });
}

// ---------- controls ----------
for (let c = 1; c <= 4; c++) {
  const d = document.createElement('section'); d.className = 'card ch'; d.dataset.ch = c; d.style.setProperty('--c', `var(--c${c})`);
  d.innerHTML = `<div class="chead"><button class="badge" title="Show or hide (${c})">CH${c}</button><span class="offtxt">Off</span>
   <div class="step"><button data-d="-1" aria-label="CH${c} fewer volts per division">−</button><select class="vdiv" aria-label="CH${c} volts per division"></select><button data-d="1" aria-label="CH${c} more volts per division">+</button></div></div>
   <div class="more">
   <div class="row"><label>Position</label><input class="num off" aria-label="CH${c} position" spellcheck="false"><button class="zero" title="Put ground at the center">Center</button></div>
   <div class="row"><label>Coupling</label><div class="seg" data-key="CHAN${c}:COUP"></div></div>
   <div class="row"><label>Probe</label><select class="probe" aria-label="CH${c} probe ratio"></select><label class="chk"><input type="checkbox" class="bwl">20 MHz limit</label><label class="chk"><input type="checkbox" class="inv">Invert</label></div></div>`;
  $('#chans').append(d);
  const q = s => d.querySelector(s), K = s => `CHAN${c}:${s}`;
  d.addEventListener('pointerdown', e => { if (on(c) && !e.target.closest('.badge')) select(c); });
  q('.badge').onclick = () => toggle(c);
  d.querySelectorAll('[data-d]').forEach(b => b.onclick = () => vstep(c, +b.dataset.d));
  q('.vdiv').onchange = e => set({ [K('SCAL')]: +e.target.value });
  numInput(q('.off'), K('OFFS'));
  q('.zero').onclick = () => set({ [K('OFFS')]: 0 });
  q('.probe').onchange = e => set({ [K('PROB')]: +e.target.value });
  q('.bwl').onchange = e => set({ [K('BWL')]: e.target.checked ? '20M' : 'OFF' });
  q('.inv').onchange = e => set({ [K('INV')]: +e.target.checked });
}
const SEG = { SOUR: [['CHAN1', 'CH1'], ['CHAN2', 'CH2'], ['CHAN3', 'CH3'], ['CHAN4', 'CH4'], ['AC', 'Line']], SLOP: [['POS', 'Rising'], ['NEG', 'Falling'], ['RFAL', 'Either']],
  SWE: [['AUTO', 'Auto'], ['NORM', 'Normal'], ['SING', 'Single']], COUP: [['DC', 'DC'], ['AC', 'AC'], ['GND', 'GND']] };
for (const s of $$('.seg')) for (const [v, t] of SEG[s.dataset.key.split(':').pop()]) {
  const b = document.createElement('button'); b.textContent = t; b.dataset.v = v;
  if (s.dataset.key === 'TRIG:SWE') b.title = { AUTO: 'Keep sweeping even without a trigger', NORM: 'Sweep only when the signal triggers', SING: 'Stop after one trigger' }[v];
  b.onclick = () => set({ [s.dataset.key]: v }); s.append(b);
}
function numInput(el, key) {
  el.dataset.num = key;
  const commit = () => { const v = parseEng(el.value); el.classList.toggle('bad', v == null); if (v != null) set({ [key]: v }); return v != null; };
  el.onkeydown = e => { if (e.key === 'Enter' && commit()) el.blur(); if (e.key === 'Escape') { el.value = el.dataset.shown; el.blur(); } e.stopPropagation(); };
  el.onfocus = () => el.select();
  el.onblur = () => { if (el.value !== el.dataset.shown) commit(); el.classList.remove('bad'); refresh(); };
}
numInput($('#tpos'), 'TIM:MAIN:OFFS'); numInput($('#tlev'), 'TRIG:EDG:LEV'); numInput($('#thold'), 'TRIG:HOLD');
$('#run').onclick = runStop; $('#single').onclick = () => act('single'); $('#force').onclick = () => act('force');
$('#undo').onclick = doUndo;
$('#auto').onclick = () => { if (online && ready && !busy()) { undo.push({ ...server }); lastEdit.sig = ''; act('auto'); refresh(); } };
$('#cursors').onclick = () => { cur ? cur = null : initCursors(); refresh(); };
$('#tzero').onclick = () => set({ 'TIM:MAIN:OFFS': 0 }); $('#thalf').onclick = levelMid;
$$('[data-step]').forEach(b => b.onclick = () => tstep(b.dataset.step === 't+' ? 1 : -1));
const bind = (id, key, num) => $(id).onchange = e => set({ [key]: num ? +e.target.value : e.target.value });
bind('#tdiv', 'TIM:MAIN:SCAL', 1); bind('#acq', 'ACQ:TYPE'); bind('#avg', 'ACQ:AVER', 1); bind('#mdep', 'ACQ:MDEP'); bind('#tcoup', 'TRIG:COUP');
$('#tnrej').onchange = e => set({ 'TRIG:NREJ': +e.target.checked });

function options(el, list, value) {               // list: [value, label]; keeps odd values visible
  if (!list.some(o => o[0] === value)) list = [...list, [value, typeof value === 'number' ? String(value) : value]];
  const sig = JSON.stringify(list);
  if (el.dataset.sig !== sig) { el.dataset.sig = sig; el.replaceChildren(...list.map(([v, t]) => new Option(t, v))); }
  if (document.activeElement !== el || +el.value !== value) el.value = value;
}
function near(list, v) { return list.find(x => Math.abs(x / v - 1) < 1e-3) ?? v; }
function status() {
  const st = frame.st;
  $('#run').textContent = stopped() ? 'Run' : 'Stop'; $('#run').classList.toggle('stopped', !stopped());
  $('#status').textContent = !online ? 'Not connected' : { TD: 'Triggered', WAIT: 'Waiting for trigger', RUN: 'Running', AUTO: 'Running, not triggered', STOP: 'Stopped', AUTOSET: 'Auto setup running, about 10 seconds' }[st] || st;
}
const MDEP = n => n === 4 || n === 3 ? [3e3, 3e4, 3e5, 3e6, 6e6] : n === 2 ? [6e3, 6e4, 6e5, 6e6, 12e6] : [12e3, 12e4, 12e5, 12e6, 24e6];
let raf;
function refresh() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); }); }
function render() {
  document.body.classList.toggle('off-line', !online || !ready);
  const a = $('#alert'), msg = !online ? info.error : '';
  if (msg) { a.textContent = msg; a.hidden = false; } else if (a.textContent === a.dataset.conn || !flashT) a.hidden = true;
  a.dataset.conn = msg || ''; if (!online) { status(); }
  if (!ready) return;
  $$('header button').forEach(b => b.disabled = !online || busy()); $('#undo').disabled = !online || busy() || !undo.length;
  for (const d of $$('.ch')) {
    const c = +d.dataset.ch, q = s => d.querySelector(s), o = on(c);
    d.classList.toggle('on', o); d.classList.toggle('sel', o && c === sel);
    q('.badge').setAttribute('aria-label', `CH${c} ${o ? 'on' : 'off'}`);
    q('.step').hidden = !o; q('.offtxt').hidden = o; q('.more').hidden = !(o && c === sel);
    const s = get(`CHAN${c}:SCAL`), list = vsteps(c);
    options(q('.vdiv'), list.map(v => [v, eng(v, 'V')]).concat(near(list, s) === s && !list.includes(s) ? [[s, eng(s, 'V')]] : []), near(list, s));
    const P = [.01, .02, .05, .1, .2, .5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000];
    options(q('.probe'), P.map(v => [v, v + '×']), near(P, get(`CHAN${c}:PROB`)));
    q('.bwl').checked = get(`CHAN${c}:BWL`) === '20M'; q('.inv').checked = get(`CHAN${c}:INV`) === 1;
  }
  options($('#tdiv'), TSTEPS.map(v => [v, eng(v, 's')]).concat(near(TSTEPS, get('TIM:MAIN:SCAL')) !== get('TIM:MAIN:SCAL') || TSTEPS.includes(get('TIM:MAIN:SCAL')) ? [] : [[get('TIM:MAIN:SCAL'), eng(get('TIM:MAIN:SCAL'), 's')]]), near(TSTEPS, get('TIM:MAIN:SCAL')));
  $('#acq').value = get('ACQ:TYPE'); $('#avg').hidden = get('ACQ:TYPE') !== 'AVER';
  options($('#avg'), [2, 4, 8, 16, 32, 64, 128, 256, 512, 1024].map(v => [v, v + '×']), get('ACQ:AVER'));
  options($('#mdep'), [['AUTO', 'Auto'], ...MDEP([1, 2, 3, 4].filter(on).length).map(v => [String(v), eng(v, 'pts')])], get('ACQ:MDEP'));
  $('#mdep').disabled = stopped(); $('#mdep').title = stopped() ? 'The scope only changes memory depth while running' : '';
  $('#srat').textContent = eng(info.srat, 'Sa/s');
  for (const el of $$('[data-num]')) if (document.activeElement !== el) { const k = el.dataset.num; el.value = el.dataset.shown = eng(get(k), /TIM|HOLD/.test(k) ? 's' : 'V', 4); }
  for (const s of $$('.seg')) for (const b of s.children) b.setAttribute('aria-pressed', get(s.dataset.key) === b.dataset.v);
  $('#tcoup').value = get('TRIG:COUP'); $('#tnrej').checked = get('TRIG:NREJ') === 1;
  const edge = get('TRIG:MODE') === 'EDGE', o = $('#trigother'); $('#trigedge').hidden = !edge; o.hidden = edge;
  if (!edge && o.dataset.m !== get('TRIG:MODE')) {
    o.dataset.m = get('TRIG:MODE'); o.textContent = `The scope is using its ${get('TRIG:MODE')} trigger, which is set on the front panel.`;
    const b = document.createElement('button'); b.textContent = 'Use edge trigger'; b.onclick = () => set({ 'TRIG:MODE': 'EDGE' }); o.append(b);
  }
  $('#cursors').setAttribute('aria-pressed', !!cur);
  status(); showMeas(); draw();
}

// ---------- measurements ----------
const M = { VPP: ['Peak to peak', 'V'], VMAX: ['Maximum', 'V'], VMIN: ['Minimum', 'V'], VAVG: ['Average', 'V'], VRMS: ['RMS', 'V'], VAMP: ['Amplitude', 'V'], VTOP: ['Top', 'V'], VBAS: ['Base', 'V'], OVER: ['Overshoot', '%'],
  FREQ: ['Frequency', 'Hz'], PER: ['Period', 's'], PDUT: ['Duty cycle', '%'], PWID: ['High time', 's'], NWID: ['Low time', 's'], RTIM: ['Rise time', 's'], FTIM: ['Fall time', 's'] };
let mlist; try { mlist = JSON.parse(localStorage.meas).filter(m => M[m.split(',')[0]]); } catch { mlist = ['FREQ,1', 'VPP,1', 'VAVG,1']; }
function sendMeas() { localStorage.meas = JSON.stringify(mlist); post({ meas: mlist }); buildMeas(); }
function buildMeas() {
  const box = $('#meas'), open = box.querySelector('details')?.open; box.replaceChildren();
  for (const m of mlist) {
    const [t, c] = m.split(','), d = document.createElement('div'); d.className = 'm'; d.dataset.m = m; d.style.setProperty('--c', `var(--c${c})`);
    d.innerHTML = `<small>CH${c} ${M[t][0]}</small><b>—</b><button aria-label="Remove CH${c} ${M[t][0]}">×</button>`;
    d.querySelector('button').onclick = () => { mlist = mlist.filter(x => x !== m); sendMeas(); }; box.append(d);
  }
  const d = document.createElement('details'); d.className = 'menu'; d.open = !!open;
  d.innerHTML = `<summary>Add measurement</summary><div class="pop"><p></p><div class="mgrid">${Object.entries(M).map(([t, [n]]) => `<button data-t="${t}">${n}</button>`).join('')}</div></div>`;
  d.querySelectorAll('[data-t]').forEach(b => b.onclick = () => { const m = `${b.dataset.t},${sel}`; mlist = mlist.includes(m) ? mlist.filter(x => x !== m) : [...mlist, m]; sendMeas(); });
  box.append(d); showMeas();
}
function showMeas() {
  for (const d of $$('.m')) { const [t, c] = d.dataset.m.split(','), v = meas[d.dataset.m];
    d.querySelector('b').textContent = !on(+c) ? 'CH off' : v == null ? '—' : M[t][1] === '%' ? (v * 100).toFixed(1) + ' %' : eng(v, M[t][1], 4); }
  const p = $('#meas .pop p'); if (p) p.textContent = `Measure CH${sel}. Select another channel to measure it instead.`;
  $$('#meas [data-t]').forEach(b => b.setAttribute('aria-pressed', mlist.includes(`${b.dataset.t},${sel}`)));
}

// ---------- plot geometry ----------
const cv = $('#cv'), g = cv.getContext('2d'); let W = 0, H = 0;
const L = 58, R = 70, T = 22, B = 24;
const pw = () => W - L - R, ph = () => H - T - B;
const t2x = t => L + ((t - get('TIM:MAIN:OFFS')) / get('TIM:MAIN:SCAL') / HDIV + .5) * pw();
const x2t = x => ((x - L) / pw() - .5) * HDIV * get('TIM:MAIN:SCAL') + get('TIM:MAIN:OFFS');
const v2y = (c, v) => T + (.5 - (v + get(`CHAN${c}:OFFS`)) / get(`CHAN${c}:SCAL`) / VDIV) * ph();
const y2v = (c, y) => (.5 - (y - T) / ph()) * VDIV * get(`CHAN${c}:SCAL`) - get(`CHAN${c}:OFFS`);
// Traces are placed by the volts and seconds they were captured with, so they follow a
// drag or zoom at once instead of waiting for the scope to catch up.
const w2v = (w, b) => (b - MID) / CNT * w.v - w.o;
const w2t = (w, i) => (i / Math.max(1200, w.d.length) - .5) * HDIV * w.t + w.p;
new ResizeObserver(() => { const r = cv.getBoundingClientRect(), d = devicePixelRatio || 1; W = r.width; H = r.height; cv.width = W * d; cv.height = H * d; g.setTransform(d, 0, 0, d, 0, 0); draw(); }).observe(cv);

let cur = null;                                   // {t:[a,b], v:[a,b]} in signal units
function initCursors() { const s = get(`CHAN${sel}:SCAL`), o = get(`CHAN${sel}:OFFS`), ts = get('TIM:MAIN:SCAL'), to = get('TIM:MAIN:OFFS'); cur = { t: [to - 2 * ts, to + 2 * ts], v: [2 * s - o, -2 * s - o] }; }

function tag(x, y, text, color, side) {           // pointed label at the plot edge
  g.font = '600 11px system-ui'; const w = Math.max(20, g.measureText(text).width + 8), s = side === 'l' ? -1 : 1;
  g.fillStyle = color; g.beginPath(); g.moveTo(x, y); g.lineTo(x + s * 6, y - 8); g.lineTo(x + s * (6 + w), y - 8); g.lineTo(x + s * (6 + w), y + 8); g.lineTo(x + s * 6, y + 8); g.fill();
  g.fillStyle = '#101416'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(text, x + s * (6 + w / 2), y + .5);
}
function draw() {
  if (!W || !ready) return;
  g.clearRect(0, 0, W, H);
  const x0 = L, x1 = W - R, y0 = T, y1 = H - B, dx = pw() / HDIV, dy = ph() / VDIV;
  g.lineWidth = 1;
  for (let i = 0; i <= HDIV; i++) { g.strokeStyle = i === HDIV / 2 ? '#46525a' : '#232b30'; const x = Math.round(x0 + i * dx) + .5; g.beginPath(); g.moveTo(x, y0); g.lineTo(x, y1); g.stroke(); }
  for (let i = 0; i <= VDIV; i++) { g.strokeStyle = i === VDIV / 2 ? '#46525a' : '#232b30'; const y = Math.round(y0 + i * dy) + .5; g.beginPath(); g.moveTo(x0, y); g.lineTo(x1, y); g.stroke(); }
  g.font = '11px system-ui'; g.fillStyle = '#9eabb3'; g.textBaseline = 'middle'; g.textAlign = 'center';
  const ts = get('TIM:MAIN:SCAL'), to = get('TIM:MAIN:OFFS');
  for (let i = 0; i <= HDIV; i += 2) g.fillText(eng(near0(to + (i - 6) * ts, ts), 's', 4), clamp(x0 + i * dx, 34, W - 34), y1 + 13);
  if (on(sel)) { const s = get(`CHAN${sel}:SCAL`), o = get(`CHAN${sel}:OFFS`), gy = v2y(sel, 0); g.fillStyle = COL[sel]; g.textAlign = 'right';
    for (let i = 0; i <= VDIV; i++) { const y = y0 + i * dy; if (Math.abs(y - gy) > 14) g.fillText(eng(near0((4 - i) * s - o, s), 'V'), x0 - 6, y); } }
  // traces, selected channel on top
  g.save(); g.beginPath(); g.rect(x0, y0, pw(), ph()); g.clip(); g.lineJoin = 'round';
  for (const c of [1, 2, 3, 4].filter(c => c !== sel).concat(sel)) {
    const w = frame.w[c]; if (!w || !on(c)) continue;
    g.strokeStyle = COL[c]; g.lineWidth = c === sel ? 1.7 : 1.2; g.beginPath();
    const X0 = t2x(w2t(w, 0)), k = t2x(w2t(w, 1)) - X0, Y0 = v2y(c, w2v(w, 0)), m = v2y(c, w2v(w, 1)) - Y0;
    for (let i = 0; i < w.d.length; i++) i ? g.lineTo(X0 + i * k, Y0 + w.d[i] * m) : g.moveTo(X0, Y0 + w.d[0] * m);
    g.stroke();
  }
  g.restore();
  const tc = trigCh();
  if (tc) { const y = clamp(v2y(tc, get('TRIG:EDG:LEV')), y0, y1); if (drag?.kind === 'lev') dash(x0, y, x1, y, TRIG); tag(x1, y, 'T ' + eng(get('TRIG:EDG:LEV'), 'V'), TRIG, 'r'); }
  for (let c = 1; c <= 4; c++) if (on(c) && c !== sel) tag(x0, clamp(v2y(c, 0), y0, y1), String(c), COL[c], 'l');
  if (on(sel)) tag(x0, clamp(v2y(sel, 0), y0, y1), sel + '  0 V', COL[sel], 'l');
  const tx = clamp(t2x(0), x0, x1); if (drag?.kind === 'pos') dash(tx, y0, tx, y1, TRIG);
  g.fillStyle = TRIG; g.beginPath(); g.moveTo(tx, y0); g.lineTo(tx - 8, y0 - 7); g.lineTo(tx - 8, y0 - 18); g.lineTo(tx + 8, y0 - 18); g.lineTo(tx + 8, y0 - 7); g.fill();
  g.fillStyle = '#101416'; g.font = '600 11px system-ui'; g.textAlign = 'center'; g.fillText('T', tx, y0 - 11.5);
  const box = $('#curbox'); box.hidden = !cur || !on(sel);
  if (!box.hidden) {
    cur.t.forEach((t, i) => { const x = t2x(t); if (x >= x0 && x <= x1) { dash(x, y0, x, y1, '#fff'); lab(x + 4, y1 - 9, 'AB'[i]); } });
    cur.v.forEach((v, i) => { const y = v2y(sel, v); if (y >= y0 && y <= y1) { dash(x0, y, x1, y, COL[sel]); lab(x0 + 5, y - 8, '12'[i]); } });
    const dt = cur.t[1] - cur.t[0], rows = [['A', eng(cur.t[0], 's', 4)], ['B', eng(cur.t[1], 's', 4)], ['B − A', eng(dt, 's', 4)], ['1/(B − A)', dt ? eng(1 / Math.abs(dt), 'Hz', 4) : '—'], ['1', eng(cur.v[0], 'V')], ['2', eng(cur.v[1], 'V')], ['1 − 2', eng(cur.v[0] - cur.v[1], 'V')]];
    box.innerHTML = rows.map(r => `<span>${r[0]}</span><span>${r[1]}</span>`).join('');
  }
}
const near0 = (v, s) => Math.abs(v) < s * 1e-6 ? 0 : v;
function dash(a, b, c, d, col) { g.strokeStyle = col; g.lineWidth = 1; g.setLineDash([5, 4]); g.beginPath(); g.moveTo(a, b); g.lineTo(c, d); g.stroke(); g.setLineDash([]); }
function lab(x, y, s) { g.font = '600 11px system-ui'; g.fillStyle = '#fff'; g.textAlign = 'left'; g.fillText(s, x, y); }

// ---------- mouse ----------
let drag = null;
const at = e => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
function hit(x, y) {
  const tc = trigCh();
  if (tc && x > W - R && Math.abs(y - clamp(v2y(tc, get('TRIG:EDG:LEV')), T, H - B)) < 12) return { kind: 'lev', c: tc };
  if (x < L) for (const c of [sel, 1, 2, 3, 4]) if (on(c) && Math.abs(y - clamp(v2y(c, 0), T, H - B)) < 10) return { kind: 'gnd', c };
  if (y < T && Math.abs(x - clamp(t2x(0), L, W - R)) < 12) return { kind: 'pos' };
  if (cur && on(sel) && x >= L && x <= W - R) {
    for (const i of [0, 1]) if (Math.abs(x - t2x(cur.t[i])) < 6) return { kind: 'ct', i };
    for (const i of [0, 1]) if (Math.abs(y - v2y(sel, cur.v[i])) < 6) return { kind: 'cv', i };
  }
  if (x >= L && x <= W - R && y >= T && y <= H - B) return { kind: 'plot' };
  return null;
}
const CURS = { lev: 'ns-resize', gnd: 'ns-resize', pos: 'ew-resize', ct: 'ew-resize', cv: 'ns-resize', plot: 'grab' };
const vres = c => get(`CHAN${c}:SCAL`) / 50;
const snap = (v, r) => +(Math.round(v / r) * r).toPrecision(9);
cv.onpointerdown = e => {
  if (!online || !ready || e.button) return;
  const [x, y] = at(e), h = hit(x, y); if (!h) return;
  document.activeElement?.blur?.(); cv.setPointerCapture(e.pointerId); lastEdit.sig = '';
  if (h.kind === 'gnd') select(h.c);
  drag = { ...h, x, y, t0: get('TIM:MAIN:OFFS'), o0: get(`CHAN${h.c || sel}:OFFS`), l0: h.c ? get('TRIG:EDG:LEV') : 0, moved: false };
};
cv.onpointermove = e => {
  const [x, y] = at(e);
  if (!drag) { cv.style.cursor = CURS[hit(x, y)?.kind] || 'default'; return; }
  const dx = x - drag.x, dy = y - drag.y;
  if (!drag.moved && Math.hypot(dx, dy) < 4) return;
  if (!drag.moved && drag.kind === 'plot') { drag.axis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y'; cv.style.cursor = drag.axis === 'x' ? 'ew-resize' : 'ns-resize'; }
  drag.moved = true;
  const ts = get('TIM:MAIN:SCAL'), dt = dx / pw() * HDIV * ts, c = drag.c || sel, dv = -dy / ph() * VDIV * get(`CHAN${c}:SCAL`);
  if (drag.kind === 'lev') set({ 'TRIG:EDG:LEV': snap(drag.l0 + dv, vres(c)) });
  else if (drag.kind === 'gnd' || drag.axis === 'y') { if (on(c)) set({ [`CHAN${c}:OFFS`]: snap(drag.o0 + dv, vres(c)) }); }
  else if (drag.kind === 'pos' || drag.axis === 'x') set({ 'TIM:MAIN:OFFS': snap(drag.t0 - dt, ts / 50) });
  else if (drag.kind === 'ct') cur.t[drag.i] = x2t(clamp(x, L, W - R));
  else if (drag.kind === 'cv') cur.v[drag.i] = y2v(sel, clamp(y, T, H - B));
  draw();
};
cv.onpointerup = cv.onpointercancel = e => {
  if (drag && !drag.moved && drag.kind === 'plot') pick(...at(e));
  drag = null; draw();
};
function pick(x, y) {                             // click selects the nearest trace
  let best = 15, ch = 0;
  for (const c in frame.w) if (on(+c)) { const w = frame.w[c];
    w.d.forEach((b, i) => { const d = Math.hypot(t2x(w2t(w, i)) - x, v2y(+c, w2v(w, b)) - y); if (d < best) { best = d; ch = +c; } }); }
  if (ch) select(ch);
}
cv.ondblclick = e => { const h = hit(...at(e)); if (h?.kind === 'gnd') set({ [`CHAN${h.c}:OFFS`]: 0 }); if (h?.kind === 'pos') set({ 'TIM:MAIN:OFFS': 0 }); if (h?.kind === 'lev') levelMid(); };
let acc = 0, accT = 0;
cv.addEventListener('wheel', e => {
  e.preventDefault(); if (!ready || drag) return;
  const now = Date.now(); if (now - accT > 250) acc = 0; accT = now;
  const d = (e.deltaY || e.deltaX) * (e.deltaMode === 1 ? 30 : 1); if (d * acc < 0) acc = 0; acc += d;
  if (Math.abs(acc) < 50) return; const dir = Math.sign(acc); acc = 0;
  e.shiftKey ? on(sel) && vstep(sel, dir) : tstep(dir);
}, { passive: false });

// ---------- keyboard and menus ----------
addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'z' && !e.shiftKey && !e.target.matches('input.num')) { e.preventDefault(); return doUndo(); }
  if (e.key === 'Escape') $$('details[open]').forEach(d => d.open = false);
  if (e.metaKey || e.ctrlKey || e.altKey || e.target.matches('input,select,summary') || !ready) return;
  if (e.key === ' ' && e.target.matches('button') && e.target.matches(':focus-visible')) return;
  const k = e.key.toLowerCase(), f = { ' ': runStop, s: () => act('single'), f: () => act('force'), c: () => $('#cursors').click(),
    arrowleft: () => tstep(-1), arrowright: () => tstep(1), arrowup: () => on(sel) && vstep(sel, -1), arrowdown: () => on(sel) && vstep(sel, 1) }[k];
  if (f) { e.preventDefault(); if (!e.repeat || k.startsWith('arrow')) f(); }
  else if (/^[1-4]$/.test(k)) !on(+k) || sel === +k ? toggle(+k) : select(+k);
});
addEventListener('pointerdown', e => $$('details[open]').forEach(d => { if (!d.contains(e.target) && !(d.closest('#meas') && e.target.closest('.ch'))) d.open = false; }));

// ---------- save ----------
function dl(blob, name) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1e4); }
$$('[data-save]').forEach(b => b.onclick = async () => {
  $('#save').open = false;
  const stamp = 'scope-' + new Date().toLocaleString('sv').replace(' ', '_').replaceAll(':', '');
  if (b.dataset.save === 'png') {
    const c = document.createElement('canvas'); c.width = cv.width; c.height = cv.height; const x = c.getContext('2d'); x.fillStyle = '#0a0d0e'; x.fillRect(0, 0, c.width, c.height); x.drawImage(cv, 0, 0);
    c.toBlob(p => dl(p, stamp + '.png'));
  } else if (b.dataset.save === 'csv') {
    const cs = [1, 2, 3, 4].filter(c => on(c) && frame.w[c]); if (!cs.length) return flash('No traces to save.');
    const ws = cs.map(c => frame.w[c]), n = Math.max(...ws.map(w => w.d.length));
    const rows = ['time_s,' + cs.map(c => `ch${c}_V`).join()];
    for (let i = 0; i < n; i++) rows.push([w2t(ws[0], i).toExponential(6), ...ws.map(w => i < w.d.length ? w2v(w, w.d[i]).toPrecision(5) : '')].join());
    dl(new Blob([rows.join('\n') + '\n'], { type: 'text/csv' }), stamp + '.csv');
  } else {
    const r = await fetch('screen'); if (!r.ok) return flash((await r.json()).error);
    dl(await r.blob(), stamp + '-screen.png');
  }
});
buildMeas();
