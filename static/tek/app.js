'use strict';
// Tek-style front end. It speaks the same protocol to server.py as the standard page in ../app.js.
const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const HDIV = 12, VDIV = 8;                       // the scope's own grid
const CNT = 25, MID = 127;                       // waveform bytes: 25 counts per division, 127 is center
const css = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const COL = [null, css('--c1'), css('--c2'), css('--c3'), css('--c4')], TRIG = css('--trig');
const CH = [1, 2, 3, 4];
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
function el(tag, props = {}, ...kids) {
  const { style, ...rest } = props, e = Object.assign(document.createElement(tag), rest);
  for (const k in style) e.style.setProperty(k, style[k]);
  e.append(...kids); return e;
}
const store = { get: (k, d) => { try { return JSON.parse(localStorage['tek.' + k]) ?? d; } catch { return d; } }, set: (k, v) => { localStorage['tek.' + k] = JSON.stringify(v); } };

// ---------- numbers ----------
const PRE = [[1e9, 'G'], [1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n'], [1e-12, 'p']];
function eng(v, unit, digits = 3) {
  if (v == null || !isFinite(v) || Math.abs(v) > 1e30) return '—';
  if (Math.abs(v) < 1e-13) return '0 ' + unit;
  const a = Math.abs(v) * (1 + 1e-9), [m, p] = PRE.find(([m]) => a >= m) || PRE[PRE.length - 1];
  return String(+(v / m).toPrecision(digits)).replace('-', '−') + ' ' + p + unit;
}
function parseEng(s) {
  const m = s.trim().replace('−', '-').match(/^([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)\s*([GMkKmuµnp]?)\s*(?:V|s|div|V\/div|s\/div)?$/);
  return m ? +m[1] * { G: 1e9, M: 1e6, k: 1e3, K: 1e3, m: 1e-3, u: 1e-6, 'µ': 1e-6, n: 1e-9, p: 1e-12, '': 1 }[m[2]] : null;
}
function steps(lo, hi) {
  const r = [];
  for (let e = -9; e <= 4; e++) for (const m of [1, 2, 5]) { const v = +(m + 'e' + e); if (v >= lo * .999 && v <= hi * 1.001) r.push(v); }
  return r;
}
const TSTEPS = steps(5e-9, 50);
const vsteps = c => steps(1e-3, 10).map(v => +(v * chan(c, 'PROB')).toPrecision(6));
function stepFrom(list, cur, dir) {
  return (dir > 0 ? list.find(v => v > cur * 1.001) : [...list].reverse().find(v => v < cur * .999)) ?? cur;
}
const tidy = v => +v.toPrecision(9);
const near0 = (v, s) => Math.abs(v) < s * 1e-6 ? 0 : v;

// ---------- state: what the scope reports, plus edits it has not confirmed yet ----------
let server = {}, info = { error: 'Connecting to the scope.' }, frame = { st: '', w: {} }, meas = {}, online = false, ready = false;
const pending = new Map();                       // key -> {v, seq, t}
let seq = Date.now(), outbox = {}, chain = Promise.resolve(), queued = false, undo = [], last = { sig: '', t: 0 };
let sel = store.get('sel', 1), focus = 'ch';      // focus: which badge is selected (ch, hor, trg, acq, or m0, m1...)
let stacked = store.get('stacked', true), sweep = store.get('sweep', 'AUTO');
const get = k => pending.has(k) ? pending.get(k).v : server[k];
const chan = (c, k) => get(`CHAN${c}:${k}`);
const on = c => chan(c, 'DISP') === 1;
const busy = () => frame.st === 'AUTOSET';       // settings are unknown until autoset ends
const live = () => online && ready && !busy();
const stopped = () => frame.st === 'STOP';

// changes are sent to the scope. expect holds what the scope will do by itself as a result, for display only.
function set(changes, { record = true, expect = {}, force = [] } = {}) {
  if (!live()) return;
  const keys = Object.keys(changes);
  if (!keys.some(k => get(k) !== changes[k])) return;
  const send = keys.filter(k => get(k) !== changes[k] || force.includes(k)), old = {};
  for (const k of [...send, ...Object.keys(expect)]) old[k] = get(k);
  if (record) {                                  // one drag or scroll burst is one undo step
    const sig = keys.join(), now = Date.now();
    if (sig !== last.sig || now - last.t > 1000) undo.push(old);
    if (undo.length > 50) undo.shift();
    last = { sig, t: now };
  }
  seq++;
  for (const k in expect) pending.set(k, { v: expect[k], seq, t: Date.now() });
  for (const k of send) { pending.set(k, { v: changes[k], seq, t: Date.now() }); outbox[k] = changes[k]; }
  if (!queued) { queued = true; chain = chain.then(() => { queued = false; const b = { set: outbox, seq }; outbox = {}; return post(b); }); }
  refresh();
}
async function post(body) {
  try {
    const r = await fetch('../api', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) flash((await r.json()).error);
  } catch { /* the event stream reports the lost connection */ }
}
const act = a => { if (live()) chain = chain.then(() => post({ act: a })); };
function doUndo() {
  if (!live() || !undo.length) return;
  last.sig = ''; const u = undo.pop();
  // A scale change moves the position and trigger level too, so send those again after it.
  const moved = Object.keys(u).filter(k => k.endsWith(':SCAL') && get(k) !== u[k]), force = moved.map(k => k.replace('SCAL', 'OFFS')).filter(k => k in u);
  if (moved.some(k => k.startsWith('CHAN')) && 'TRIG:EDG:LEV' in u) force.push('TRIG:EDG:LEV');
  set(u, { record: false, force }); refresh();
}
let flashT;
function flash(msg) { $('#note').textContent = msg; clearTimeout(flashT); flashT = setTimeout(() => { $('#note').textContent = ''; }, 5000); }

const es = new EventSource('../events');
es.addEventListener('state', e => {
  const d = JSON.parse(e.data);
  online = d.online; ready = d.ready; server = d.s; info = d;
  for (const [k, p] of pending) if (d.ack >= p.seq || Date.now() - p.t > 6000) pending.delete(k);
  for (const x of d.errors || []) flash(x);
  if (ready && !on(sel)) {                       // Autoset or the front panel turned the selected channel off
    const c = CH.find(on), f = focus; if (c) { select(c); focus = f; }
  }
  if (['AUTO', 'NORM'].includes(server['TRIG:SWE']) && server['TRIG:SWE'] !== sweep) store.set('sweep', sweep = server['TRIG:SWE']);
  refresh();
});
es.addEventListener('frame', e => {
  const d = JSON.parse(e.data), w = {}, was = frame.st;
  for (const c in d.w) w[c] = { ...d.w[c], d: Uint8Array.from(atob(d.w[c].d), x => x.charCodeAt(0)) };
  frame = { st: d.st, w }; if (was !== d.st) refresh(); else { draw(); syncCursors(); }
});
es.addEventListener('meas', e => { meas = JSON.parse(e.data); syncResults(); });
es.onopen = () => post({ meas: mlist });
es.onerror = () => { online = false; info = { error: 'The local server is not running. Start server.py again; this page reconnects by itself.' }; refresh(); };

// ---------- actions ----------
function runStop() {
  if (!live()) return;
  if (!stopped()) return act('stop');
  // After Single the scope would arm for one more trigger. Run/Stop should go back to continuous.
  if (get('TRIG:SWE') === 'SING') set({ 'TRIG:SWE': sweep }, { record: false });
  act('run');
}
function select(c) { if (sel !== c) { sel = c; store.set('sel', c); if (cur && cur.type !== 'v') placeH(); } focus = 'ch'; refresh(); }
function show(c, v) { set({ [`CHAN${c}:DISP`]: v ? 1 : 0 }); if (v) select(c); else if (c === sel) { const o = CH.find(on); if (o) select(o); } }
const trigCh = () => { const m = /^CHAN(\d)$/.exec(get('TRIG:EDG:SOUR') || ''); return m && get('TRIG:MODE') === 'EDGE' ? +m[1] : 0; };
function setScale(c, v) {
  // The scope keeps ground at the same division but drags the trigger level along with the scale.
  // On a Tek the level stays at its voltage, so send it again while it still fits on the screen.
  const k = chan(c, 'SCAL'), o = chan(c, 'OFFS'), o2 = tidy(o / k * v), lev = get('TRIG:EDG:LEV'), ch = { [`CHAN${c}:SCAL`]: v }, expect = { [`CHAN${c}:OFFS`]: o2 };
  if (v === k) return;
  if (trigCh() === c) { if (Math.abs(lev + o2) <= 4 * v) ch['TRIG:EDG:LEV'] = lev; else expect['TRIG:EDG:LEV'] = tidy(lev / k * v); }
  set(ch, { expect, force: ['TRIG:EDG:LEV'] });
}
const vstep = (c, d) => setScale(c, stepFrom(vsteps(c), chan(c, 'SCAL'), d));
const tstep = d => set({ 'TIM:MAIN:SCAL': stepFrom(TSTEPS, get('TIM:MAIN:SCAL'), d) });
const lstep = d => { const c = trigCh(); if (c) set({ 'TRIG:EDG:LEV': tidy(get('TRIG:EDG:LEV') + d * chan(c, 'SCAL') / 10) }); };
const setPos = (c, div) => set({ [`CHAN${c}:OFFS`]: tidy(div * chan(c, 'SCAL')) });
const trigPct = () => (0.5 - get('TIM:MAIN:OFFS') / get('TIM:MAIN:SCAL') / HDIV) * 100;
const setPct = p => set({ 'TIM:MAIN:OFFS': tidy((.5 - p / 100) * HDIV * get('TIM:MAIN:SCAL')) });
function levelMid() {
  const c = trigCh(), w = frame.w[c]; if (!w || !w.d.length) return flash('Turn on the trigger source channel to use Set to 50%.');
  let lo = 255, hi = 0; for (const b of w.d) { if (b < lo) lo = b; if (b > hi) hi = b; }
  set({ 'TRIG:EDG:LEV': tidy(w2v(w, (lo + hi) / 2)) });
}
$('#run').onclick = runStop; $('#single').onclick = () => act('single'); $('#force').onclick = () => act('force'); $('#undo').onclick = doUndo;
$('#autoset').onclick = () => { if (live()) { undo.push({ ...server }); last.sig = ''; act('auto'); refresh(); } };
$$('#mode button').forEach(b => b.onclick = () => { stacked = b.dataset.v === 'stacked'; store.set('stacked', stacked); refresh(); });

// ---------- names ----------
const MODES = { NORM: 'Sample', PEAK: 'Peak Detect', HRES: 'High Res', AVER: 'Average' };
const SLOPES = { POS: 'Rising', NEG: 'Falling', RFAL: 'Either' };
const COUPS = { DC: 'DC', HFR: 'HF Reject', LFR: 'LF Reject', AC: 'AC' };
const EDGE = { POS: 'M2 13H8V3h6', NEG: 'M2 3h6v10h6', RFAL: 'M1 13h4V3h6v10h4' };
const icon = (d, w = 16) => `<svg width="${w}" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="${d}"/></svg>`;
const RECS = n => n > 2 ? [3e3, 3e4, 3e5, 3e6, 6e6] : n === 2 ? [6e3, 6e4, 6e5, 6e6, 12e6] : [12e3, 12e4, 12e5, 12e6, 24e6];
const M = { FREQ: ['Frequency', 'Hz'], PER: ['Period', 's'], RTIM: ['Rise Time', 's'], FTIM: ['Fall Time', 's'], PWID: ['Positive Pulse Width', 's'], NWID: ['Negative Pulse Width', 's'], PDUT: ['Positive Duty Cycle', '%'],
  VPP: ['Peak-to-Peak', 'V'], VAMP: ['Amplitude', 'V'], VMAX: ['Maximum', 'V'], VMIN: ['Minimum', 'V'], VAVG: ['Mean', 'V'], VRMS: ['RMS', 'V'], VTOP: ['Top', 'V'], VBAS: ['Base', 'V'], OVER: ['Positive Overshoot', '%'] };
const TIMING = ['FREQ', 'PER', 'RTIM', 'FTIM', 'PWID', 'NWID', 'PDUT'];

// ---------- settings bar ----------
const bar = $('#bar'), B = {};
function badge(id, cls, color, title, steps) {
  const main = el('button', { className: 'main' }), b = el('div', { className: 'badge ' + cls, style: color ? { '--h': color } : {} }, main);
  const h = el('h2', { textContent: title }), big = el('strong'), a = el('span'), c = el('span'); main.append(h, big, a, c);
  if (steps) {
    const u = el('div', { className: 'updn' });
    for (const [d, name, path] of steps) { const s = el('button', { title: name, innerHTML: icon(path) }); s.setAttribute('aria-label', name); s.onclick = () => { wheelOn(id, d); }; u.append(s); }
    b.append(u);
  }
  main.onclick = e => { pick(id); if (e.detail === 0) openMenu(id, b, true); };        // keyboard users open with Enter
  main.ondblclick = () => openMenu(id, b);
  let acc = 0; b.addEventListener('wheel', e => { e.preventDefault(); acc = notch(acc, e, d => wheelOn(id, d)); }, { passive: false });
  bar.append(b); B[id] = { b, main, h, big, a, c };
}
const UP = 'M3 10l5-5 5 5', DN = 'M3 6l5 5 5-5';
for (const c of CH) badge('ch' + c, 'ch', `var(--c${c})`, 'Ch ' + c, [[1, `Ch ${c}: more volts per division`, UP], [-1, `Ch ${c}: fewer volts per division`, DN]]);
bar.append(el('div', { className: 'gap' }));
badge('hor', 'hor', '', 'Horizontal', [[1, 'More time per division', UP], [-1, 'Less time per division', DN]]);
badge('trg', 'trg', TRIG, 'Trigger');
badge('acq', 'acq', '', 'Acquisition');
const stat = el('div', { className: 'status' }); stat.setAttribute('role', 'status'); bar.append(stat);
function pick(id) {
  const c = +id.slice(2);
  if (id.startsWith('ch')) on(c) ? select(c) : show(c, true); else { focus = id; refresh(); }
}
function wheelOn(id, d) {
  if (!live()) return;
  if (id.startsWith('ch')) { const c = +id.slice(2); if (on(c)) { select(c); vstep(c, d); } } else if (id === 'hor') tstep(d); else if (id === 'trg') lstep(-d);
}
let notchT = 0;
function notch(acc, e, f) {                       // one step per 50 px of scrolling
  const now = Date.now(); if (now - notchT > 250) acc = 0; notchT = now;
  const d = (e.deltaY || e.deltaX) * (e.deltaMode === 1 ? 30 : 1); if (d * acc < 0) acc = 0; acc += d;
  if (Math.abs(acc) < 50) return acc; f(Math.sign(acc)); return 0;
}
function syncBar() {
  for (const c of CH) {
    const x = B['ch' + c], o = on(c); x.b.classList.toggle('off', !o); x.b.classList.toggle('sel', o && focus === 'ch' && sel === c);
    x.h.textContent = o ? 'Ch ' + c : c; x.main.title = o ? 'Double-click for settings' : `Turn on Ch ${c}`; x.main.setAttribute('aria-label', `Channel ${c}${o ? '' : ', off'}`);
    x.big.textContent = eng(chan(c, 'SCAL'), 'V') + '/div';
    x.a.textContent = `${chan(c, 'COUP')}  ${chan(c, 'PROB')}×${chan(c, 'INV') ? '  Inverted' : ''}`; x.c.textContent = chan(c, 'BWL') === '20M' ? 'BW 20 MHz' : 'BW Full';
  }
  const h = B.hor, t = B.trg, a = B.acq, src = get('TRIG:EDG:SOUR'), edge = get('TRIG:MODE') === 'EDGE', tc = trigCh();
  for (const k of ['hor', 'trg', 'acq']) { B[k].b.classList.toggle('sel', focus === k); B[k].main.title = 'Double-click for settings'; }
  h.big.textContent = eng(get('TIM:MAIN:SCAL'), 's') + '/div';
  h.a.innerHTML = `SR <em>${eng(info.srat, 'S/s')}</em>  RL <em>${recName(get('ACQ:MDEP'))}</em>`;
  h.c.innerHTML = `Delay <em>${eng(get('TIM:MAIN:OFFS'), 's')}</em>`;
  if (edge) {
    t.big.innerHTML = `<span style="padding:0;font-size:inherit;color:${tc ? COL[tc] : 'inherit'}">${tc ? 'Ch ' + tc : 'Line'}</span> <svg width="16" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" style="vertical-align:-2px"><path d="${EDGE[get('TRIG:EDG:SLOP')]}"/></svg>`;
    t.a.innerHTML = src === 'AC' ? '' : `Level <em>${eng(get('TRIG:EDG:LEV'), 'V')}</em>`; t.c.textContent = coupName() + ', ' + ({ AUTO: 'Auto', NORM: 'Normal', SING: 'Single' }[get('TRIG:SWE')]);
  } else { t.big.textContent = 'Other'; t.a.textContent = 'Set on the scope'; t.c.textContent = ''; }
  const m = get('ACQ:TYPE'); a.big.textContent = MODES[m]; a.a.textContent = m === 'AVER' ? get('ACQ:AVER') + ' waveforms' : ''; a.c.textContent = '';
  const st = !online ? ['Offline', ''] : { TD: ["Trig'd", 'go'], WAIT: ['Ready', 'wait'], AUTO: ['Auto', ''], RUN: ['Run', 'go'], STOP: ['Stop', 'stop'], AUTOSET: ['Autoset', 'wait'] }[frame.st] || ['—', ''];
  stat.textContent = st[0]; stat.className = 'status ' + st[1];
}
const recName = v => v === 'AUTO' ? 'Auto' : eng(+v, 'pts');
const coupName = () => get('TRIG:NREJ') ? get('TRIG:COUP') === 'DC' ? 'Noise Reject' : COUPS[get('TRIG:COUP')] + ' + Noise' : COUPS[get('TRIG:COUP')];

// ---------- configuration menus ----------
const menu = $('#menu'); let open = null;         // {id, anchor, syncs}
function openMenu(id, anchor, byKey = false) {     // byKey: opened from the keyboard, so manage focus
  if (!ready && id !== 'file' && id !== 'help') return;
  closeMenu(); menu.replaceChildren(); menu.scrollTop = 0; menu.style.removeProperty('--h');
  const syncs = [], add = (...x) => x.forEach(f => { menu.append(f.el || f); if (f.sync) syncs.push(f.sync); });
  open = { id, anchor, syncs, byKey }; MENUS[id.replace(/\d$/, '')](add, +id.slice(-1));
  menu.hidden = false; syncs.forEach(f => f()); anchor.classList.add('open'); place();
  if (byKey) menu.querySelector('header button').focus({ preventScroll: true });
}
function place() {
  const a = open.anchor.getBoundingClientRect(), w = menu.offsetWidth, h = menu.offsetHeight, side = a.left > innerWidth - 260 && a.top < innerHeight - 160 && a.top > 40;
  let x = side ? a.left - w - 8 : a.left, y = side ? a.top : a.top > innerHeight / 2 ? a.top - h - 8 : a.bottom + 6;
  menu.style.left = clamp(x, 8, innerWidth - w - 8) + 'px'; menu.style.top = clamp(y, 8, Math.max(8, innerHeight - h - 8)) + 'px';
}
function closeMenu() { if (!open) return; const a = open.anchor; if (menu.contains(document.activeElement)) { document.activeElement.blur(); if (open.byKey) (a.matches('button') ? a : a.querySelector('button'))?.focus({ preventScroll: true }); } a.classList.remove('open'); open = null; menu.hidden = true; }
const head = (title, color) => { if (color) menu.style.setProperty('--h', color); menu.setAttribute('aria-label', title); const x = el('button', { textContent: '×', onclick: closeMenu }); x.setAttribute('aria-label', 'Close'); return el('header', { className: color ? 'full' : '' }, title, x); };
const field = (label, body, sync) => ({ el: el('div', { className: 'f' }, el('div', { className: 'l', textContent: label }), body), sync });
function seg(label, opts, val, pickv) {           // val() returns the active value, or a list of them
  const box = el('div', { className: 'seg' }); box.setAttribute('role', 'group'); box.setAttribute('aria-label', label);
  const bs = opts.map(([v, t, svg]) => { const b = el('button', { onclick: () => pickv(v) }); if (svg) { b.innerHTML = icon(svg); b.title = t; b.setAttribute('aria-label', t); } else b.textContent = t; box.append(b); return [v, b]; });
  return field(label, box, () => { const now = [val()].flat(); for (const [v, b] of bs) b.setAttribute('aria-pressed', now.includes(v)); });
}
function num(label, { val, fmt, put, step, extra = [] }) {
  const i = el('input', { spellcheck: false }); i.setAttribute('aria-label', label); let shown = '';
  const commit = () => { const v = parseEng(i.value); i.classList.toggle('bad', v == null); if (v != null) put(v); return v != null; };
  i.onkeydown = e => { e.stopPropagation(); if (e.key === 'Enter' && commit()) i.blur(); if (e.key === 'Escape') { i.value = shown; i.blur(); }
    if (step && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { e.preventDefault(); step(e.key === 'ArrowUp' ? 1 : -1); i.value = shown = fmt(val()); } };
  i.onfocus = () => i.select(); i.onblur = () => { if (i.value !== shown) commit(); i.classList.remove('bad'); refresh(); };
  const row = el('div', { className: 'num' });
  if (step) { const a = el('button', { textContent: '−', onclick: () => step(-1) }), b = el('button', { textContent: '+', className: 'last', onclick: () => step(1) }); a.setAttribute('aria-label', label + ' down'); b.setAttribute('aria-label', label + ' up'); row.append(a, i, b); } else row.append(i);
  for (const [t, f] of extra) row.append(el('button', { className: 'extra', textContent: t, onclick: f }));
  return field(label, row, () => { if (document.activeElement !== i) i.value = shown = fmt(val()); });
}
function pickList(label, opts, val, put) {        // opts() -> [[value, text]]
  const s = el('select', { onchange: () => put(s.value) }); s.setAttribute('aria-label', label); let sig;
  return field(label, s, () => { let o = opts(), v = String(val()); if (!o.some(x => String(x[0]) === v)) o = [...o, [v, isNaN(v) ? v : +v]]; const n = JSON.stringify(o); if (n !== sig) { sig = n; s.replaceChildren(...o.map(([a, t]) => new Option(t, a))); } s.value = v; });
}
const pair = (...f) => ({ el: el('div', { className: 'pair' }, ...f.map(x => x.el)), sync: () => f.forEach(x => x.sync()) });
const divs = v => String(+v.toFixed(2)).replace('-', '−') + ' div';
const snapScale = (list, v) => list.reduce((a, b) => Math.abs(Math.log(b / v)) < Math.abs(Math.log(a / v)) ? b : a);

const MENUS = {
  ch(add, c) {
    const K = k => `CHAN${c}:${k}`, P = [.01, .02, .05, .1, .2, .5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000];
    add(head(`Channel ${c}`, `var(--c${c})`),
      seg('Display', [[1, 'On'], [0, 'Off']], () => chan(c, 'DISP'), v => show(c, v)),
      num('Vertical Scale', { val: () => chan(c, 'SCAL'), fmt: v => eng(v, 'V') + '/div', put: v => v > 0 && setScale(c, snapScale(vsteps(c), v)), step: d => vstep(c, d) }),
      num('Position', { val: () => chan(c, 'OFFS') / chan(c, 'SCAL'), fmt: divs, put: v => setPos(c, v), step: d => setPos(c, +(chan(c, 'OFFS') / chan(c, 'SCAL') + d * .2).toFixed(2)), extra: [['Set to 0', () => setPos(c, 0)]] }),
      seg('Coupling', [['DC', 'DC'], ['AC', 'AC'], ['GND', 'Ground']], () => chan(c, 'COUP'), v => set({ [K('COUP')]: v })),
      seg('Bandwidth Limit', [['OFF', 'Full'], ['20M', '20 MHz']], () => chan(c, 'BWL'), v => set({ [K('BWL')]: v })),
      pair(seg('Invert', [[1, 'On'], [0, 'Off']], () => chan(c, 'INV'), v => set({ [K('INV')]: v })),
        pickList('Probe Attenuation', () => P.map(v => [v, v + '×']), () => chan(c, 'PROB'), v => set({ [K('PROB')]: +v }))));
  },
  hor(add) {
    add(head('Horizontal'),
      num('Horizontal Scale', { val: () => get('TIM:MAIN:SCAL'), fmt: v => eng(v, 's') + '/div', put: v => v > 0 && set({ 'TIM:MAIN:SCAL': snapScale(TSTEPS, v) }), step: tstep }),
      num('Position (trigger point across the screen)', { val: trigPct, fmt: v => String(+v.toFixed(1)).replace('-', '−') + ' %', put: setPct, step: d => setPct(Math.round(trigPct() + d * 5)), extra: [['10%', () => setPct(10)], ['50%', () => setPct(50)]] }),
      num('Delay (trigger to center of screen)', { val: () => get('TIM:MAIN:OFFS'), fmt: v => eng(v, 's', 4), put: v => set({ 'TIM:MAIN:OFFS': v }), step: d => set({ 'TIM:MAIN:OFFS': tidy(get('TIM:MAIN:OFFS') + d * get('TIM:MAIN:SCAL') / 10) }), extra: [['Set to 0', () => set({ 'TIM:MAIN:OFFS': 0 })]] }));
    const r = pickList('Record Length', () => [['AUTO', 'Auto'], ...RECS(CH.filter(on).length).map(v => [String(v), eng(v, 'pts')])], () => get('ACQ:MDEP'), v => set({ 'ACQ:MDEP': v })), p = el('p');
    const s0 = r.sync; r.sync = () => { s0(); const s = r.el.querySelector('select'); s.disabled = stopped(); p.textContent = `Sample rate ${eng(info.srat, 'S/s')}.` + (stopped() ? ' Record length can only change while running.' : ''); };
    add(r, p);
  },
  trg(add) {
    add(head('Trigger', TRIG));
    if (get('TRIG:MODE') !== 'EDGE') return add(el('p', { textContent: `The scope is using its ${get('TRIG:MODE')} trigger, which is set on its front panel.` }),
      el('button', { className: 'wide', textContent: 'Use Edge trigger', onclick: () => { const a = open.anchor; set({ 'TRIG:MODE': 'EDGE' }); openMenu('trg', a); } }));
    add(el('p', { textContent: 'Type: Edge' }),
      seg('Source', [...CH.map(c => ['CHAN' + c, 'Ch ' + c]), ['AC', 'Line']], () => get('TRIG:EDG:SOUR'), v => set({ 'TRIG:EDG:SOUR': v })),
      seg('Slope', Object.entries(SLOPES).map(([v, t]) => [v, t, EDGE[v]]), () => get('TRIG:EDG:SLOP'), v => set({ 'TRIG:EDG:SLOP': v })),
      num('Level', { val: () => get('TRIG:EDG:LEV'), fmt: v => eng(v, 'V', 4), put: v => set({ 'TRIG:EDG:LEV': v }), step: lstep, extra: [['Set to 50%', levelMid]] }),
      pickList('Coupling', () => [...Object.entries(COUPS), ['NR', 'Noise Reject'], ...(get('TRIG:NREJ') && get('TRIG:COUP') !== 'DC' ? [['both', coupName()]] : [])], () => !get('TRIG:NREJ') ? get('TRIG:COUP') : get('TRIG:COUP') === 'DC' ? 'NR' : 'both',
        v => v !== 'both' && set(v === 'NR' ? { 'TRIG:COUP': 'DC', 'TRIG:NREJ': 1 } : { 'TRIG:COUP': v, 'TRIG:NREJ': 0 })),
      seg('Trigger Mode', [['AUTO', 'Auto'], ['NORM', 'Normal']], () => get('TRIG:SWE'), v => set({ 'TRIG:SWE': v })),
      num('Holdoff', { val: () => get('TRIG:HOLD'), fmt: v => eng(v, 's', 4), put: v => set({ 'TRIG:HOLD': v }) }));
  },
  acq(add) {
    const a = pickList('Number of Waveforms', () => [2, 4, 8, 16, 32, 64, 128, 256, 512, 1024].map(v => [v, v]), () => get('ACQ:AVER'), v => set({ 'ACQ:AVER': +v })), p = el('p');
    const s0 = a.sync; a.sync = () => { s0(); a.el.hidden = get('ACQ:TYPE') !== 'AVER'; p.textContent = { NORM: 'Keeps evenly spaced samples.', PEAK: 'Keeps the highest and lowest samples, so narrow glitches still show.', HRES: 'Averages neighboring samples to reduce noise.', AVER: 'Averages successive triggers. Needs a repeating signal.' }[get('ACQ:TYPE')]; if (open) place(); };
    const box = el('div', { className: 'grid2' }), bs = Object.entries(MODES).map(([v, t]) => { const b = el('button', { textContent: t, onclick: () => set({ 'ACQ:TYPE': v }) }); box.append(b); return [v, b]; });
    add(head('Acquisition'), { el: box, sync: () => bs.forEach(([v, b]) => b.setAttribute('aria-pressed', get('ACQ:TYPE') === v)) }, a, p);
  },
  meas(add) {                                     // add or remove measurements
    let src = on(sel) ? sel : CH.find(on) || sel;
    add(head('Add Measurement'), seg('Source', CH.map(c => [c, 'Ch ' + c]), () => src, v => { src = v; open.syncs.forEach(f => f()); }), measGrid('Timing', TIMING, () => mlist.filter(m => +m.slice(-1) === src).map(m => m.split(',')[0]), t => toggleMeas(t, src)),
      measGrid('Amplitude', Object.keys(M).filter(t => !TIMING.includes(t)), () => mlist.filter(m => +m.slice(-1) === src).map(m => m.split(',')[0]), t => toggleMeas(t, src)));
  },
  m(add, i) {                                     // change one measurement
    const cur = () => mlist[i] || 'FREQ,1', T = () => cur().split(',')[0], S = () => +cur().slice(-1), put = v => { if (!mlist.includes(v)) { mlist[i] = v; saveMeas(); } };
    add(head(`Meas ${i + 1}`, `var(--c${S()})`), seg('Source', CH.map(c => [c, 'Ch ' + c]), S, v => { put(`${T()},${v}`); menu.style.setProperty('--h', `var(--c${S()})`); }),
      measGrid('Timing', TIMING, () => [T()], t => put(`${t},${S()}`)), measGrid('Amplitude', Object.keys(M).filter(t => !TIMING.includes(t)), () => [T()], t => put(`${t},${S()}`)),
      el('button', { className: 'wide', textContent: 'Delete measurement', onclick: () => { closeMenu(); dropMeas(i); } }));
  },
  cur(add) {
    add(head('Cursors'), seg('Cursor Type', [['w', 'Waveform'], ['v', 'V Bars'], ['h', 'H Bars'], ['vh', 'V&H Bars']], () => cur?.type, v => { cur.type = v; store.set('ctype', v); refresh(); }),
      seg('Source', CH.map(c => [c, 'Ch ' + c]), () => sel, v => on(v) ? pickSource(v) : flash(`Turn on Ch ${v} first.`)),
      el('button', { className: 'wide', textContent: 'Bring cursors to the screen', onclick: () => { initCursors(); refresh(); } }), el('button', { className: 'wide', textContent: 'Turn cursors off', onclick: () => { closeMenu(); cur = null; focus = 'ch'; refresh(); } }));
  },
  file(add) {
    const b = (t, f) => el('button', { textContent: t, onclick: () => { closeMenu(); f(); } });
    add(head('File'), el('div', { className: 'list' }, b('Save waveform image (PNG)', savePng), b('Save waveform data (CSV)', saveCsv), b("Save the scope's own screen (PNG)", saveScreen), b('Open the standard page', () => { location.href = '../'; })));
  },
  help(add) {
    const k = [['Click a badge', 'select it'], ['Double-click a badge', 'open its settings'], ['Scroll on a badge', 'change its scale or level'], ['Scroll on the waveform', 'horizontal scale'], ['Shift + scroll', 'vertical scale, selected channel'], ['Drag the waveform', 'delay, or channel position'], ['Drag an edge marker', 'ground, trigger level, trigger point'], ['Double-click a marker', 'position to 0, or level to 50%'],
      ['Space', 'Run/Stop'], ['S, F', 'Single/Seq, Force'], ['1 to 4', 'select channel, again to turn off'], ['← →', 'horizontal scale'], ['↑ ↓', 'vertical scale, or trigger level if its badge is selected'], ['C, M', 'cursors, add measurement'], ['Delete', 'remove selected measurement']], d = el('dl', { className: 'keys' });
    for (const [a, b] of k) d.append(el('dt', { textContent: a }), el('dd', { textContent: b })); add(head('Mouse and keyboard'), d);
  },
};
const measGrid = (label, types, now, f) => { const g = el('div', { className: 'grid2', style: { padding: '0' } }), bs = types.map(t => { const b = el('button', { textContent: M[t][0], title: M[t][0], onclick: () => f(t) }); g.append(b); return [t, b]; }); return field(label, g, () => { const n = now(); bs.forEach(([t, b]) => b.setAttribute('aria-pressed', n.includes(t))); }); };
const pickSource = c => { select(c); focus = 'cur'; refresh(); };
$('#file').onclick = e => openMenu('file', e.currentTarget, e.detail === 0); $('#help').onclick = e => openMenu('help', e.currentTarget, e.detail === 0);
$('#bmeas').onclick = e => ready && openMenu('meas', e.currentTarget, e.detail === 0 && e.isTrusted);
$('#bcur').onclick = () => { if (!ready) return; if (cur) { cur = null; if (focus === 'cur') focus = 'ch'; } else initCursors(); refresh(); };
addEventListener('pointerdown', e => { if (open && !menu.contains(e.target) && !open.anchor.contains(e.target)) closeMenu(); }, true);
addEventListener('resize', () => open && place());

// ---------- results bar ----------
let mlist = store.get('meas', ['FREQ,1', 'VPP,1', 'VAVG,1']).filter(m => /^\w+,[1-4]$/.test(m) && M[m.split(',')[0]]);
function saveMeas() { store.set('meas', mlist); post({ meas: mlist }); buildResults(); refresh(); }
function toggleMeas(t, c) { const m = `${t},${c}`; mlist = mlist.includes(m) ? mlist.filter(x => x !== m) : [...mlist, m]; saveMeas(); }
function dropMeas(i) { mlist.splice(i, 1); focus = 'ch'; saveMeas(); }
let curBox = null;
function buildResults() {
  const box = $('#rlist'); curBox = null; box.replaceChildren();
  const mk = (id, html, c) => { const b = el('button', { className: 'res', innerHTML: html, title: 'Double-click for settings', style: { '--c': `var(--c${c})` } }); b.dataset.id = id;
    b.onclick = e => { focus = id; refresh(); if (e.detail === 0) openMenu(id, b, true); }; b.ondblclick = () => openMenu(id, b); box.append(b); return b; };
  if (cur) curBox = mk('cur', '<div class="t"><span>Cursors</span><i></i></div><div class="ct"></div>', sel);
  mlist.forEach((m, i) => { const [t, c] = m.split(','); mk('m' + i, `<div class="t"><span>${M[t][0]}</span><i>Ch ${c}</i></div><span class="v">—</span>`, c); });
  if (!mlist.length && !cur) box.append(el('p', { className: 'hint', textContent: 'Measurements and cursor readouts appear here.' }));
  if (open && /^(m\d|cur)$/.test(open.id)) { const a = box.querySelector(`[data-id="${open.id}"]`); if (a) open.anchor = a; }
}
function syncResults() {
  if (!!cur !== !!curBox) buildResults();
  for (const b of $$('.res')) { b.classList.toggle('sel', b.dataset.id === focus); if (b.dataset.id === 'cur') continue;
    const m = mlist[+b.dataset.id.slice(1)], [t, c] = m.split(','), v = meas[m]; b.querySelector('.v').textContent = !on(+c) ? 'Ch off' : v == null ? '—' : M[t][1] === '%' ? (v * 100).toFixed(1) + ' %' : eng(v, M[t][1], 4); }
  syncCursors();
}
function syncCursors() {
  if (!curBox || !cur || !ready) return;
  curBox.style.setProperty('--c', `var(--c${sel})`); curBox.querySelector('i').textContent = 'Ch ' + sel;
  const dt = cur.t[1] - cur.t[0], v = curV(), T = cur.type !== 'h', V = cur.type !== 'v', box = curBox.querySelector('.ct');
  const dv = v[0] == null || v[1] == null ? null : v[1] - v[0];
  const row = (name, t, x) => `<b>${name}</b>` + (T ? `<span>${eng(t, 's', 4)}</span>` : '') + (V ? `<span>${eng(x, 'V')}</span>` : '');
  box.className = 'ct' + (T && V ? ' both' : '');
  box.innerHTML = row('a', cur.t[0], v[0]) + row('b', cur.t[1], v[1]) + row('Δ', dt, dv) + (T ? `<b>1/Δt</b><span class="full">${dt ? eng(1 / Math.abs(dt), 'Hz', 4) : '—'}</span>` : '');
}

// ---------- rendering ----------
let raf;
function refresh() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); }); }
function render() {
  document.body.classList.toggle('dead', !online || !ready);
  const e = $('#empty'), off = !online || !ready, none = !off && !CH.some(on); e.hidden = !off && !none && !busy();
  if (!e.hidden) e.replaceChildren(el('b', { textContent: off ? 'Not connected' : busy() ? 'Autoset is running' : 'All channels are off' }), el('span', { textContent: off ? info.error || 'Connecting to the scope.' : busy() ? 'The scope takes about 10 seconds to find the signal.' : 'Click a channel number below to turn it on.' }));
  if (off && open && !['file', 'help'].includes(open.id)) closeMenu();
  $('#model').textContent = (info.idn || '').split(',')[1] || '';
  $('#undo').disabled = !live() || !undo.length;
  $$('.panel button').forEach(b => b.disabled = !live());
  const armed = !stopped() && get('TRIG:SWE') === 'SING';
  $('#run').className = 'lamp ' + (!live() ? '' : stopped() ? 'stop' : 'go'); $('#single').className = 'lamp ' + (live() && armed ? 'go' : '');
  $('#run').setAttribute('aria-label', stopped() ? 'Run/Stop, stopped' : 'Run/Stop, running');
  $$('#mode button').forEach(b => b.setAttribute('aria-pressed', (b.dataset.v === 'stacked') === stacked));
  $('#bcur').classList.toggle('on', !!cur); $('#bcur').setAttribute('aria-pressed', !!cur);
  if (!ready) { if (off) syncStat(); return; }
  syncBar(); syncResults(); open?.syncs.forEach(f => f()); draw();
}
function syncStat() { stat.textContent = 'Offline'; stat.className = 'status'; }

// ---------- plot geometry: each channel has a slice of the screen, or all share it in Overlay ----------
const cv = $('#cv'), g = cv.getContext('2d'); let W = 0, H = 0;
const L = 62, R = 70, T = 24, BOT = 26, GAP = 8;
const pw = () => W - L - R, ph = () => H - T - BOT;
function slice(c) {
  const s = CH.filter(on), n = s.length, i = s.indexOf(c);
  if (!stacked || n < 2 || i < 0) return { y: T, h: ph() };
  const h = (ph() - GAP * (n - 1)) / n; return { y: T + i * (h + GAP), h };
}
const t2x = t => L + ((t - get('TIM:MAIN:OFFS')) / get('TIM:MAIN:SCAL') / HDIV + .5) * pw();
const x2t = x => ((x - L) / pw() - .5) * HDIV * get('TIM:MAIN:SCAL') + get('TIM:MAIN:OFFS');
const v2y = (c, v, s = slice(c)) => s.y + (.5 - (v + chan(c, 'OFFS')) / chan(c, 'SCAL') / VDIV) * s.h;
const y2v = (c, y, s = slice(c)) => (.5 - (y - s.y) / s.h) * VDIV * chan(c, 'SCAL') - chan(c, 'OFFS');
const yIn = (c, v) => { const s = slice(c); return clamp(v2y(c, v, s), s.y, s.y + s.h); };
// Traces are placed by the volts and seconds they were captured with, so they follow a change at once.
const w2v = (w, b) => (b - MID) / CNT * w.v - w.o;
const w2t = (w, i) => (i / Math.max(1200, w.d.length) - .5) * HDIV * w.t + w.p;
const atTime = (c, t) => { const w = frame.w[c]; if (!w) return null; const i = Math.round(((t - w.p) / w.t / HDIV + .5) * Math.max(1200, w.d.length)); return i >= 0 && i < w.d.length ? w2v(w, w.d[i]) : null; };
new ResizeObserver(() => { const r = cv.getBoundingClientRect(), d = devicePixelRatio || 1; W = r.width; H = r.height; cv.width = W * d; cv.height = H * d; g.setTransform(d, 0, 0, d, 0, 0); draw(); }).observe(cv);

let cur = null;                                   // {type, t: [a, b], v: [a, b]} in signal units
function placeH() { const s = chan(sel, 'SCAL'), o = chan(sel, 'OFFS'); cur.v = [2 * s - o, -2 * s - o]; }
function initCursors() { const ts = get('TIM:MAIN:SCAL'), to = get('TIM:MAIN:OFFS'); cur = { type: cur?.type || store.get('ctype', 'w'), t: [to - 3 * ts, to + 3 * ts] }; placeH(); }
const curV = () => cur.type === 'w' ? cur.t.map(t => atTime(sel, t)) : cur.v;

const font = (w, s) => { g.font = `${w} ${s}px system-ui, sans-serif`; };
function tag(x, y, text, color, left, at = y) {   // at: the height the label points to
  
  font(700, 11); const w = g.measureText(text).width + 10, s = left ? -1 : 1, a = Math.min(x + s * 6, x + s * (6 + w));
  g.fillStyle = color; g.beginPath(); g.roundRect(a, y - 9, w, 18, 3); g.moveTo(x, at); g.lineTo(x + s * 7, y - 6); g.lineTo(x + s * 7, y + 6); g.fill();
  g.fillStyle = '#0b0f15'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(text, a + w / 2, y + .5);
}
function line(x1, y1, x2, y2, c, dash) { g.strokeStyle = c; g.lineWidth = 1; g.setLineDash(dash || []); g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke(); g.setLineDash([]); }
function grid(s) {
  const x1 = W - R, dx = pw() / HDIV, dy = s.h / VDIV, r = v => Math.round(v) + .5, fine = dy >= 22;
  g.fillStyle = '#0a0f16'; g.fillRect(L, s.y, pw(), s.h);
  for (let i = 1; i < HDIV; i++) line(r(L + i * dx), s.y, r(L + i * dx), s.y + s.h, i === HDIV / 2 ? '#3d4a60' : '#1d2532');
  for (let i = 1; i < VDIV; i++) if (fine || i % 2 === 0) line(L, r(s.y + i * dy), x1, r(s.y + i * dy), i === VDIV / 2 ? '#3d4a60' : '#1d2532');
  g.strokeStyle = '#3d4a60'; g.beginPath(); const cx = r(L + pw() / 2), cy = r(s.y + s.h / 2), k = 3;
  for (let i = 1; i < HDIV * 5; i++) { const x = r(L + i * dx / 5); g.moveTo(x, cy - k); g.lineTo(x, cy + k); }
  if (fine) for (let i = 1; i < VDIV * 5; i++) { const y = r(s.y + i * dy / 5); g.moveTo(cx - k, y); g.lineTo(cx + k, y); }
  g.stroke(); g.strokeStyle = '#334058'; g.strokeRect(r(L), r(s.y), Math.round(pw()), Math.round(s.h));
}
function draw() {
  if (!W || !ready) return;
  g.clearRect(0, 0, W, H);
  const x1 = W - R, shown = CH.filter(on), split = stacked && shown.length > 1;
  if (split) shown.forEach(c => grid(slice(c))); else grid({ y: T, h: ph() });
  const ts = get('TIM:MAIN:SCAL'), to = get('TIM:MAIN:OFFS'), y1 = T + ph();
  font(400, 11); g.fillStyle = '#a3b0c4'; g.textBaseline = 'middle'; g.textAlign = 'center';
  for (let i = 0; i <= HDIV; i += 2) g.fillText(eng(near0(to + (i - 6) * ts, ts), 's', 4), clamp(L + i * pw() / HDIV, 30, W - 30), y1 + 14);
  for (const c of split ? shown : on(sel) ? [sel] : []) {
    const s = slice(c), k = chan(c, 'SCAL'), o = chan(c, 'OFFS'), gy = v2y(c, 0, s), dy = s.h / VDIV, st = dy < 15 ? 4 : dy < 26 ? 2 : 1;
    g.fillStyle = COL[c]; g.globalAlpha = .85; g.textAlign = 'right';
    for (let i = 0; i <= VDIV; i += st) { const y = clamp(s.y + i * dy, s.y + (split ? 6 : 0), s.y + s.h - (split ? 6 : 0)); if (Math.abs(y - clamp(gy, s.y, s.y + s.h)) > 15) g.fillText(eng(near0((4 - i) * k - o, k), 'V'), L - 7, y); }
    g.globalAlpha = 1;
  }
  for (const c of shown.filter(c => c !== sel).concat(on(sel) ? sel : [])) {      // selected channel on top
    const w = frame.w[c], s = slice(c); if (!w) continue;
    g.save(); g.beginPath(); g.rect(L, s.y, pw(), s.h); g.clip(); g.lineJoin = 'round'; g.beginPath();
    const X0 = t2x(w2t(w, 0)), k = t2x(w2t(w, 1)) - X0, Y0 = v2y(c, w2v(w, 0), s), m = v2y(c, w2v(w, 1), s) - Y0;
    for (let i = 0; i < w.d.length; i++) i ? g.lineTo(X0 + i * k, Y0 + w.d[i] * m) : g.moveTo(X0, Y0 + w.d[0] * m);
    g.strokeStyle = COL[c]; g.globalAlpha = .16; g.lineWidth = 5; g.stroke(); g.globalAlpha = c === sel || split ? 1 : .85; g.lineWidth = 1.5; g.stroke(); g.restore();
  }
  drawCursors(x1, y1);
  const tc = trigCh(), lev = get('TRIG:EDG:LEV');
  if (tc) { const y = on(tc) ? yIn(tc, lev) : clamp(v2y(tc, lev, { y: T, h: ph() }), T, y1); if (drag?.kind === 'lev') line(L, y, x1, y, TRIG, [6, 4]); tag(x1, y, eng(lev, 'V'), TRIG); }
  for (const [c, y] of gndTags()) tag(L, y, 'C' + c, COL[c], true, yIn(c, 0));
  const tx = clamp(t2x(0), L, x1); if (drag?.kind === 'pos') line(tx, T, tx, y1, TRIG, [6, 4]);
  g.fillStyle = TRIG; g.beginPath(); g.roundRect(tx - 8, T - 21, 16, 15, 3); g.moveTo(tx, T); g.lineTo(tx - 6, T - 7); g.lineTo(tx + 6, T - 7); g.fill();
  g.fillStyle = '#0b0f15'; font(700, 11); g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('T', tx, T - 13);
}
function gndTags() {                              // ground labels, spread out where they would overlap
  const r = CH.filter(on).map(c => [c, yIn(c, 0)]).sort((a, b) => a[1] - b[1]);
  for (let i = 1; i < r.length; i++) r[i][1] = Math.max(r[i][1], r[i - 1][1] + 19);
  for (let i = r.length - 1, m = T + ph() + 9; i >= 0; m = r[i--][1] - 19) r[i][1] = Math.min(r[i][1], m);
  return r;
}
function drawCursors(x1, y1) {
  if (!cur || !on(sel)) return;
  const s = slice(sel), V = curV(), col = COL[sel], lab = (x, y, t) => { font(700, 11); g.fillStyle = '#dfe6f1'; g.beginPath(); g.roundRect(x - 8, y - 8, 16, 16, 3); g.fill(); g.fillStyle = '#10151d'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(t, x, y + .5); };
  if (cur.type !== 'h') cur.t.forEach((t, i) => { const x = t2x(t); if (x < L || x > x1) return; line(x, T, x, y1, '#dfe6f1', i ? [5, 4] : []); lab(x, y1 - 12, 'ab'[i]);
    if (cur.type === 'w' && V[i] != null) { const y = v2y(sel, V[i], s); if (y >= s.y && y <= s.y + s.h) { g.fillStyle = '#05080c'; g.strokeStyle = col; g.lineWidth = 2; g.beginPath(); g.arc(x, y, 4.5, 0, 7); g.fill(); g.stroke(); } } });
  if (cur.type.includes('h')) V.forEach((v, i) => { const y = v2y(sel, v, s); if (y < s.y || y > s.y + s.h) return; line(L, y, x1, y, col, i ? [5, 4] : []); lab(L + 14, y, 'ab'[i]); });
}

// ---------- mouse ----------
let drag = null;
const at = e => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
function hit(x, y) {
  const tc = trigCh(), y1 = T + ph(), xin = x >= L && x <= W - R;
  if (tc && on(tc) && x > W - R && Math.abs(y - yIn(tc, get('TRIG:EDG:LEV'))) < 13) return { kind: 'lev', c: tc };
  if (x < L) for (const [c, ty] of gndTags()) if (Math.abs(y - ty) < 10) return { kind: 'gnd', c };
  if (y < T && Math.abs(x - clamp(t2x(0), L, W - R)) < 13) return { kind: 'pos' };
  if (cur && on(sel) && xin) {
    if (cur.type !== 'h') for (const i of [0, 1]) if (Math.abs(x - t2x(cur.t[i])) < 7) return { kind: 'ct', i };
    if (cur.type.includes('h')) for (const i of [0, 1]) if (Math.abs(y - v2y(sel, cur.v[i])) < 7) return { kind: 'cv', i };
  }
  if (!xin || y < T || y > y1) return null;
  const c = stacked && CH.filter(on).length > 1 ? CH.find(c => { const s = slice(c); return on(c) && y >= s.y - GAP / 2 && y <= s.y + s.h + GAP / 2; }) : sel;
  return { kind: 'plot', c };
}
const CURS = { lev: 'ns-resize', gnd: 'ns-resize', pos: 'ew-resize', ct: 'ew-resize', cv: 'ns-resize', plot: 'grab' };
const snap = (v, r) => tidy(Math.round(v / r) * r);
cv.onpointerdown = e => {
  if (!live() || e.button) return;
  const [x, y] = at(e), h = hit(x, y); if (!h) return;
  document.activeElement?.blur?.(); cv.setPointerCapture(e.pointerId); last.sig = '';
  if (h.kind === 'gnd') select(h.c);
  const c = h.c || sel; drag = { ...h, c, x, y, t0: get('TIM:MAIN:OFFS'), o0: chan(c, 'OFFS'), l0: get('TRIG:EDG:LEV'), moved: false };
};
cv.onpointermove = e => {
  const [x, y] = at(e); if (!ready) return;
  if (!drag) { cv.style.cursor = CURS[hit(x, y)?.kind] || 'default'; return; }
  const dx = x - drag.x, dy = y - drag.y; if (!drag.moved && Math.hypot(dx, dy) < 4) return;
  if (!drag.moved && drag.kind === 'plot') { drag.axis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y'; if (drag.axis === 'y' && on(drag.c)) select(drag.c); cv.style.cursor = drag.axis === 'x' ? 'ew-resize' : 'ns-resize'; }
  drag.moved = true;
  const ts = get('TIM:MAIN:SCAL'), c = drag.c, k = chan(c, 'SCAL'), dv = -dy / slice(c).h * VDIV * k;
  if (drag.kind === 'lev') set({ 'TRIG:EDG:LEV': snap(drag.l0 + dv, k / 50) });
  else if (drag.kind === 'gnd' || drag.axis === 'y') { if (on(c)) set({ [`CHAN${c}:OFFS`]: snap(drag.o0 + dv, k / 50) }); }
  else if (drag.kind === 'pos' || drag.axis === 'x') set({ 'TIM:MAIN:OFFS': snap(drag.t0 - dx / pw() * HDIV * ts, ts / 50) });
  else if (drag.kind === 'ct') cur.t[drag.i] = x2t(clamp(x, L, W - R));
  else if (drag.kind === 'cv') { const s = slice(sel); cur.v[drag.i] = y2v(sel, clamp(y, s.y, s.y + s.h)); }
  draw(); syncCursors();
};
cv.onpointerup = cv.onpointercancel = e => {
  if (drag && !drag.moved && drag.kind === 'plot') { if (stacked) { if (on(drag.c)) select(drag.c); } else nearest(...at(e)); }
  drag = null; draw();
};
function nearest(x, y) {
  let best = 15, ch = 0;
  for (const c in frame.w) if (on(+c)) { const w = frame.w[c]; w.d.forEach((b, i) => { const d = Math.hypot(t2x(w2t(w, i)) - x, v2y(+c, w2v(w, b)) - y); if (d < best) { best = d; ch = +c; } }); }
  if (ch) select(ch);
}
cv.ondblclick = e => { const h = ready && hit(...at(e)); if (h?.kind === 'gnd') setPos(h.c, 0); if (h?.kind === 'pos') set({ 'TIM:MAIN:OFFS': 0 }); if (h?.kind === 'lev') levelMid(); };
let acc = 0;
cv.addEventListener('wheel', e => { e.preventDefault(); if (!live() || drag) return; const v = e.shiftKey; acc = notch(acc, e, d => v ? on(sel) && vstep(sel, d) : tstep(d)); }, { passive: false });

// ---------- keyboard ----------
addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'z' && !e.shiftKey && !e.target.matches('input')) { e.preventDefault(); return doUndo(); }
  if (e.key === 'Escape') return closeMenu();
  if (e.metaKey || e.ctrlKey || e.altKey || e.target.matches('input,select') || !ready) return;
  if (e.key === ' ' && e.target.matches('button:focus-visible')) return;
  const k = e.key.toLowerCase(), ud = d => focus === 'trg' ? lstep(d) : on(sel) && vstep(sel, d);
  const f = { ' ': runStop, s: () => act('single'), f: () => act('force'), c: () => $('#bcur').click(), m: () => $('#bmeas').click(), arrowleft: () => tstep(-1), arrowright: () => tstep(1), arrowup: () => ud(1), arrowdown: () => ud(-1),
    delete: () => /^m\d+$/.test(focus) && dropMeas(+focus.slice(1)), backspace: () => /^m\d+$/.test(focus) && dropMeas(+focus.slice(1)) }[k];
  if (f) { e.preventDefault(); if (!e.repeat || k.startsWith('arrow')) f(); }
  else if (/^[1-4]$/.test(k)) !on(+k) ? show(+k, true) : sel === +k && focus === 'ch' ? show(+k, false) : select(+k);
});

// ---------- save ----------
function dl(blob, name) { const a = el('a', { href: URL.createObjectURL(blob), download: name }); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1e4); }
const stamp = () => 'scope-' + new Date().toLocaleString('sv').replace(' ', '_').replaceAll(':', '');
function savePng() { const c = el('canvas', { width: cv.width, height: cv.height }), x = c.getContext('2d'); x.fillStyle = css('--view'); x.fillRect(0, 0, c.width, c.height); x.drawImage(cv, 0, 0); c.toBlob(b => dl(b, stamp() + '.png')); }
function saveCsv() {
  const cs = CH.filter(c => on(c) && frame.w[c]); if (!cs.length) return flash('No waveforms to save.');
  const ws = cs.map(c => frame.w[c]), n = Math.max(...ws.map(w => w.d.length)), rows = ['time_s,' + cs.map(c => `ch${c}_V`).join()];
  for (let i = 0; i < n; i++) rows.push([w2t(ws[0], i).toExponential(6), ...ws.map(w => i < w.d.length ? w2v(w, w.d[i]).toPrecision(5) : '')].join());
  dl(new Blob([rows.join('\n') + '\n'], { type: 'text/csv' }), stamp() + '.csv');
}
async function saveScreen() {
  if (!live()) return flash('Connect to the scope first.');
  flash('Reading the scope’s screen. This takes 5 to 15 seconds.');
  try { const r = await fetch('../screen'); if (!r.ok) return flash((await r.json()).error); dl(await r.blob(), stamp() + '-screen.png'); } catch { /* reported by the event stream */ }
}
buildResults(); render();
